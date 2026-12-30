import { describe, expect, it } from 'vitest';
import { SyncCoordinator } from '../src/core/coordinator';
import { outcomeSignature, type SyncOutcome, type TriggerSource } from '../src/core/outcome';
import {
  DEFAULT_SETTINGS,
  MAX_INTERVAL_MINUTES,
  sanitizeSettings,
} from '../src/core/settings';
import {
  SyncStatusTracker,
  formatStatusBar,
  formatStatusDetails,
} from '../src/core/sync-status';
import {
  TriggerManager,
  type CoordinatorLike,
  type TimerApi,
  type TriggerManagerOptions,
  type TriggerSettingsView,
} from '../src/core/triggers';

const success: SyncOutcome = {
  kind: 'success',
  message: '同步成功。',
  head: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  localCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  remoteCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  createdCommit: true,
  merged: false,
  pushed: true,
};

class FakeTimers implements TimerApi {
  now = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, { at: number; interval?: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { at: this.now + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  setInterval(fn: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.tasks.set(id, { at: this.now + ms, interval: ms, fn });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Number.POSITIVE_INFINITY;
      for (const [id, task] of this.tasks) {
        if (task.at <= target && task.at < nextAt) {
          nextId = id;
          nextAt = task.at;
        }
      }
      if (nextId === null) {
        break;
      }
      const task = this.tasks.get(nextId);
      if (!task) {
        break;
      }
      this.now = task.at;
      if (task.interval !== undefined) {
        task.at = this.now + task.interval;
      } else {
        this.tasks.delete(nextId);
      }
      task.fn();
    }
    this.now = target;
  }

  activeCount(): number {
    return this.tasks.size;
  }
}

/** Resolves when a run callback is entered, so tests never depend on microtask counts. */
function createRunStartSignal() {
  let notify: (() => void) | null = null;
  return {
    notifyRunStart(): void {
      const resolve = notify;
      notify = null;
      resolve?.();
    },
    waitForRunStart(): Promise<void> {
      return new Promise<void>((resolve) => {
        notify = resolve;
      });
    },
  };
}

function makeTriggerHarness(
  initial: Partial<TriggerSettingsView> = {},
  managerOptions: Partial<TriggerManagerOptions> = {},
) {
  const settings: TriggerSettingsView = {
    syncOnStartup: false,
    syncIntervalMinutes: 0,
    syncOnSave: false,
    syncOnSwitch: false,
    syncOnFileChange: false,
    syncOnInactivity: false,
    ...initial,
  };
  const timers = new FakeTimers();
  const calls: TriggerSource[] = [];
  const coordinator: CoordinatorLike = {
    trigger: async (source) => {
      calls.push(source);
      return success;
    },
  };
  const manager = new TriggerManager(coordinator, () => ({ ...settings }), {
    timers,
    saveDebounceMs: 1500,
    switchDebounceMs: 600,
    ...managerOptions,
  });
  return { settings, timers, calls, manager };
}

describe('SyncCoordinator', () => {
  it('runs serially and coalesces triggers arriving during a run into one pending rerun', async () => {
    const pending: Array<{ source: TriggerSource; resolve: (outcome: SyncOutcome) => void }> = [];
    const calls: TriggerSource[] = [];
    let active = 0;
    let maxActive = 0;
    const runStart = createRunStartSignal();

    const coordinator = new SyncCoordinator((source) => {
      calls.push(source);
      runStart.notifyRunStart();
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<SyncOutcome>((resolve) => {
        pending.push({
          source,
          resolve: (outcome) => {
            active -= 1;
            resolve(outcome);
          },
        });
      });
    });

    const first = coordinator.trigger('manual');
    expect(coordinator.running).toBe(true);
    expect(pending.map((entry) => entry.source)).toEqual(['manual']);

    const queuedOne = coordinator.trigger('timer');
    const queuedTwo = coordinator.trigger('save');
    const queuedThree = coordinator.trigger('switch');
    expect(queuedOne).toBe(queuedTwo);
    expect(queuedTwo).toBe(queuedThree);
    expect(coordinator.hasPending).toBe(true);
    expect(calls).toEqual(['manual']);

    const secondRunStarted = runStart.waitForRunStart();
    pending[0].resolve(success);
    await secondRunStarted;
    expect(calls).toEqual(['manual', 'timer']);
    expect(pending.map((entry) => entry.source)).toEqual(['manual', 'timer']);

    pending[1].resolve(success);
    expect(await first).toEqual(success);
    expect(await queuedOne).toEqual(success);
    await Promise.resolve();

    expect(maxActive).toBe(1);
    expect(coordinator.running).toBe(false);
    expect(coordinator.hasPending).toBe(false);
  });

  it('upgrades a pending request to manual and converts unexpected errors to failed outcomes', async () => {
    const pending: Array<{ source: TriggerSource; resolve: (outcome: SyncOutcome) => void }> = [];
    const calls: TriggerSource[] = [];
    const runStart = createRunStartSignal();
    const coordinator = new SyncCoordinator((source) => {
      calls.push(source);
      runStart.notifyRunStart();
      if (source === 'timer') {
        return Promise.reject(new Error('boom'));
      }
      return new Promise<SyncOutcome>((resolve) => {
        pending.push({ source, resolve });
      });
    });

    const first = coordinator.trigger('startup');
    const queued = coordinator.trigger('timer');
    const queuedManual = coordinator.trigger('manual');
    expect(queuedManual).toBe(queued);

    const secondRunStarted = runStart.waitForRunStart();
    pending[0].resolve(success);
    await secondRunStarted;
    expect(calls).toEqual(['startup', 'manual']);

    pending[1].resolve(success);
    await first;
    await queued;
  });

  it('cancels pending work on dispose without waiting for the in-flight run to stop', async () => {
    const pending: Array<(outcome: SyncOutcome) => void> = [];
    const calls: TriggerSource[] = [];
    const coordinator = new SyncCoordinator((source) => {
      calls.push(source);
      return new Promise<SyncOutcome>((resolve) => pending.push(resolve));
    });

    const first = coordinator.trigger('manual');
    const queued = coordinator.trigger('timer');
    coordinator.dispose();
    expect(await queued).toBeNull();
    expect(await coordinator.trigger('manual')).toBeNull();
    expect(calls).toEqual(['manual']);

    pending[0](success);
    await first;
    await Promise.resolve();
    expect(calls).toEqual(['manual']);
    expect(coordinator.running).toBe(false);
  });

  it('turns a thrown error from the runner into a failed outcome', async () => {
    const coordinator = new SyncCoordinator(async () => {
      throw new Error('unexpected');
    });
    const outcome = await coordinator.trigger('manual');
    expect(outcome?.kind, outcome?.message).toBe('failed');
    if (outcome?.kind === 'failed') {
      expect(outcome.reason, outcome.message).toBe('internal');
    }
  });

  it('normalizes merge-conflict and in-progress merge retry signatures', () => {
    const first: SyncOutcome = {
      kind: 'paused',
      reason: 'conflict',
      message: 'conflict',
      paths: ['notes/b.md', 'notes/a.md'],
      localCommit: 'local',
      remoteCommit: 'remote',
    };
    const retry: SyncOutcome = {
      kind: 'paused',
      reason: 'git-operation',
      operation: 'merge',
      message: 'merge in progress',
      paths: ['notes/a.md', 'notes/b.md'],
    };
    expect(outcomeSignature(first)).toBe('paused:conflict:notes/a.md|notes/b.md');
    expect(outcomeSignature(retry)).toBe(outcomeSignature(first));
  });
});

describe('TriggerManager', () => {
  it('triggers startup and the default 10-minute interval, and supports disabling it', () => {
    const harness = makeTriggerHarness({ syncOnStartup: true, syncIntervalMinutes: 10 });
    harness.manager.start();
    expect(harness.calls).toEqual(['startup']);

    harness.timers.advance(10 * 60_000 - 1);
    expect(harness.calls).toEqual(['startup']);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['startup', 'timer']);
    harness.timers.advance(10 * 60_000);
    expect(harness.calls).toEqual(['startup', 'timer', 'timer']);

    harness.settings.syncIntervalMinutes = 0;
    harness.manager.refresh();
    harness.timers.advance(60 * 60_000);
    expect(harness.calls).toEqual(['startup', 'timer', 'timer']);
  });

  it('skips startup when disabled but still schedules the timer', () => {
    const harness = makeTriggerHarness({ syncOnStartup: false, syncIntervalMinutes: 1 });
    harness.manager.start();
    expect(harness.calls).toEqual([]);
    harness.timers.advance(60_000);
    expect(harness.calls).toEqual(['timer']);
  });

  it('debounces save events, ignores non-Markdown and disabled settings', () => {
    const harness = makeTriggerHarness({ syncOnSave: true });
    harness.manager.start();

    harness.manager.notifySave(false);
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual([]);

    harness.manager.notifySave(true);
    harness.timers.advance(500);
    harness.manager.notifySave(true);
    harness.timers.advance(500);
    harness.manager.notifySave(true);
    harness.timers.advance(1499);
    expect(harness.calls).toEqual([]);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['save']);

    harness.settings.syncOnSave = false;
    harness.manager.refresh();
    harness.manager.notifySave(true);
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual(['save']);

    harness.settings.syncOnSave = true;
    harness.manager.notifySave(true);
    harness.settings.syncOnSave = false;
    harness.manager.refresh();
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual(['save']);
  });

