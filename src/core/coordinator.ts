import type { SyncOutcome, TriggerSource } from './outcome';

export interface CoordinatorOptions {
  onChange?: (running: boolean) => void;
}

interface PendingRequest {
  source: TriggerSource;
  promise: Promise<SyncOutcome | null>;
  resolve: (outcome: SyncOutcome | null) => void;
}

/**
 * Serial coordinator: runs at most one sync at a time.
 * Triggers arriving during a run are coalesced into a single pending rerun.
 */
export class SyncCoordinator {
  private _running = false;
  private _disposed = false;
  private pending: PendingRequest | null = null;
  private lastOutcome: SyncOutcome | null = null;

  constructor(
    private readonly runSync: (source: TriggerSource) => Promise<SyncOutcome>,
    private readonly options: CoordinatorOptions = {},
  ) {}

  get running(): boolean {
    return this._running;
  }

  get hasPending(): boolean {
    return this.pending !== null;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  getLastOutcome(): SyncOutcome | null {
    return this.lastOutcome;
  }

  trigger(source: TriggerSource): Promise<SyncOutcome | null> {
    if (this._disposed) {
      return Promise.resolve(null);
    }
    if (this._running) {
      if (!this.pending) {
        let resolve!: (outcome: SyncOutcome | null) => void;
        const promise = new Promise<SyncOutcome | null>((res) => {
          resolve = res;
        });
        this.pending = { source, promise, resolve };
      } else if (source === 'manual') {
        this.pending.source = 'manual';
      }
      return this.pending.promise;
    }
    return this.startRun(source);
  }

  /** Cancel not-yet-started pending work; an in-flight Git operation is not killed. */
  dispose(): void {
    this._disposed = true;
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve(null);
    }
  }

  private startRun(source: TriggerSource): Promise<SyncOutcome | null> {
    this._running = true;
    this.emit();

    const run = (async (): Promise<SyncOutcome> => {
      try {
        return await this.runSync(source);
      } catch (error) {
        return {
          kind: 'failed',
          reason: 'internal',
          message: error instanceof Error ? error.message : String(error),
        };
      }
    })();

    return run.then((outcome) => {
      this.lastOutcome = outcome;
      this._running = false;
      this.emit();

      const next = this.pending;
      if (next && !this._disposed) {
        this.pending = null;
        void this.startRun(next.source).then((nextOutcome) => next.resolve(nextOutcome));
      } else if (next) {
        this.pending = null;
        next.resolve(null);
      }
      return outcome;
    });
  }

  private emit(): void {
    this.options.onChange?.(this._running);
  }
}
