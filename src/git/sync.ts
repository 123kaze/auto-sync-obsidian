import type {
  FailedOutcome,
  GitOperation,
  PauseReason,
  PausedOutcome,
  SyncOutcome,
} from '../core/outcome';
import { GitError, redactSecrets } from './errors';
import { GitClient, type GitClientTimeouts } from './git-client';
import {
  OBSIDIAN_CONFIG_DIR,
  disallowedObsidianEntries,
  isAllowedSyncableIndexEntry,
} from './obsidian-policy';
import { OBSIDIAN_ROOT_PATHSPEC, isObsidianPath, type PorcelainStatus } from './porcelain';
import { Preflight } from './preflight';
import type { GitRunner } from './runner';

export type SyncStage =
  | 'preflight'
  | 'ls-remote'
  | 'fetch'
  | 'tree-check'
  | 'add'
  | 'merge'
  | 'push';

export interface GitSyncServiceOptions {
  runner: GitRunner;
  vaultPath: string;
  localTimeoutMs?: number;
  networkTimeoutMs?: number;
  now?: () => Date;
  syncObsidianSettings?: boolean;
  configDir?: string;
}

export type StatusReport =
  | {
      ok: true;
      message: string;
      branch: string;
      remote: string;
      syncBranch: string;
      head: string | null;
      worktree: PorcelainStatus;
    }
  | {
      ok: false;
      reason: PauseReason | 'internal';
      message: string;
      paths?: string[];
      operation?: GitOperation;
      worktree?: PorcelainStatus;
      localCommit?: string | null;
      remoteCommit?: string | null;
    };

interface LocalCommitResult {
  kind: 'ok';
  head: string | null;
  created: boolean;
}

interface LocalPauseResult {
  kind: 'paused';
  reason: PauseReason;
  message: string;
  paths?: string[];
}

type CommitLocalWorkResult = LocalCommitResult | LocalPauseResult;

function joinPaths(paths: string[]): string {
  return paths.join('、');
}

/**
 * Finds disallowed root `.obsidian` entries (in any letter case) in a pinned commit
 * without passing pathspec magic to `git ls-tree`. With settings sync enabled, only
 * exact regular whitelist JSON files under the exact lowercase root are permitted.
 */
async function trackedObsidianPolicyViolations(
  client: GitClient,
  commit: string,
  syncObsidianSettings: boolean,
): Promise<string[]> {
  const topLevel = await client.lsTreeTopLevelEntries(commit);
  const roots = topLevel.filter((entry) => isObsidianPath(entry.path));
  if (roots.length === 0) {
    return [];
  }
  const found: string[] = [];
  for (const root of roots) {
    const exactAllowedRoot =
      syncObsidianSettings &&
      root.path === OBSIDIAN_CONFIG_DIR &&
      root.type === 'tree' &&
      root.mode === '040000';
    if (exactAllowedRoot) {
      const entries = await client.lsTreeEntries(commit, root.path);
      for (const entry of entries) {
        if (
          entry.path === OBSIDIAN_CONFIG_DIR &&
          entry.type === 'tree' &&
          entry.mode === '040000'
        ) {
          continue;
        }
        if (entry.type !== 'blob' || !isAllowedSyncableIndexEntry(entry.path, entry.mode)) {
          found.push(entry.path);
        }
      }
      continue;
    }
    if (root.type === 'tree') {
      const contents = await client.lsTreeContents(commit, root.path);
      if (contents.length > 0) {
        found.push(...contents);
      } else {
        found.push(root.path);
      }
    } else {
      found.push(root.path);
    }
  }
  return [...new Set(found)];
}

export function classifyPushFailure(stderr: string): 'push-rejected' | 'network' | 'git-error' {
  if (
    /\[rejected\]|non-fast-forward|fetch first|stale info|failed to push some refs|remote rejected|pre-receive hook declined|\[remote rejected\]/i.test(
      stderr,
    )
  ) {
    return 'push-rejected';
  }
  if (
    /unable to access|could not read from remote|could not read Username|could not resolve host|connection (reset|refused|timed out)|operation timed out|authentication failed|repository not found|network is unreachable|terminal prompts disabled|no such file or directory/i.test(
      stderr,
    )
  ) {
    return 'network';
  }
  return 'git-error';
}

/**
 * Observable Git synchronization state machine, independent of Obsidian.
 *
 * Invariants:
 * - explicit local branch/upstream, explicit fetch ref and push refspec;
 * - root `.obsidian` is never staged, committed or pushed unless portable settings sync
 *   is enabled and the path is an exact whitelisted regular JSON file;
 * - fetch is explicit and merges use a fixed commit ID;
 * - conflicts, in-progress operations and user-staged changes stop without changing state;
 * - no force push, stash, reset, clean or automatic abort;
 * - local commits survive network or push failures, and success is only reported after push.
 */
