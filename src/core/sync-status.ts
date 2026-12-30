import type {
  FailureReason,
  GitOperation,
  PauseReason,
  SyncOutcome,
} from './outcome';

export interface StatusError {
  reason: FailureReason;
  message: string;
  at: string;
}

export interface StatusPause {
  reason: PauseReason;
  message: string;
  paths: string[];
  operation?: GitOperation;
  localCommit?: string | null;
  remoteCommit?: string | null;
  at: string;
}

export interface SyncStatusSnapshot {
  running: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: SyncOutcome | null;
  lastError: StatusError | null;
  pause: StatusPause | null;
  conflictPaths: string[];
  conflictLocalCommit: string | null;
  conflictRemoteCommit: string | null;
}

const PAUSE_LABELS: Record<PauseReason, string> = {
  'not-a-repository': '不是 Git 仓库',
  'not-git-root': '不是仓库根目录',
  'bare-repository': '裸仓库',
  'detached-head': '分离的 HEAD',
  'invalid-branch': '分支无效',
  'missing-upstream': '缺少上游分支',
  'upstream-remote-missing': '上游远端缺失',
  'ambiguous-remote': '远端 URL 不唯一或不一致',
  'mirror-remote': '远端启用了镜像推送',
  'custom-config-dir': '不支持自定义配置目录',
  'repository-changed': '同步期间仓库状态变化',
  'invalid-sync-branch': '同步分支无效',
  'git-operation': 'Git 操作进行中',
  conflict: '合并冲突',
  'staged-changes': '暂存区已有更改',
  'local-obsidian-tracked': '本地跟踪了 .obsidian',
  'remote-obsidian-tracked': '远端跟踪了 .obsidian',
  'unborn-head-with-remote': '本地尚无提交',
};

const FAILURE_LABELS: Record<FailureReason, string> = {
  network: '网络或远端不可用',
  'push-rejected': '推送被拒绝',
  'git-unavailable': '找不到 Git',
  timeout: 'Git 超时',
  'git-error': 'Git 错误',
  internal: '内部错误',
};

export function pauseReasonLabel(reason: PauseReason): string {
  return PAUSE_LABELS[reason] ?? reason;
}

export function failureReasonLabel(reason: FailureReason): string {
  return FAILURE_LABELS[reason] ?? reason;
}

/**
 * Keeps last-success, last-error and pause state. Failures and pauses never update
 * lastSuccessAt; only an outcome of kind "success" does.
 */
export class SyncStatusTracker {
  private running = false;
  private lastAttemptAt: string | null = null;
  private lastSuccessAt: string | null;
  private lastOutcome: SyncOutcome | null = null;
  private lastError: StatusError | null = null;
  private pause: StatusPause | null = null;
  private conflictPaths: string[] = [];
  private conflictLocalCommit: string | null = null;
  private conflictRemoteCommit: string | null = null;

  constructor(initialLastSuccessAt: string | null = null) {
    this.lastSuccessAt =
      typeof initialLastSuccessAt === 'string' && initialLastSuccessAt.length > 0
        ? initialLastSuccessAt
        : null;
  }

  /** Restore the persisted last-success timestamp after a plugin reload. */
  restoreLastSuccess(at: string | null): void {
    this.lastSuccessAt = typeof at === 'string' && at.length > 0 ? at : null;
  }

  /** Restore merge-conflict details read from Git when opening the UI after reload. */
  restoreConflictDetails(
    paths: string[],
    localCommit: string | null,
    remoteCommit: string | null,
  ): void {
    const uniquePaths = [...new Set(paths)];
    this.conflictPaths = uniquePaths;
    this.conflictLocalCommit = localCommit;
    this.conflictRemoteCommit = remoteCommit;
    this.pause = {
      reason: 'git-operation',
      operation: 'merge',
      message:
        `检测到进行中的合并冲突；本地提交 ${localCommit ?? '未知'}，远端提交 ${remoteCommit ?? '未知'}。` +
        '请手动解决并提交后重试；插件不会自动解决冲突或选择任何一侧。',
      paths: uniquePaths,
      localCommit,
      remoteCommit,
      at: this.lastAttemptAt ?? new Date().toISOString(),
    };
  }

  onAttemptStarted(at: string): void {
    this.running = true;
    this.lastAttemptAt = at;
  }

