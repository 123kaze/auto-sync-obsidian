import type { SyncOutcome, TriggerSource } from './outcome';

export interface TriggerSettingsView {
  syncOnStartup: boolean;
  syncIntervalMinutes: number;
  syncOnSave: boolean;
  syncOnSwitch: boolean;
  syncOnFileChange: boolean;
  syncOnInactivity: boolean;
}

export interface TimerApi {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const systemTimers: TimerApi = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

export interface CoordinatorLike {
  trigger(source: TriggerSource): Promise<SyncOutcome | null>;
}

export interface TriggerManagerOptions {
  timers?: TimerApi;
  saveDebounceMs?: number;
  switchDebounceMs?: number;
  fileChangeDebounceMs?: number;
  inactivityMs?: number;
  /** Read-only dirty probe; defaults to true so simple callers keep firing. */
  hasDirtyChanges?: () => boolean | Promise<boolean>;
  dirtyProbe?: () => boolean | Promise<boolean>;
}

const DEFAULT_SAVE_DEBOUNCE_MS = 1500;
const DEFAULT_SWITCH_DEBOUNCE_MS = 600;
export const DEFAULT_FILE_CHANGE_DEBOUNCE_MS = 5000;
export const DEFAULT_INACTIVITY_MS = 60_000;

/**
 * Owns startup, timer, save, file-change, inactivity and note-switch triggers.
 * File changes use a trailing 5s debounce; inactivity fires once after 60s without
 * trusted input and re-arms only after new input. Settings are re-read on every event
 * and on refresh().
 */
export class TriggerManager {
  private readonly timers: TimerApi;
  private readonly saveDebounceMs: number;
  private readonly switchDebounceMs: number;
  private readonly fileChangeDebounceMs: number;
  private readonly inactivityMs: number;
  private readonly hasDirtyChanges: () => boolean | Promise<boolean>;
  private started = false;
  private intervalHandle: unknown = null;
  private saveHandle: unknown = null;
  private switchHandle: unknown = null;
  private fileChangeHandle: unknown = null;
  private inactivityHandle: unknown = null;
  private inactivityFired = false;
  private syncInProgress = false;
  private pendingFileChange = false;
  private probeTokenSeq = 0;
  private readonly activeProbeTokens = new Set<number>();
  private fileChangeSeq = 0;

  constructor(
    private readonly coordinator: CoordinatorLike,
    private readonly getSettings: () => TriggerSettingsView,
    options: TriggerManagerOptions = {},
  ) {
    this.timers = options.timers ?? systemTimers;
    this.saveDebounceMs = options.saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS;
    this.switchDebounceMs = options.switchDebounceMs ?? DEFAULT_SWITCH_DEBOUNCE_MS;
    this.fileChangeDebounceMs =
      options.fileChangeDebounceMs ?? DEFAULT_FILE_CHANGE_DEBOUNCE_MS;
    this.inactivityMs = options.inactivityMs ?? DEFAULT_INACTIVITY_MS;
    this.hasDirtyChanges = options.hasDirtyChanges ?? options.dirtyProbe ?? (() => true);
  }

  get isStarted(): boolean {
    return this.started;
  }

  /** Call once after the Obsidian workspace layout is ready. */
  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    const settings = this.getSettings();
    if (settings.syncOnStartup) {
      void this.coordinator.trigger('startup');
    }
    this.scheduleInterval();
    this.inactivityFired = false;
    this.armInactivityTimer();
  }

  /** Call after settings change to reschedule timers and cancel disabled debounces. */
  refresh(): void {
    if (!this.started) {
      return;
    }
    this.scheduleInterval();
    const settings = this.getSettings();
    if (!settings.syncOnSave) {
      this.clearSaveTimer();
    }
    if (!settings.syncOnSwitch) {
      this.clearSwitchTimer();
    }
    if (!settings.syncOnFileChange) {
      this.clearFileChangeTimer();
      this.pendingFileChange = false;
      this.fileChangeSeq += 1;
    }
    if (!settings.syncOnInactivity) {
      this.clearInactivityTimer();
      this.inactivityFired = false;
    } else if (this.inactivityHandle === null && !this.inactivityFired) {
      this.armInactivityTimer();
    }
  }

  /** Markdown file changed/saved on disk; rapid events are coalesced. */
  notifySave(isMarkdown: boolean): void {
    if (!this.started || !isMarkdown || !this.getSettings().syncOnSave) {
      return;
    }
    if (this.saveHandle !== null) {
      this.timers.clearTimeout(this.saveHandle);
    }
    this.saveHandle = this.timers.setTimeout(() => {
      this.saveHandle = null;
      if (this.started && this.getSettings().syncOnSave) {
        void this.coordinator.trigger('save');
      }
    }, this.saveDebounceMs);
  }

  /**
   * Any non-ignored on-disk note/attachment change. Trailing 5s debounce; all events
   * (including during sync) are retained and the trailing probe asks read-only Git
   * whether eligible changes remain, so clean writeback is ignored and real edits without
   * trusted input are never dropped.
   */
  notifyFileChange(selfInduced = false): void {
    if (!this.started || selfInduced || !this.getSettings().syncOnFileChange) {
      return;
    }
    this.fileChangeSeq += 1;
    if (this.syncInProgress) {
      this.pendingFileChange = true;
      return;
    }
    this.scheduleFileChangeTimer();
  }

  /** Trusted input in Obsidian; resets the one-shot inactivity timer. */
  notifyUserActivity(): void {
    if (!this.started) {
      return;
    }
    this.inactivityFired = false;
    if (this.getSettings().syncOnInactivity) {
      this.armInactivityTimer();
    }
  }