  it('triggers only when leaving a Markdown view and coalesces rapid switches', () => {
    const harness = makeTriggerHarness({ syncOnSwitch: true });
    harness.manager.start();

    harness.manager.notifyActiveLeafChange(false, true, false);
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual([]);

    harness.manager.notifyActiveLeafChange(true, true, true);
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual([]);

    harness.manager.notifyActiveLeafChange(true, true, false);
    harness.timers.advance(300);
    harness.manager.notifyActiveLeafChange(true, false, false);
    harness.timers.advance(599);
    expect(harness.calls).toEqual([]);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['switch']);

    harness.settings.syncOnSwitch = false;
    harness.manager.notifyActiveLeafChange(true, false, false);
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual(['switch']);
  });

  it('cancels pending timers on dispose and ignores later events', () => {
    const harness = makeTriggerHarness({
      syncOnStartup: true,
      syncIntervalMinutes: 10,
      syncOnSave: true,
      syncOnSwitch: true,
      syncOnFileChange: true,
      syncOnInactivity: true,
    });
    harness.manager.start();
    harness.manager.notifySave(true);
    harness.manager.notifyActiveLeafChange(true, false, false);
    harness.manager.notifyFileChange();
    expect(harness.timers.activeCount()).toBeGreaterThan(0);

    harness.manager.dispose();
    expect(harness.timers.activeCount()).toBe(0);
    harness.manager.notifySave(true);
    harness.manager.notifyActiveLeafChange(true, false, false);
    harness.manager.notifyFileChange();
    harness.manager.notifyUserActivity();
    harness.timers.advance(60 * 60_000);
    expect(harness.calls).toEqual(['startup']);
    expect(harness.manager.isStarted).toBe(false);
  });

  it('debounces on-disk file changes with a 5s trailing window and honors its toggle', () => {
    const harness = makeTriggerHarness({ syncOnFileChange: true });
    harness.manager.start();

    harness.manager.notifyFileChange();
    harness.timers.advance(4_999);
    expect(harness.calls).toEqual([]);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['file-change']);

    harness.manager.notifyFileChange();
    harness.timers.advance(3_000);
    harness.manager.notifyFileChange();
    harness.timers.advance(4_999);
    expect(harness.calls).toEqual(['file-change']);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['file-change', 'file-change']);

    harness.manager.notifyFileChange(true);
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual(['file-change', 'file-change']);

    harness.manager.notifyFileChange();
    harness.settings.syncOnFileChange = false;
    harness.manager.refresh();
    harness.manager.notifyFileChange();
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual(['file-change', 'file-change']);

    harness.settings.syncOnFileChange = true;
    harness.manager.notifyFileChange();
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual(['file-change', 'file-change', 'file-change']);
  });

  it('uses a trailing dirty probe to ignore clean writeback and trigger dirty edits without input', () => {
    let dirty = false;
    let probes = 0;
    const harness = makeTriggerHarness(
      { syncOnFileChange: true, syncOnSave: true },
      {
        hasDirtyChanges: () => {
          probes += 1;
          return dirty;
        },
      },
    );
    harness.manager.start();

    // Events during sync are retained, but a clean writeback probe does not trigger.
    harness.manager.setSyncInProgress(true);
    harness.manager.notifyFileChange();
    harness.manager.notifyFileChange();
    harness.timers.advance(10_000);
    expect(harness.calls).toEqual([]);
    expect(probes).toBe(0);
    harness.manager.setSyncInProgress(false);
    harness.timers.advance(4_999);
    expect(probes).toBe(0);
    harness.timers.advance(1);
    expect(probes).toBe(1);
    expect(harness.calls).toEqual([]);

    // Delayed writeback events after sync also probe clean and stay quiet.
    harness.manager.notifyFileChange();
    harness.timers.advance(5_000);
    expect(probes).toBe(2);
    expect(harness.calls).toEqual([]);

    // A real dirty change during sync without any trusted input is not lost.
    dirty = true;
    harness.manager.setSyncInProgress(true);
    harness.manager.notifyFileChange();
    harness.manager.setSyncInProgress(false);
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual(['file-change']);

    // Events before sync start are probed after sync instead of double-pushing.
    dirty = false;
    harness.manager.notifyFileChange();
    harness.manager.setSyncInProgress(true);
    harness.manager.setSyncInProgress(false);
    harness.timers.advance(5_000);
    expect(harness.calls).toEqual(['file-change']);

    // Legacy explicit save events are retained during sync without input heuristics.
    harness.manager.setSyncInProgress(true);
    harness.manager.notifySave(true);
    harness.timers.advance(1_500);
    expect(harness.calls).toEqual(['file-change', 'save']);
    harness.manager.setSyncInProgress(false);
  });

  it('ignores stale async dirty probe results and re-probes after events', async () => {
    const resolvers: Array<(dirty: boolean) => void> = [];
    const harness = makeTriggerHarness(
      { syncOnFileChange: true },
      {
        hasDirtyChanges: () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    );
    harness.manager.start();
    harness.manager.notifyFileChange();
    harness.timers.advance(5_000);
    expect(resolvers.length).toBe(1);

    harness.manager.notifyFileChange();
    resolvers[0](true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls).toEqual([]);

    harness.timers.advance(5_000);
    expect(resolvers.length).toBe(2);
    resolvers[1](true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls).toEqual(['file-change']);
  });

  it('does not falsely clear active probe state when overlapping probes settle early', async () => {
    const resolvers: Array<(dirty: boolean) => void> = [];
    const harness = makeTriggerHarness(
      { syncOnFileChange: true },
      {
        hasDirtyChanges: () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    );
    harness.manager.start();
    harness.manager.notifyFileChange();
    harness.timers.advance(5_000);
    harness.manager.notifyFileChange();
    harness.timers.advance(5_000);
    expect(resolvers.length).toBe(2);

    resolvers[0](true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls).toEqual([]);

    // Probe 2 is still in flight, so starting a sync must remember to probe afterward.
    harness.manager.setSyncInProgress(true);
    resolvers[1](true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls).toEqual([]);
    harness.manager.setSyncInProgress(false);
    harness.timers.advance(5_000);
    expect(resolvers.length).toBe(3);
    resolvers[2](true);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.calls).toEqual(['file-change']);
  });

  it('fires one inactivity sync after 60s, re-arming only after new trusted input', () => {
    const harness = makeTriggerHarness({ syncOnInactivity: true });
    harness.manager.start();

    harness.timers.advance(59_999);
    expect(harness.calls).toEqual([]);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['inactivity']);

    harness.timers.advance(180_000);
    expect(harness.calls).toEqual(['inactivity']);

    harness.manager.notifyUserActivity();
    harness.timers.advance(59_999);
    expect(harness.calls).toEqual(['inactivity']);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['inactivity', 'inactivity']);

    harness.manager.notifyUserActivity();
    harness.timers.advance(30_000);
    harness.manager.notifyUserActivity();
    harness.timers.advance(59_999);
    expect(harness.calls).toEqual(['inactivity', 'inactivity']);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['inactivity', 'inactivity', 'inactivity']);

    harness.manager.notifyUserActivity();
    harness.settings.syncOnInactivity = false;
    harness.manager.refresh();
    harness.timers.advance(120_000);
    expect(harness.calls).toEqual(['inactivity', 'inactivity', 'inactivity']);

    harness.settings.syncOnInactivity = true;
    harness.manager.refresh();
    harness.timers.advance(59_999);
    expect(harness.calls).toEqual(['inactivity', 'inactivity', 'inactivity']);
    harness.timers.advance(1);
    expect(harness.calls).toEqual(['inactivity', 'inactivity', 'inactivity', 'inactivity']);
  });
});