export class GitSyncService {
  private readonly client: GitClient;
  private readonly preflight: Preflight;
  private readonly now: () => Date;
  private readonly syncObsidianSettings: boolean;

  constructor(options: GitSyncServiceOptions) {
    const timeouts: Partial<GitClientTimeouts> = {};
    if (options.localTimeoutMs !== undefined) {
      timeouts.localMs = options.localTimeoutMs;
    }
    if (options.networkTimeoutMs !== undefined) {
      timeouts.networkMs = options.networkTimeoutMs;
    }
    this.syncObsidianSettings = options.syncObsidianSettings === true;
    const policy = {
      syncObsidianSettings: this.syncObsidianSettings,
      configDir: options.configDir,
    };
    this.client = new GitClient(options.runner, options.vaultPath, timeouts, policy);
    this.preflight = new Preflight(this.client, options.vaultPath, policy);
    this.now = options.now ?? (() => new Date());
  }

  async getStatus(): Promise<StatusReport> {
    try {
      const pre = await this.preflight.check();
      if (!pre.ok) {
        return {
          ok: false,
          reason: pre.reason,
          message: pre.message,
          paths: pre.paths,
          operation: pre.operation,
          worktree: pre.worktree,
          localCommit: pre.localCommit,
          remoteCommit: pre.remoteCommit,
        };
      }
      return {
        ok: true,
        message: 'Git 仓库状态正常，可以同步。',
        branch: pre.branch,
        remote: pre.remote,
        syncBranch: pre.syncBranch,
        head: pre.head,
        worktree: pre.worktree,
      };
    } catch (error) {
      return {
        ok: false,
        reason: 'internal',
        message: describeError(error),
      };
    }
  }

  async hasPendingWorktreeChanges(): Promise<boolean> {
    return this.client.hasEligibleWorktreeChanges();
  }

