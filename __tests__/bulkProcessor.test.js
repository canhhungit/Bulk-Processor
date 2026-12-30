const { spawn } = require('child_process');
const path = require('path');
const { BulkProcessor } = require('../src/index');

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
};

describe('BulkProcessor', () => {
  let batchFunc;
  let processors = [];

  const createProcessor = (size, timeout, fn = batchFunc, options = {}) => {
    const proc = BulkProcessor(size, timeout, fn, {
      logger: null,
      ...options,
    });
    processors.push(proc);
    return proc;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    batchFunc = jest.fn().mockResolvedValue();
    processors = [];
  });

  afterEach(() => {
    for (const proc of processors) {
      proc.destroy();
    }
    processors = [];
    jest.useRealTimers();
  });

  test('should call batchFunc when batch is full', async () => {
    const processor = createProcessor(3, 1000);

    processor.push(1);
    processor.push(2);
    processor.push(3);

    await flushMicrotasks();

    expect(batchFunc).toHaveBeenCalledTimes(1);
    expect(batchFunc).toHaveBeenCalledWith([1, 2, 3]);
  });

  test('should flush immediately when size is 1 (regression)', async () => {
    const processor = createProcessor(1, 1000);

    processor.push('first');
    processor.push('second');
    await processor.flush();

    expect(batchFunc).toHaveBeenCalledTimes(2);
    expect(batchFunc).toHaveBeenNthCalledWith(1, ['first']);
    expect(batchFunc).toHaveBeenNthCalledWith(2, ['second']);
  });

  test('should call batchFunc after timeout when batch not full', async () => {
    const processor = createProcessor(5, 1000);

    processor.push(1);
    processor.push(2);

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();

    expect(batchFunc).toHaveBeenCalledTimes(1);
    expect(batchFunc).toHaveBeenCalledWith([1, 2]);
  });

  test('should reset batch and timer after each execution', async () => {
    const processor = createProcessor(2, 1000);

    processor.push('a');
    processor.push('b');
    processor.push('c');
    processor.push('d');

    await flushMicrotasks();

    expect(batchFunc).toHaveBeenCalledTimes(2);
    expect(batchFunc).toHaveBeenNthCalledWith(1, ['a', 'b']);
    expect(batchFunc).toHaveBeenNthCalledWith(2, ['c', 'd']);

    processor.push('e');
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();

    expect(batchFunc).toHaveBeenCalledTimes(3);
    expect(batchFunc).toHaveBeenNthCalledWith(3, ['e']);
  });

  test('should flush manually and skip calling batchFunc when empty', async () => {
    const processor = createProcessor(10, 1000);

    await processor.flush();
    expect(batchFunc).not.toHaveBeenCalled();

    processor.push('x');
    await processor.flush();

    expect(batchFunc).toHaveBeenCalledTimes(1);
    expect(batchFunc).toHaveBeenCalledWith(['x']);

    await processor.flush();
    expect(batchFunc).toHaveBeenCalledTimes(1);
  });

  test('should wait for in-flight batches when flush or gracefulShutdown is called', async () => {
    let resolveInFlight;
    const asyncBatchFunc = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const processor = createProcessor(2, 1000, asyncBatchFunc);
    processor.push(1);
    processor.push(2);

    let flushCompleted = false;
    const flushPromise = processor.flush().then(() => {
      flushCompleted = true;
    });

    await flushMicrotasks();
    expect(flushCompleted).toBe(false);

    resolveInFlight();
    await flushPromise;
    expect(flushCompleted).toBe(true);

    // Also verify gracefulShutdown waits for in-flight when batch is empty
    processor.push(3);
    processor.push(4);
    let shutdownDone = false;
    const shutdownPromise = processor.gracefulShutdown().then(() => {
      shutdownDone = true;
    });
    await flushMicrotasks();
    expect(shutdownDone).toBe(false);
    resolveInFlight();
    await shutdownPromise;
    expect(shutdownDone).toBe(true);
  });

  test('should validate constructor arguments', () => {
    expect(() => BulkProcessor(0, 1000, batchFunc)).toThrow(RangeError);
    expect(() => BulkProcessor(-1, 1000, batchFunc)).toThrow(RangeError);
    expect(() => BulkProcessor(1.5, 1000, batchFunc)).toThrow(RangeError);
    expect(() => BulkProcessor('3', 1000, batchFunc)).toThrow(RangeError);

    expect(() => BulkProcessor(3, -10, batchFunc)).toThrow(RangeError);
    expect(() => BulkProcessor(3, NaN, batchFunc)).toThrow(RangeError);
    expect(() => BulkProcessor(3, Infinity, batchFunc)).toThrow(RangeError);

    expect(() => BulkProcessor(3, 1000, null)).toThrow(TypeError);
    expect(() => BulkProcessor(3, 1000, batchFunc, null)).toThrow(TypeError);
    expect(() =>
      BulkProcessor(3, 1000, batchFunc, { onError: 'not-a-fn' }),
    ).toThrow(TypeError);
  });

  test('should handle errors safely for manual flush, background flush, and onError', async () => {
    const boom = new Error('boom');
    const customLogger = { log: jest.fn(), error: jest.fn() };
    const failingFn = jest.fn().mockRejectedValue(boom);

    const pManual = createProcessor(5, 1000, failingFn, {
      logger: customLogger,
    });
    pManual.push('m1');
    await expect(pManual.flush()).rejects.toThrow('boom');

    const pBackground = createProcessor(2, 1000, failingFn, {
      logger: customLogger,
    });
    pBackground.push('b1');
    pBackground.push('b2');
    await flushMicrotasks();
    expect(customLogger.error).toHaveBeenCalledWith(
      '[BulkProcessor] Error executing batch:',
      boom,
    );

    const onError = jest.fn();
    const syncThrowFn = jest.fn(() => {
      throw new Error('sync-boom');
    });
    const pWithOnError = createProcessor(5, 1000, syncThrowFn, { onError });
    pWithOnError.push('e1');
    await pWithOnError.flush();
    expect(onError).toHaveBeenCalledWith(expect.any(Error), ['e1']);
  });

  test('should cancel pending execution and block push when destroyed', async () => {
    const processor = createProcessor(10, 1000);

    processor.push('cancel-me');
    processor.destroy();
    await processor.gracefulShutdown(); // no-op when destroyed

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();

    expect(batchFunc).not.toHaveBeenCalled();
    expect(() => processor.push('after-destroy')).toThrow(
      '[BulkProcessor] Cannot push to a destroyed processor.',
    );
  });

  test('should block push while gracefulShutdown is in progress and catch shutdown errors', async () => {
    let resolveFn;
    const slowFn = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveFn = resolve;
        }),
    );

    const processor = createProcessor(5, 1000, slowFn);
    processor.push('item-1');

    const shutdownPromise = processor.gracefulShutdown();
    expect(() => processor.push('item-2')).toThrow(
      '[BulkProcessor] Cannot push while processor is shutting down.',
    );

    await flushMicrotasks();
    resolveFn();
    await shutdownPromise;

    const customLogger = { log: jest.fn(), error: jest.fn() };
    const failingShutdown = createProcessor(
      5,
      1000,
      jest.fn().mockRejectedValue(new Error('shutdown-fail')),
      { logger: customLogger },
    );
    failingShutdown.push('item-3');
    await failingShutdown.gracefulShutdown();
    expect(customLogger.error).toHaveBeenCalledWith(
      '[BulkProcessor] Error flushing before shutdown:',
      expect.any(Error),
    );
  });

  test('should share a single set of process listeners across 25 instances and clean up on destroy', () => {
    const baseSigInt = process.listenerCount('SIGINT');
    const baseSigTerm = process.listenerCount('SIGTERM');
    const baseBeforeExit = process.listenerCount('beforeExit');

    const created = [];
    for (let i = 0; i < 25; i++) {
      created.push(createProcessor(5, 1000));
    }

    expect(process.listenerCount('SIGINT')).toBe(baseSigInt + 1);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigTerm + 1);
    expect(process.listenerCount('beforeExit')).toBe(baseBeforeExit + 1);

    for (const proc of created) {
      proc.destroy();
    }

    expect(process.listenerCount('SIGINT')).toBe(baseSigInt);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigTerm);
    expect(process.listenerCount('beforeExit')).toBe(baseBeforeExit);
  });

  test('should not attach process listeners when autoShutdown is false', () => {
    const baseSigInt = process.listenerCount('SIGINT');
    const baseSigTerm = process.listenerCount('SIGTERM');
    const baseBeforeExit = process.listenerCount('beforeExit');

    createProcessor(5, 1000, batchFunc, { autoShutdown: false });

    expect(process.listenerCount('SIGINT')).toBe(baseSigInt);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigTerm);
    expect(process.listenerCount('beforeExit')).toBe(baseBeforeExit);
  });

  test('should flush remaining items on beforeExit event', async () => {
    const processor = createProcessor(10, 5000);
    processor.push('before-exit-item');

    process.emit('beforeExit', 0);
    await flushMicrotasks();

    expect(batchFunc).toHaveBeenCalledTimes(1);
    expect(batchFunc).toHaveBeenCalledWith(['before-exit-item']);
  });

  test('should flush remaining items when SIGTERM handler is invoked', async () => {
    const beforeListeners = new Set(process.listeners('SIGTERM'));
    const processor = createProcessor(10, 5000);
    const sigTermHandler = process
      .listeners('SIGTERM')
      .find((fn) => !beforeListeners.has(fn));

    expect(typeof sigTermHandler).toBe('function');
    processor.push('sigterm-item');

    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      await sigTermHandler();
    } finally {
      killSpy.mockRestore();
    }

    expect(batchFunc).toHaveBeenCalledTimes(1);
    expect(batchFunc).toHaveBeenCalledWith(['sigterm-item']);
  });

  test('should flush remaining items and exit cleanly on SIGINT in child process', async () => {
    jest.useRealTimers();
    const indexPath = path.resolve(__dirname, '../src/index.js');

    const script = `
      const { BulkProcessor } = require(${JSON.stringify(indexPath)});
      const p = BulkProcessor(10, 60000, async (items) => {
        console.log('FLUSHED:' + JSON.stringify(items));
      });
      p.push('sigint-item');
      console.log('READY');
      setInterval(() => {}, 10000);
    `;

    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let sentSigInt = false;

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
        if (!sentSigInt && stdout.includes('READY')) {
          sentSigInt = true;
          child.kill('SIGINT');
        }
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', reject);
      child.on('exit', (code, signal) => {
        resolve({ code, signal, stdout, stderr });
      });
    });

    expect(result.stdout).toContain('FLUSHED:["sigint-item"]');
    expect(result.signal).toBe('SIGINT');
  });
});
