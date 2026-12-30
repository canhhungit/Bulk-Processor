# Bulk Processor

[![npm version](https://img.shields.io/npm/v/bulk-processor.svg)](https://www.npmjs.com/package/bulk-processor) [![npm downloads](https://img.shields.io/npm/dm/bulk-processor.svg)](https://www.npmjs.com/package/bulk-processor)

A lightweight, **zero-dependency** utility to process items in bulk with size, timeout, and graceful shutdown control.  
Useful for batching operations such as API calls, database writes, or logging.

---

## 📦 Installation

### npm (npmjs.org)

```bash
npm install bulk-processor
# or
yarn add bulk-processor
```

### GitHub Packages

Add `@canhhungit:registry=https://npm.pkg.github.com` to your `.npmrc`, then:

```bash
npm install @canhhungit/bulk-processor
```

---

## 🚀 Usage

### JavaScript (CommonJS)

```js
const { BulkProcessor } = require('bulk-processor');

const processor = BulkProcessor(
  5,
  2000,
  async (batch) => {
    console.log('Processing batch:', batch);
  },
  {
    onError: (err, failedBatch) => {
      console.error('Batch failed:', err, failedBatch);
    },
  },
);

processor.push(1);
processor.push(2);
processor.push(3);

// Flush manually and wait for in-flight batches
await processor.flush();

// Clean up timers & process listeners when done
processor.destroy();
```

---

### TypeScript / ESM

```ts
import { BulkProcessor } from 'bulk-processor';

interface LogEvent {
  id: number;
  message: string;
}

const processor = BulkProcessor<LogEvent>(5, 2000, async (batch) => {
  console.log('Processing batch:', batch);
});

processor.push({ id: 1, message: 'started' });
processor.push({ id: 2, message: 'completed' });

await processor.flush();
processor.destroy();
```

---

## ⚙️ API

### `BulkProcessor<T = any>(size, timeout, batchFunc, options?)`

| Parameter | Type | Description |
| --- | --- | --- |
| `size` | `number` | Maximum number of items per batch (integer `>= 1`) |
| `timeout` | `number` | Maximum time in milliseconds before a batch is processed (`>= 0`) |
| `batchFunc` | `(items: T[]) => Promise<unknown> \| unknown` | Function to process a batch of items |
| `options` | `BulkProcessorOptions<T>` | Optional configuration object |

#### `options`

| Property | Type | Default | Description |
| --- | --- | --- | --- |
| `onError` | `(error: unknown, failedBatch: T[]) => void` | `undefined` | Error handler for failed batches |
| `autoShutdown` | `boolean` | `true` | Automatically flush remaining items on `SIGINT`, `SIGTERM`, and `beforeExit` |
| `logger` | `{ log?: Function, error?: Function } \| null` | `console` | Custom logger or `null` to silence internal logs |

### Returns (`BulkProcessorInstance<T>`)

- `push(item: T): void` → Add an item to the batch. Triggers immediately when `size` is reached or schedules a timer for `timeout` ms. Throws if called after `destroy()` or during `gracefulShutdown()`.
- `flush(): Promise<void>` → Immediately process any remaining items (if non-empty) and wait for all in-flight batches to finish.
- `gracefulShutdown(): Promise<void>` → Flush remaining items, wait for in-flight batches, and detach shutdown hooks safely.
- `destroy(): void` → Cancel pending timers, discard buffered items, and detach from shared process shutdown listeners.

---

## 📘 Example Use Cases

- Buffering API calls to avoid rate limits
- Grouping database inserts for performance
- Logging events in bulk

---

## 📄 License

MIT © [canhhungit](https://github.com/canhhungit/Bulk-Processor)

👉 [View on npm](https://www.npmjs.com/package/bulk-processor)