describe('sync status tracking', () => {
  const t1 = '2026-01-02T10:00:00.000Z';

  it('restores a persisted last success timestamp across reload', () => {
    const restored = new SyncStatusTracker(t1);
    expect(restored.snapshot().lastSuccessAt).toBe(t1);
    expect(formatStatusBar(restored.snapshot(), new Date('2026-01-02T12:00:00.000Z'))).toContain(
      '上次成功',
    );

    const reloaded = new SyncStatusTracker();
    reloaded.restoreLastSuccess(t1);
    expect(reloaded.snapshot().lastSuccessAt).toBe(t1);
    reloaded.restoreLastSuccess(null);
    expect(reloaded.snapshot().lastSuccessAt).toBeNull();
  });

  it('restores both conflict commit IDs and paths when opening details after reload', () => {
    const tracker = new SyncStatusTracker();
    tracker.restoreConflictDetails(['notes/a.md'], 'aaaa1111', 'bbbb2222');
    const snapshot = tracker.snapshot();
    expect(snapshot.conflictPaths).toEqual(['notes/a.md']);
    expect(snapshot.conflictLocalCommit).toBe('aaaa1111');
    expect(snapshot.conflictRemoteCommit).toBe('bbbb2222');
    expect(snapshot.pause?.reason).toBe('git-operation');
    expect(snapshot.pause?.operation).toBe('merge');
    expect(snapshot.pause?.localCommit).toBe('aaaa1111');
    expect(snapshot.pause?.remoteCommit).toBe('bbbb2222');
    const details = formatStatusDetails(snapshot).join('\n');
    expect(details).toContain('aaaa1111');
    expect(details).toContain('bbbb2222');
    expect(details).toContain('git show aaaa1111:<path>');
    expect(details).toContain('git show bbbb2222:<path>');
  });
  const t2 = '2026-01-02T10:01:00.000Z';
  const t3 = '2026-01-02T10:02:00.000Z';
  const t4 = '2026-01-02T10:03:00.000Z';

  const failure: SyncOutcome = {
    kind: 'failed',
    reason: 'network',
    message: 'offline',
    localCommit: 'a',
  };
  const conflict: SyncOutcome = {
    kind: 'paused',
    reason: 'conflict',
    message: 'merge conflict in notes/baseline.md',
    paths: ['notes/baseline.md', 'other.md'],
    localCommit: 'local',
    remoteCommit: 'remote',
  };

  it('never updates last success time on failure or pause, and clears conflict paths on success', () => {
    const tracker = new SyncStatusTracker();
    expect(formatStatusBar(tracker.snapshot())).toContain('未同步');

    tracker.onAttemptStarted(t1);
    expect(tracker.snapshot().running).toBe(true);
    tracker.onFinished(success, t1);
    expect(tracker.snapshot().lastSuccessAt).toBe(t1);
    expect(tracker.snapshot().running).toBe(false);

    tracker.onAttemptStarted(t2);
    tracker.onFinished(failure, t2);
    let snapshot = tracker.snapshot();
    expect(snapshot.lastSuccessAt).toBe(t1);
    expect(snapshot.lastError).toMatchObject({ reason: 'network', message: 'offline', at: t2 });
    expect(snapshot.pause).toBeNull();
    expect(formatStatusBar(snapshot)).toContain('失败');
    expect(formatStatusDetails(snapshot).join('\n')).toContain('offline');

    tracker.onAttemptStarted(t3);
    tracker.onFinished(conflict, t3);
    snapshot = tracker.snapshot();
    expect(snapshot.lastSuccessAt).toBe(t1);
    expect(snapshot.lastError).toBeNull();
    expect(snapshot.pause?.reason).toBe('conflict');
    expect(snapshot.conflictPaths).toEqual(['notes/baseline.md', 'other.md']);
    expect(snapshot.conflictLocalCommit).toBe('local');
    expect(snapshot.conflictRemoteCommit).toBe('remote');
    const bar = formatStatusBar(snapshot);
    expect(bar).toContain('已暂停');
    expect(bar).toContain('合并冲突');
    expect(bar).toContain('2 个冲突文件');
    const conflictDetails = formatStatusDetails(snapshot).join('\n');
    expect(conflictDetails).toContain('冲突路径：notes/baseline.md、other.md');
    expect(conflictDetails).toContain('localCommit）：local');
    expect(conflictDetails).toContain('remoteCommit）：remote');
    expect(conflictDetails).toContain('git show local:<path>');
    expect(conflictDetails).toContain('git show remote:<path>');
    expect(conflictDetails).toContain('不会自动解决冲突');

    const retry: SyncOutcome = {
      kind: 'paused',
      reason: 'git-operation',
      operation: 'merge',
      message: 'merge in progress',
      paths: ['notes/baseline.md', 'other.md'],
    };
    tracker.onAttemptStarted(t3);
    tracker.onFinished(retry, t3);
    snapshot = tracker.snapshot();
    expect(snapshot.pause?.reason).toBe('git-operation');
    expect(snapshot.pause?.operation).toBe('merge');
    expect(snapshot.conflictLocalCommit).toBe('local');
    expect(snapshot.conflictRemoteCommit).toBe('remote');
    expect(snapshot.pause?.localCommit).toBe('local');
    expect(snapshot.pause?.remoteCommit).toBe('remote');
    const retryDetails = formatStatusDetails(snapshot).join('\n');
    expect(retryDetails).toContain('localCommit）：local');
    expect(retryDetails).toContain('remoteCommit）：remote');

    tracker.onAttemptStarted(t4);
    tracker.onFinished(success, t4);
    snapshot = tracker.snapshot();
    expect(snapshot.lastSuccessAt).toBe(t4);
    expect(snapshot.pause).toBeNull();
    expect(snapshot.lastError).toBeNull();
    expect(snapshot.conflictPaths).toEqual([]);
    expect(snapshot.conflictLocalCommit).toBeNull();
    expect(snapshot.conflictRemoteCommit).toBeNull();
    expect(formatStatusBar(snapshot)).toContain('上次成功');
  });
});