  onFinished(outcome: SyncOutcome, at: string): void {
    this.running = false;
    this.lastOutcome = outcome;
    if (outcome.kind === 'success') {
      this.lastSuccessAt = at;
      this.lastError = null;
      this.pause = null;
      this.conflictPaths = [];
      this.conflictLocalCommit = null;
      this.conflictRemoteCommit = null;
      return;
    }
    if (outcome.kind === 'paused') {
      const paths = outcome.paths ?? [];
      const mergeConflictContext =
        outcome.reason === 'conflict' ||
        (outcome.reason === 'git-operation' && outcome.operation === 'merge');
      if (outcome.reason === 'conflict') {
        this.conflictLocalCommit = outcome.localCommit ?? null;
        this.conflictRemoteCommit = outcome.remoteCommit ?? null;
      } else if (mergeConflictContext) {
        if (outcome.localCommit) {
          this.conflictLocalCommit = outcome.localCommit;
        }
        if (outcome.remoteCommit) {
          this.conflictRemoteCommit = outcome.remoteCommit;
        }
      } else {
        this.conflictLocalCommit = null;
        this.conflictRemoteCommit = null;
      }
      this.pause = {
        reason: outcome.reason,
        message: outcome.message,
        paths,
        operation: outcome.operation,
        ...(mergeConflictContext
          ? {
              localCommit: this.conflictLocalCommit,
              remoteCommit: this.conflictRemoteCommit,
            }
          : {}),
        at,
      };
      this.conflictPaths =
        outcome.reason === 'conflict' || outcome.reason === 'git-operation' ? paths : [];
      this.lastError = null;
      return;
    }
    this.lastError = {
      reason: outcome.reason,
      message: outcome.message,
      at,
    };
    this.pause = null;
    this.conflictPaths = [];
    this.conflictLocalCommit = null;
    this.conflictRemoteCommit = null;
  }

  snapshot(): SyncStatusSnapshot {
    return {
      running: this.running,
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      lastOutcome: this.lastOutcome,
      lastError: this.lastError ? { ...this.lastError } : null,
      pause: this.pause ? { ...this.pause, paths: [...this.pause.paths] } : null,
      conflictPaths: [...this.conflictPaths],
      conflictLocalCommit: this.conflictLocalCommit,
      conflictRemoteCommit: this.conflictRemoteCommit,
    };
  }
}

function pad(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatTime(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay) {
    return clock;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

export function formatStatusBar(snapshot: SyncStatusSnapshot, now: Date = new Date()): string {
  if (snapshot.running) {
    return 'Git 同步：运行中…';
  }
  if (snapshot.pause) {
    const conflict =
      snapshot.conflictPaths.length > 0 ? `（${snapshot.conflictPaths.length} 个冲突文件）` : '';
    return `Git 同步：已暂停 - ${pauseReasonLabel(snapshot.pause.reason)}${conflict}`;
  }
  if (snapshot.lastError) {
    return `Git 同步：失败 - ${failureReasonLabel(snapshot.lastError.reason)}`;
  }
  if (snapshot.lastSuccessAt) {
    return `Git 同步：上次成功 ${formatTime(snapshot.lastSuccessAt, now)}`;
  }
  return 'Git 同步：未同步';
}

export function formatStatusDetails(snapshot: SyncStatusSnapshot): string[] {
  const lines: string[] = [];
  lines.push(
    `上次成功：${snapshot.lastSuccessAt ? formatLocalDateTime(snapshot.lastSuccessAt) : '尚未成功'}`,
  );
  lines.push(
    `上次尝试：${snapshot.lastAttemptAt ? formatLocalDateTime(snapshot.lastAttemptAt) : '尚未尝试'}`,
  );
  if (snapshot.pause) {
    const operation = snapshot.pause.operation ? `（${snapshot.pause.operation}）` : '';
    lines.push(`当前暂停：${pauseReasonLabel(snapshot.pause.reason)}${operation}`);
    lines.push(`说明：${snapshot.pause.message}`);
    if (snapshot.pause.paths.length > 0) {
      lines.push(`暂停路径：${snapshot.pause.paths.join('、')}`);
    }
  }
  if (snapshot.lastError) {
    lines.push(`最近错误：${failureReasonLabel(snapshot.lastError.reason)}`);
    lines.push(`说明：${snapshot.lastError.message}`);
  }
  if (snapshot.conflictPaths.length > 0) {
    lines.push(`冲突路径：${snapshot.conflictPaths.join('、')}`);
  }
  if (snapshot.conflictLocalCommit || snapshot.conflictRemoteCommit) {
    if (snapshot.conflictLocalCommit) {
      lines.push(`冲突本地提交（localCommit）：${snapshot.conflictLocalCommit}`);
    }
    if (snapshot.conflictRemoteCommit) {
      lines.push(`冲突远端提交（remoteCommit）：${snapshot.conflictRemoteCommit}`);
    }
    if (snapshot.conflictLocalCommit && snapshot.conflictRemoteCommit) {
      lines.push(
        `只读查看双方版本：git show ${snapshot.conflictLocalCommit}:<path> 与 git show ${snapshot.conflictRemoteCommit}:<path>`,
      );
    }
    lines.push('不会自动解决冲突或选择任何一侧；请手动处理并提交后重试。');
  }
  return lines;
}