  async sync(): Promise<SyncOutcome> {
    let stage: SyncStage = 'preflight';
    let localCommit: string | null = null;
    let remoteCommit: string | null = null;

    try {
      const pre = await this.preflight.check();
      if (!pre.ok) {
        return {
          kind: 'paused',
          reason: pre.reason,
          message: pre.message,
          paths: pre.paths,
          operation: pre.operation,
          ...(pre.localCommit !== undefined ? { localCommit: pre.localCommit } : {}),
          ...(pre.remoteCommit !== undefined ? { remoteCommit: pre.remoteCommit } : {}),
        };
      }
      localCommit = pre.head;

      // Resolve and fetch the explicit remote branch before making a local commit, so a
      // reachable remote that tracks disallowed .obsidian/ entries is rejected before
      // history is changed.
      let fetchError: GitError | null = null;
      stage = 'ls-remote';
      try {
        const listed = await this.client.lookupRemoteBranch(pre.remote, pre.syncBranch);
        if (listed) {
          stage = 'fetch';
          remoteCommit = await this.client.fetchRemoteBranch(pre.remote, pre.syncBranch);
        }
      } catch (error) {
        if (error instanceof GitError) {
          fetchError = error;
        } else {
          throw error;
        }
      }

      if (fetchError) {
        // Offline or unreachable remote: still preserve local edits as a local commit.
        stage = 'add';
        const recheck = await this.recheckPinnedStatePause(
          pre.branch,
          pre.head,
          localCommit,
          null,
        );
        if (recheck) {
          return recheck;
        }
        const local = await this.commitLocalWork(localCommit);
        if (local.kind === 'paused') {
          return {
            kind: 'paused',
            reason: local.reason,
            message: local.message,
            paths: local.paths,
            localCommit,
          };
        }
        localCommit = local.head;
        return this.failureFromError(
          fetchError,
          fetchError.command === 'ls-remote' ? 'ls-remote' : 'fetch',
          localCommit,
          null,
        );
      }

      if (remoteCommit) {
        stage = 'tree-check';
        const remoteObsidian = await trackedObsidianPolicyViolations(
          this.client,
          remoteCommit,
          this.syncObsidianSettings,
        );
        if (remoteObsidian.length > 0) {
          return {
            kind: 'paused',
            reason: 'remote-obsidian-tracked',
            paths: remoteObsidian,
            localCommit: pre.head,
            remoteCommit,
            message: this.syncObsidianSettings
              ? `远端分支提交包含不允许同步的 .obsidian/ 路径（${joinPaths(remoteObsidian)}）。` +
                '仅允许根 .obsidian/ 下精确白名单 JSON 常规文件；插件不会合并或覆盖其余配置、符号链接或 gitlink。'
              : `远端分支提交包含被跟踪的 .obsidian/（${joinPaths(remoteObsidian)}）。` +
                '请先在插件外从远端历史中移除该目录并提交；插件不会合并、覆盖或提交 .obsidian/。',
          };
        }
      }

      stage = 'add';
      const recheck = await this.recheckPinnedStatePause(
        pre.branch,
        pre.head,
        localCommit,
        remoteCommit,
      );
      if (recheck) {
        return recheck;
      }
      const local = await this.commitLocalWork(localCommit);
      if (local.kind === 'paused') {
        return {
          kind: 'paused',
          reason: local.reason,
          message: local.message,
          paths: local.paths,
          localCommit,
          remoteCommit,
        };
      }
      localCommit = local.head;
      const createdCommit = local.created;

      if (!localCommit) {
        if (remoteCommit) {
          return {
            kind: 'paused',
            reason: 'unborn-head-with-remote',
            localCommit: null,
            remoteCommit,
            message:
              '本地分支尚无提交，而远端分支已有提交。请先在插件外合并或重新克隆远端仓库；插件不会覆盖本地工作树。',
          };
        }
        return {
          kind: 'success',
          message: '没有需要同步的内容（本地尚无提交，远端分支也不存在）。',
          head: null,
          localCommit: null,
          remoteCommit: null,
          createdCommit: false,
          merged: false,
          pushed: false,
        };
      }

      stage = 'tree-check';
      const localObsidian = await trackedObsidianPolicyViolations(
        this.client,
        localCommit,
        this.syncObsidianSettings,
      );
      if (localObsidian.length > 0) {
        return {
          kind: 'paused',
          reason: 'local-obsidian-tracked',
          paths: localObsidian,
          localCommit,
          remoteCommit,
          message:
            `同步提交中意外包含不允许同步的 .obsidian/ 路径（${joinPaths(localObsidian)}），已停止且未合并或推送。` +
            '请在插件外处理这些跟踪条目后重试。',
        };
      }

      let merged = false;
      if (remoteCommit) {
        stage = 'merge';
        const mergeGuard = await this.recheckPinnedStatePause(
          pre.branch,
          localCommit,
          localCommit,
          remoteCommit,
        );
        if (mergeGuard) {
          return mergeGuard;
        }
        const alreadyContainsRemote = await this.client.isAncestor(remoteCommit, localCommit);
        if (!alreadyContainsRemote) {
          const preMergeLocal = localCommit;
          try {
            await this.client.merge(remoteCommit);
          } catch (error) {
            if (error instanceof GitError && error.kind === 'exit') {
              const conflicts = await this.client.unmergedPaths().catch(() => []);
              if (conflicts.length > 0) {
                return {
                  kind: 'paused',
                  reason: 'conflict',
                  paths: conflicts,
                  localCommit: preMergeLocal,
                  remoteCommit,
                  message:
                    `自动合并产生冲突：${joinPaths(conflicts)}。本地提交 ${preMergeLocal} 与远端提交 ${remoteCommit} 均已保留；` +
                    '请手动解决冲突、提交后重试。插件不会中止合并、重置或挑选一侧。',
                };
              }
            }
            throw error;
          }
          const mergedHead = await this.client.headCommit();
          if (!mergedHead) {
            throw new GitError('合并后无法读取 HEAD。', { kind: 'exit', command: 'merge' });
          }
          // A fast-forward lands exactly on the fetched commit; a divergent merge creates a new commit.
          merged = mergedHead !== remoteCommit;
          localCommit = mergedHead;
        }
      }

      // Defense in depth: validate every outgoing commit, not only the final tip.
      stage = 'tree-check';
      const outgoingCommits = await this.client.revListOutgoing(localCommit, remoteCommit);
      for (const commit of outgoingCommits) {
        const violations = await trackedObsidianPolicyViolations(
          this.client,
          commit,
          this.syncObsidianSettings,
        );
        if (violations.length > 0) {
          return {
            kind: 'paused',
            reason: 'local-obsidian-tracked',
            paths: violations,
            localCommit,
            remoteCommit,
            message:
              `待推送的本地提交 ${commit} 包含不允许同步的 .obsidian/ 路径（${joinPaths(violations)}），已停止且未推送。` +
              '已发布历史中已存在的排除文件不受影响；请在插件外处理未发布历史中的跟踪条目后重试。',
          };
        }
      }
      const trackedEntries = await this.client.lsFilesStage([OBSIDIAN_ROOT_PATHSPEC]);
      const trackedObsidian = [
        ...new Set(
          disallowedObsidianEntries(trackedEntries, this.syncObsidianSettings).map(
            (entry) => entry.path,
          ),
        ),
      ];
      if (trackedObsidian.length > 0) {
        return {
          kind: 'paused',
          reason: 'local-obsidian-tracked',
          paths: trackedObsidian,
          localCommit,
          remoteCommit,
          message:
            `不允许同步的 .obsidian/ 路径出现在本地跟踪文件中（${joinPaths(trackedObsidian)}），已停止且未推送。` +
            '请在插件外处理这些跟踪条目后重试。',
        };
      }

      stage = 'push';
      await this.client.pushHead(pre.remote, pre.syncBranch, localCommit);

      return {
        kind: 'success',
        message: '同步成功。',
        head: localCommit,
        localCommit,
        remoteCommit,
        createdCommit,
        merged,
        pushed: true,
      };
    } catch (error) {
      return this.failureFromError(error, stage, localCommit, remoteCommit);
    }
  }