  /** Coordinator hooks: retain all file events during sync and probe afterward. */
  setSyncInProgress(active: boolean): void {
    if (!this.started) {
      this.syncInProgress = false;
      this.pendingFileChange = false;
      this.activeProbeTokens.clear();
      this.fileChangeSeq += 1;
      return;
    }
    if (active) {
      if (!this.syncInProgress) {
        this.syncInProgress = true;
        const hadPending = this.fileChangeHandle !== null || this.activeProbeTokens.size > 0;
        if (this.fileChangeHandle !== null) {
          this.clearFileChangeTimer();
        }
        if (hadPending) {
          this.pendingFileChange = true;
        }
        // Invalidate in-flight probes for this sequence; any later settlement is ignored.
        this.activeProbeTokens.clear();
        this.fileChangeSeq += 1;
      }
      return;
    }
    if (!this.syncInProgress) {
      return;
    }
    this.syncInProgress = false;
    const hadPending = this.pendingFileChange;
    this.pendingFileChange = false;
    if (hadPending && this.started && this.getSettings().syncOnFileChange) {
      this.scheduleFileChangeTimer();
    }
  }

  /**
   * Call on active-leaf-change/layout-change with the previous and current Markdown view.
   * Only leaving a Markdown view (switch away, switch to another note, or close) triggers.
   */
  notifyActiveLeafChange(
    previousWasMarkdown: boolean,
    currentIsMarkdown: boolean,
    sameView: boolean,
  ): void {
    if (!this.started || !this.getSettings().syncOnSwitch) {
      return;
    }
    if (!previousWasMarkdown) {
      return;
    }
    if (currentIsMarkdown && sameView) {
      return;
    }
    if (this.switchHandle !== null) {
      this.timers.clearTimeout(this.switchHandle);
    }
    this.switchHandle = this.timers.setTimeout(() => {
      this.switchHandle = null;
      if (this.started && this.getSettings().syncOnSwitch) {
        void this.coordinator.trigger('switch');
      }
    }, this.switchDebounceMs);
  }

  /** Cancel timers and listeners owned here; in-flight Git work is left to finish. */
  dispose(): void {
    this.started = false;
    if (this.intervalHandle !== null) {
      this.timers.clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.clearSaveTimer();
    this.clearSwitchTimer();
    this.clearFileChangeTimer();
    this.clearInactivityTimer();
    this.inactivityFired = false;
    this.syncInProgress = false;
    this.pendingFileChange = false;
    this.activeProbeTokens.clear();
    this.fileChangeSeq += 1;
  }

  private scheduleInterval(): void {
    if (this.intervalHandle !== null) {
      this.timers.clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    const minutes = this.getSettings().syncIntervalMinutes;
    if (minutes > 0) {
      this.intervalHandle = this.timers.setInterval(() => {
        if (this.started) {
          void this.coordinator.trigger('timer');
        }
      }, minutes * 60_000);
    }
  }

  private scheduleFileChangeTimer(): void {
    if (this.fileChangeHandle !== null) {
      this.timers.clearTimeout(this.fileChangeHandle);
    }
    const seq = this.fileChangeSeq;
    this.fileChangeHandle = this.timers.setTimeout(() => {
      this.fileChangeHandle = null;
      this.probeFileChange(seq);
    }, this.fileChangeDebounceMs);
  }

  private probeFileChange(seq: number): void {
    if (!this.started || !this.getSettings().syncOnFileChange) {
      return;
    }
    if (this.syncInProgress) {
      this.pendingFileChange = true;
      return;
    }
    let result: boolean | Promise<boolean>;
    try {
      result = this.hasDirtyChanges();
    } catch {
      result = true;
    }
    if (typeof result === 'boolean') {
      this.finishFileChangeProbe(seq, result);
      return;
    }
    const token = (this.probeTokenSeq += 1);
    this.activeProbeTokens.add(token);
    const settle = (dirty: boolean): void => {
      if (!this.activeProbeTokens.delete(token)) {
        return;
      }
      this.finishFileChangeProbe(seq, dirty);
    };
    void result.then(
      (dirty) => settle(dirty),
      () => settle(true),
    );
  }

  private finishFileChangeProbe(seq: number, dirty: boolean): void {
    if (!this.started || !this.getSettings().syncOnFileChange) {
      return;
    }
    if (seq !== this.fileChangeSeq) {
      return;
    }
    if (this.syncInProgress) {
      if (dirty) {
        this.pendingFileChange = true;
      }
      return;
    }
    if (dirty) {
      this.fileChangeSeq += 1;
      void this.coordinator.trigger('file-change');
    }
  }

  private armInactivityTimer(): void {
    this.clearInactivityTimer();
    if (!this.started || !this.getSettings().syncOnInactivity) {
      return;
    }
    this.inactivityHandle = this.timers.setTimeout(() => {
      this.inactivityHandle = null;
      this.inactivityFired = true;
      if (this.started && this.getSettings().syncOnInactivity) {
        void this.coordinator.trigger('inactivity');
      }
    }, this.inactivityMs);
  }

  private clearSaveTimer(): void {
    if (this.saveHandle !== null) {
      this.timers.clearTimeout(this.saveHandle);
      this.saveHandle = null;
    }
  }

  private clearSwitchTimer(): void {
    if (this.switchHandle !== null) {
      this.timers.clearTimeout(this.switchHandle);
      this.switchHandle = null;
    }
  }

  private clearFileChangeTimer(): void {
    if (this.fileChangeHandle !== null) {
      this.timers.clearTimeout(this.fileChangeHandle);
      this.fileChangeHandle = null;
    }
  }

  private clearInactivityTimer(): void {
    if (this.inactivityHandle !== null) {
      this.timers.clearTimeout(this.inactivityHandle);
      this.inactivityHandle = null;
    }
  }
}
