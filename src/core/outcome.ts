export type TriggerSource =
  | 'manual'
  | 'timer'
  | 'startup'
  | 'save'
  | 'switch'
  | 'file-change'
  | 'inactivity';

export type GitOperation =
  | 'merge'
  | 'rebase'
  | 'cherry-pick'
  | 'revert'
  | 'bisect'
  | 'am'
  | 'sequencer';

export type PauseReason =
  | 'not-a-repository'
  | 'not-git-root'
  | 'bare-repository'
  | 'detached-head'
  | 'invalid-branch'
  | 'missing-upstream'
  | 'upstream-remote-missing'
  | 'ambiguous-remote'
  | 'mirror-remote'
  | 'custom-config-dir'
  | 'repository-changed'
  | 'invalid-sync-branch'
  | 'git-operation'
  | 'conflict'
  | 'staged-changes'
  | 'local-obsidian-tracked'
  | 'remote-obsidian-tracked'
  | 'unborn-head-with-remote';

export type FailureReason =
  | 'network'
  | 'push-rejected'
  | 'git-unavailable'
  | 'timeout'
  | 'git-error'
  | 'internal';

export interface SuccessOutcome {
  kind: 'success';
  message: string;
  head: string | null;
  localCommit: string | null;
  remoteCommit: string | null;
  createdCommit: boolean;
  merged: boolean;
  pushed: boolean;
}

export interface PausedOutcome {
  kind: 'paused';
  reason: PauseReason;
  message: string;
  paths?: string[];
  operation?: GitOperation;
  localCommit?: string | null;
  remoteCommit?: string | null;
}

export interface FailedOutcome {
  kind: 'failed';
  reason: FailureReason;
  message: string;
  localCommit?: string | null;
  remoteCommit?: string | null;
}

export type SyncOutcome = SuccessOutcome | PausedOutcome | FailedOutcome;

export function outcomeSignature(outcome: SyncOutcome): string {
  if (outcome.kind === 'success') {
    return 'success';
  }
  const mergeConflict =
    outcome.kind === 'paused' &&
    (outcome.reason === 'conflict' ||
      (outcome.reason === 'git-operation' && outcome.operation === 'merge'));
  const reason = mergeConflict ? 'conflict' : outcome.reason;
  const paths =
    outcome.kind === 'paused' && outcome.paths && outcome.paths.length > 0
      ? `:${[...outcome.paths].sort().join('|')}`
      : '';
  const operation =
    outcome.kind === 'paused' && !mergeConflict && outcome.operation
      ? `:${outcome.operation}`
      : '';
  return `${outcome.kind}:${reason}${operation}${paths}`;
}
