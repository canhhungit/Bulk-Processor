// Shared shutdown registry across all active BulkProcessor instances
const activeProcessors = new Set();
let listenersAttached = false;
let beforeExitRunning = false;
let signalHandlingInProgress = false;

function detachProcessListeners() {
  if (!listenersAttached) {
    return;
  }
  process.removeListener('beforeExit', onBeforeExit);
  process.removeListener('SIGINT', onSigInt);
  process.removeListener('SIGTERM', onSigTerm);
  listenersAttached = false;
}

async function onBeforeExit() {
  if (beforeExitRunning || activeProcessors.size === 0) {
    return;
  }
  beforeExitRunning = true;
  try {
    await Promise.allSettled(
      [...activeProcessors].map((proc) => proc.gracefulShutdown()),
    );
  } finally {
    beforeExitRunning = false;
  }
}

function createSignalHandler(signal) {
  return async function handleSignal() {
    if (signalHandlingInProgress) {
      return;
    }
    signalHandlingInProgress = true;
    try {
      const snapshot = [...activeProcessors];
      for (const proc of snapshot) {
        proc._log(
          'log',
          `[BulkProcessor] Received ${signal}, flushing remaining items...`,
        );
      }
      await Promise.allSettled(
        snapshot.map((proc) => proc.gracefulShutdown()),
      );
      detachProcessListeners();
      // If host app did not attach its own listener, re-emit so Node exits naturally
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    } finally {
      signalHandlingInProgress = false;
    }
  };
}

const onSigInt = createSignalHandler('SIGINT');
const onSigTerm = createSignalHandler('SIGTERM');

function attachProcessListeners() {
  if (listenersAttached || activeProcessors.size === 0) {
    return;
  }
  process.on('beforeExit', onBeforeExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  listenersAttached = true;
}

function registerProcessor(proc) {
  activeProcessors.add(proc);
  attachProcessListeners();
}

function unregisterProcessor(proc) {
  activeProcessors.delete(proc);
  if (activeProcessors.size === 0) {
    detachProcessListeners();
  }
}

/**
 * Create a batch executor with size and timeout control.
 * @template T
 * @param {number} size - Maximum number of items per batch (integer >= 1).
 * @param {number} timeout - Maximum wait in milliseconds before flushing (>= 0).
 * @param {(items: T[]) => Promise<unknown> | unknown} batchFunc - Function to process a batch.
 * @param {object} [options] - Optional configuration.
 * @param {(error: unknown, failedBatch: T[]) => void} [options.onError] - Error callback.
 * @param {boolean} [options.autoShutdown=true] - Register process shutdown hooks.
 * @param {{ log?: Function, error?: Function } | null} [options.logger=console] - Logger or null to silence.
 * @returns {{ push(item: T): void, flush(): Promise<void>, gracefulShutdown(): Promise<void>, destroy(): void }}
 */
const BulkProcessor = function (size, timeout, batchFunc, options = {}) {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError('[BulkProcessor] "size" must be an integer >= 1.');
  }
  if (
    typeof timeout !== 'number' ||
    !Number.isFinite(timeout) ||
    timeout < 0
  ) {
    throw new RangeError(
      '[BulkProcessor] "timeout" must be a finite number >= 0.',
    );
  }
  if (typeof batchFunc !== 'function') {
    throw new TypeError('[BulkProcessor] "batchFunc" must be a function.');
  }
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('[BulkProcessor] "options" must be an object.');
  }
  if (
    options.onError !== undefined &&
    typeof options.onError !== 'function'
  ) {
    throw new TypeError(
      '[BulkProcessor] "options.onError" must be a function.',
    );
  }

  const onError = options.onError;
  const autoShutdown = options.autoShutdown !== false;
  const logger = options.logger === undefined ? console : options.logger;

  let batch = [];
  let timerId = null;
  let destroyed = false;
  let shuttingDown = false;
  const inFlight = new Set();

  const clearTimer = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const log = (level, ...args) => {
    if (logger && typeof logger[level] === 'function') {
      logger[level](...args);
    }
  };

  const executeCurrentBatch = ({ isManual }) => {
    if (batch.length === 0) {
      return Promise.resolve();
    }

    const items = batch;
    batch = [];

    const rawPromise = Promise.resolve().then(() => batchFunc(items));

    const handledPromise = rawPromise.catch((err) => {
      if (onError) {
        onError(err, items);
        return;
      }
      if (!isManual) {
        log('error', '[BulkProcessor] Error executing batch:', err);
        return;
      }
      throw err;
    });

    const trackedTask = handledPromise.catch(() => {}).finally(() => {
      inFlight.delete(trackedTask);
    });
    inFlight.add(trackedTask);

    return handledPromise;
  };

  const instance = {
    /**
     * Push an item to the batch.
     * @param {T} item
     */
    push(item) {
      if (destroyed) {
        throw new Error(
          '[BulkProcessor] Cannot push to a destroyed processor.',
        );
      }
      if (shuttingDown) {
        throw new Error(
          '[BulkProcessor] Cannot push while processor is shutting down.',
        );
      }

      batch.push(item);

      if (batch.length >= size) {
        clearTimer();
        executeCurrentBatch({ isManual: false });
      } else if (timerId === null) {
        timerId = setTimeout(() => {
          timerId = null;
          executeCurrentBatch({ isManual: false });
        }, timeout);
      }
    },

    /**
     * Flush any pending items and wait for all in-flight batches to finish.
     * @returns {Promise<void>}
     */
    async flush() {
      clearTimer();
      const currentPromise =
        batch.length > 0
          ? executeCurrentBatch({ isManual: true })
          : Promise.resolve();
      await Promise.all([currentPromise, ...inFlight]);
    },

    /**
     * Gracefully flush remaining items before shutdown.
     * @returns {Promise<void>}
     */
    async gracefulShutdown() {
      if (destroyed) {
        return;
      }
      shuttingDown = true;
      clearTimer();

      try {
        if (batch.length > 0) {
          await executeCurrentBatch({ isManual: true });
          log(
            'log',
            '[BulkProcessor] Flushed remaining batch before shutdown.',
          );
        }
        if (inFlight.size > 0) {
          await Promise.all([...inFlight]);
        }
      } catch (err) {
        log('error', '[BulkProcessor] Error flushing before shutdown:', err);
      } finally {
        unregisterProcessor(instance);
        shuttingDown = false;
      }
    },

    /**
     * Cancel pending timers, discard buffered items, and detach shutdown listeners.
     */
    destroy() {
      destroyed = true;
      clearTimer();
      batch = [];
      unregisterProcessor(instance);
    },
  };

  Object.defineProperty(instance, '_log', {
    value: log,
    enumerable: false,
  });

  if (autoShutdown) {
    registerProcessor(instance);
  }

  return instance;
};

module.exports = {
  BulkProcessor,
};
