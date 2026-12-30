export interface BulkProcessorLogger {
  log?: (...args: any[]) => void;
  error?: (...args: any[]) => void;
}

export interface BulkProcessorOptions<T = any> {
  onError?: (error: unknown, failedBatch: T[]) => void;
  autoShutdown?: boolean;
  logger?: BulkProcessorLogger | null;
}

export interface BulkProcessorInstance<T = any> {
  push(item: T): void;
  flush(): Promise<void>;
  gracefulShutdown(): Promise<void>;
  destroy(): void;
}

export declare function BulkProcessor<T = any>(
  size: number,
  timeout: number,
  batchFunc: (items: T[]) => Promise<unknown> | unknown,
  options?: BulkProcessorOptions<T>,
): BulkProcessorInstance<T>;