describe('settings sanitization', () => {
  it('uses safe defaults and normalizes stored values', () => {
    expect(sanitizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(DEFAULT_SETTINGS.syncOnFileChange).toBe(true);
    expect(DEFAULT_SETTINGS.syncOnInactivity).toBe(true);
    expect(DEFAULT_SETTINGS.syncOnSave).toBe(false);
    expect(DEFAULT_SETTINGS.syncOnSwitch).toBe(false);

    const sanitized = sanitizeSettings({
      gitPath: '  /usr/local/bin/git  ',
      syncOnStartup: false,
      syncIntervalMinutes: -5,
      syncOnSave: 'yes',
      syncOnSwitch: true,
      syncOnFileChange: false,
      syncOnInactivity: 'yes',
      syncObsidianSettings: true,
      updateRepository: '  https://github.com/trusted-owner/trusted-repo.git  ',
      checkUpdatesOnStartup: false,
      autoUpdate: true,
    });
    expect(sanitized).toEqual({
      gitPath: '/usr/local/bin/git',
      syncOnStartup: false,
      syncIntervalMinutes: 0,
      syncOnSave: false,
      syncOnSwitch: true,
      syncOnFileChange: false,
      syncOnInactivity: true,
      syncObsidianSettings: true,
      updateRepository: 'trusted-owner/trusted-repo',
      checkUpdatesOnStartup: false,
      autoUpdate: true,
    });
    expect(
      sanitizeSettings({
        syncOnSave: true,
        syncOnSwitch: true,
        syncOnFileChange: false,
        syncOnInactivity: false,
      }),
    ).toMatchObject({
      syncOnSave: true,
      syncOnSwitch: true,
      syncOnFileChange: false,
      syncOnInactivity: false,
    });

    expect(sanitizeSettings({ syncIntervalMinutes: 99999 }).syncIntervalMinutes).toBe(
      MAX_INTERVAL_MINUTES,
    );
    expect(sanitizeSettings({ syncIntervalMinutes: '10' }).syncIntervalMinutes).toBe(10);
    expect(sanitizeSettings({ syncIntervalMinutes: 10.6 }).syncIntervalMinutes).toBe(11);
    expect(sanitizeSettings({ syncObsidianSettings: 'yes' }).syncObsidianSettings).toBe(false);
    expect(sanitizeSettings({ syncObsidianSettings: true }).syncObsidianSettings).toBe(true);
    expect(sanitizeSettings({ syncOnSave: false }).syncOnFileChange).toBe(false);
    expect(sanitizeSettings({ syncOnSave: false, syncOnFileChange: true }).syncOnFileChange).toBe(
      true,
    );
    expect(sanitizeSettings({ syncOnSave: true }).syncOnFileChange).toBe(true);
    expect(sanitizeSettings({ updateRepository: 42 }).updateRepository).toBe('');
  });
});