  private async recheckPinnedStatePause(
    expectedBranch: string,
    expectedHead: string | null,
    localCommit: string | null,
    remoteCommit: string | null,
  ): Promise<PausedOutcome | null> {
    const check = await this.preflight.recheckPinnedState(expectedBranch, expectedHead);
    if (!check) {
      return null;
    }
    const mergedLocalCommit =
      check.localCommit !== undefined ? check.localCommit : localCommit;
    const mergedRemoteCommit =
      check.remoteCommit !== undefined ? check.remoteCommit : remoteCommit;
    return {
      kind: 'paused',
      reason: check.reason,
      message: check.message,
      paths: check.paths,
      operation: check.operation,
      localCommit: mergedLocalCommit,
      ...(mergedRemoteCommit !== null ? { remoteCommit: mergedRemoteCommit } : {}),
    };
  }

  private async commitLocalWork(head: string | null): Promise<CommitLocalWorkResult> {
    await this.client.addAllExceptObsidian();
    const summary = await this.client.status();
    const indexEntries = await this.client.lsFilesStage([OBSIDIAN_ROOT_PATHSPEC]);
    const stagedObsidian = [
      ...new Set(
        disallowedObsidianEntries(indexEntries, this.syncObsidianSettings).map(
          (entry) => entry.path,
        ),
      ),
    ];
    if (stagedObsidian.length > 0) {
      return {
        kind: 'paused',
        reason: 'local-obsidian-tracked',
        paths: stagedObsidian,
        message:
          `不允许同步的 .obsidian/ 文件出现在暂存区（${joinPaths(stagedObsidian)}），已停止且未提交。` +
          '请在插件外处理这些跟踪条目后重试。',
      };
    }
    if (summary.staged.length === 0) {
      return { kind: 'ok', head, created: false };
    }
    const message = `obsidian-git-sync: ${this.now().toISOString()}`;
    const newHead = await this.client.commit(message);
    return { kind: 'ok', head: newHead, created: true };
  }

  private failureFromError(
    error: unknown,
    stage: SyncStage,
    localCommit: string | null,
    remoteCommit: string | null,
  ): FailedOutcome {
    const base = { localCommit, remoteCommit };

    if (error instanceof GitError) {
      if (error.kind === 'launch') {
        return { kind: 'failed', reason: 'git-unavailable', message: error.message, ...base };
      }
      if (error.kind === 'timeout') {
        return {
          kind: 'failed',
          reason: 'timeout',
          message: `${error.message} 本地内容与已有提交未受影响。`,
          ...base,
        };
      }
      if (stage === 'push') {
        const reason = classifyPushFailure(error.stderr);
        const hint =
          reason === 'push-rejected'
            ? ' 推送被拒绝（可能远端已有新提交或钩子拒绝）；本地提交已保留，下次同步会重新获取并合并后再试。'
            : reason === 'network'
              ? ' 推送时网络或远端不可用；本地提交已保留，恢复后重试。'
              : '';
        return { kind: 'failed', reason, message: `${error.message}${hint}`, ...base };
      }
      if (stage === 'ls-remote' || stage === 'fetch') {
        return {
          kind: 'failed',
          reason: 'network',
          message: `${error.message} 网络或远端暂时不可用；本地内容与本地提交已保留，恢复后重试。`,
          ...base,
        };
      }
      return { kind: 'failed', reason: 'git-error', message: error.message, ...base };
    }

    return { kind: 'failed', reason: 'internal', message: describeError(error), ...base };
  }
}

function describeError(error: unknown): string {
  if (error instanceof GitError) {
    return error.message;
  }
  if (error instanceof Error) {
    return redactSecrets(error.message);
  }
  return redactSecrets(String(error));
}

export type { PausedOutcome };
