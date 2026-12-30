import { access, lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { GitOperation, PauseReason } from '../core/outcome';
import type { GitClient } from './git-client';
import {
  OBSIDIAN_CONFIG_DIR,
  SYNCABLE_OBSIDIAN_FILES,
  disallowedObsidianEntries,
  isAllowedSyncableIndexEntry,
  isCustomConfigDir,
  isSyncableObsidianPath,
  resolveConfigDir,
  type ObsidianSettingsSyncPolicy,
} from './obsidian-policy';
import { OBSIDIAN_ROOT_PATHSPEC, type PorcelainStatus } from './porcelain';

export interface PreflightOptions {
  syncObsidianSettings?: boolean;
  configDir?: string;
}

export interface PreflightOk {
  ok: true;
  repoRoot: string;
  branch: string;
  remote: string;
  syncBranch: string;
  head: string | null;
  worktree: PorcelainStatus;
}

export interface PreflightFail {
  ok: false;
  reason: PauseReason;
  message: string;
  paths?: string[];
  operation?: GitOperation;
  worktree?: PorcelainStatus;
  localCommit?: string | null;
  remoteCommit?: string | null;
}

export type PreflightResult = PreflightOk | PreflightFail;

interface OperationMarker {
  gitPath: string;
  operation: GitOperation;
}

const OPERATION_MARKERS: OperationMarker[] = [
  { gitPath: 'MERGE_HEAD', operation: 'merge' },
  { gitPath: 'rebase-merge', operation: 'rebase' },
  { gitPath: 'rebase-apply/applying', operation: 'am' },
  { gitPath: 'rebase-apply', operation: 'rebase' },
  { gitPath: 'CHERRY_PICK_HEAD', operation: 'cherry-pick' },
  { gitPath: 'REVERT_HEAD', operation: 'revert' },
  { gitPath: 'BISECT_LOG', operation: 'bisect' },
  { gitPath: 'sequencer', operation: 'sequencer' },
];

const OPERATION_LABELS: Record<GitOperation, string> = {
  merge: '合并 (merge)',
  rebase: '变基 (rebase)',
  'cherry-pick': '拣选 (cherry-pick)',
  revert: '回滚提交 (revert)',
  bisect: '二分查找 (bisect)',
  am: '应用补丁 (am)',
  sequencer: '批量拣选/回滚 (sequencer)',
};

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function canonicalPath(target: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(target);
  } catch {
    resolved = path.resolve(target);
  }
  const withoutTrailing = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? withoutTrailing.toLowerCase() : withoutTrailing;
}

function joinPaths(paths: string[] | undefined): string {
  if (!paths || paths.length === 0) {
    return '';
  }
  return paths.join('、');
}

/**
 * Read-only checks that decide whether it is safe to run a sync.
 * Nothing here changes the worktree, index, refs or Git configuration.
 */
export class Preflight {
  private readonly obsidianPolicy: ObsidianSettingsSyncPolicy;

  constructor(
    private readonly client: GitClient,
    private readonly vaultPath: string,
    options: PreflightOptions = {},
  ) {
    this.obsidianPolicy = {
      syncObsidianSettings: options.syncObsidianSettings === true,
      configDir: resolveConfigDir(options.configDir),
    };
  }

  async check(): Promise<PreflightResult> {
    const bare = await this.client.isBareRepository();
    if (bare === true) {
      return {
        ok: false,
        reason: 'bare-repository',
        message: '不能同步裸仓库；请在普通工作树（Vault）中打开。',
      };
    }

    const insideWorkTree = await this.client.isInsideWorkTree();
    if (!insideWorkTree) {
      return {
        ok: false,
        reason: 'not-a-repository',
        message: 'Vault 路径不是 Git 工作树。请先在 Vault 根目录初始化 Git 或克隆已有仓库。',
      };
    }

    const repoRoot = await this.client.showTopLevel();
    const [canonicalRoot, canonicalVault] = await Promise.all([
      canonicalPath(repoRoot),
      canonicalPath(this.vaultPath),
    ]);
    if (canonicalRoot !== canonicalVault) {
      return {
        ok: false,
        reason: 'not-git-root',
        message: `Vault 必须是 Git 仓库根目录，而不是子目录。当前仓库根为：${repoRoot}`,
      };
    }

    if (isCustomConfigDir(this.obsidianPolicy)) {
      return {
        ok: false,
        reason: 'custom-config-dir',
        message:
          `当前 Vault 使用自定义配置目录（${this.obsidianPolicy.configDir}），此版本暂不支持（无论是否开启便携设置同步）。` +
          '否则该目录可能被当作普通笔记同步；请在插件外使用默认的 .obsidian 配置目录后重试，插件不会移动该目录。',
      };
    }

    const operationPause = await this.operationPause();
    if (operationPause) {
      return operationPause;
    }

    const branch = await this.client.symbolicHeadBranch();
    if (!branch) {
      return {
        ok: false,
        reason: 'detached-head',
        message: 'HEAD 处于分离状态（detached HEAD）。请先切换到本地分支后再同步。',
      };
    }
    if (branch.startsWith('-') || !(await this.client.checkRefFormat(`refs/heads/${branch}`))) {
      return {
        ok: false,
        reason: 'invalid-branch',
        message: `当前分支名称无效：${branch}`,
      };
    }

    const remote = await this.client.configGet(`branch.${branch}.remote`);
    const mergeRef = await this.client.configGet(`branch.${branch}.merge`);
    if (!remote || remote === '.' || !mergeRef || !mergeRef.startsWith('refs/heads/')) {
      return {
        ok: false,
        reason: 'missing-upstream',
        message:
          `当前分支 ${branch} 未配置明确的远端上游分支。请先在终端设置上游` +
          `（例如 git branch --set-upstream-to=<remote>/${branch}），插件不会自动修改远端或上游。`,
      };
    }

    const syncBranch = mergeRef.slice('refs/heads/'.length);
    if (
      !syncBranch ||
      syncBranch.startsWith('-') ||
      !(await this.client.checkRefFormat(`refs/heads/${syncBranch}`))
    ) {
      return {
        ok: false,
        reason: 'invalid-sync-branch',
        message: `上游同步分支配置无效：${mergeRef}`,
      };
    }

    if (remote.startsWith('-') || /[\s\0]/.test(remote)) {
      return {
        ok: false,
        reason: 'upstream-remote-missing',
        message: '上游配置的远端名称无效。请检查 git remote -v；插件不会自动修改远端。',
      };
    }
    const remotes = await this.client.remotes();
    if (!remotes.includes(remote)) {
      return {
        ok: false,
        reason: 'upstream-remote-missing',
        message: `上游配置的远端“${remote}”不存在。请检查 git remote -v；插件不会自动修改远端。`,
      };
    }

    const mirror = await this.client.configGetBoolean(`remote.${remote}.mirror`);
    if (mirror === true) {
      return {
        ok: false,
        reason: 'mirror-remote',
        message:
          `远端“${remote}”启用了镜像推送配置（remote.${remote}.mirror）。` +
          '镜像推送可能覆盖额外分支或标签；请在插件外关闭该配置后重试，插件不会修改远端配置。',
      };
    }

    const fetchUrls = await this.client.remoteUrls(remote, false);
    const pushUrls = await this.client.remoteUrls(remote, true);
    if (fetchUrls.length === 0 || pushUrls.length === 0) {
      return {
        ok: false,
        reason: 'upstream-remote-missing',
        message: `远端“${remote}”没有有效的获取或推送 URL。请检查 git remote get-url --all -- ${remote} 与 --push；插件不会自动修改远端。`,
      };
    }
    if (fetchUrls.length > 1 || pushUrls.length > 1) {
      return {
        ok: false,
        reason: 'ambiguous-remote',
        message:
          `远端“${remote}”配置了多个有效 URL（获取 ${fetchUrls.length} 个，推送 ${pushUrls.length} 个）。` +
          '请在插件外只保留一个获取 URL 和一个相同的推送 URL 后重试；插件不会自动修改远端。',
      };
    }
    if (fetchUrls[0] !== pushUrls[0]) {
      return {
        ok: false,
        reason: 'ambiguous-remote',
        message:
          `远端“${remote}”的获取 URL 与推送 URL 不一致。` +
          '请在插件外核对 git remote get-url --all 与 --push，确保两者相同后重试；插件不会自动修改远端。',
      };
    }

    const trackedObsidianEntries = await this.client.lsFilesStage([OBSIDIAN_ROOT_PATHSPEC]);
    const trackedObsidian = [
      ...new Set(
        disallowedObsidianEntries(
          trackedObsidianEntries,
          this.obsidianPolicy.syncObsidianSettings,
        ).map((entry) => entry.path),
      ),
    ];
    if (trackedObsidian.length > 0) {
      const policyNote = this.obsidianPolicy.syncObsidianSettings
        ? ` 仅允许根 .obsidian/ 下精确的常规文件：${SYNCABLE_OBSIDIAN_FILES.map((name) => `.obsidian/${name}`).join('、')}；其余配置、符号链接或 gitlink 均禁止同步。`
        : '';
      return {
        ok: false,
        reason: 'local-obsidian-tracked',
        paths: trackedObsidian,
        message:
          `.obsidian/ 已被本地仓库跟踪了不允许同步的路径（${joinPaths(trackedObsidian)}）。${policyNote}` +
          '请先在插件外处理这些跟踪条目（例如 git rm -r --cached <path> 并提交）；插件不会自动改写历史，也不会提交或推送不允许的配置。',
      };
    }

    const worktreePolicyPause = await this.obsidianWorktreePause();
    if (worktreePolicyPause) {
      return worktreePolicyPause;
    }

    const worktree = await this.client.status();
    if (worktree.unmerged.length > 0) {
      return {
        ok: false,
        reason: 'conflict',
        paths: worktree.unmerged,
        worktree,
        message:
          `存在未解决的冲突：${joinPaths(worktree.unmerged)}。` +
          '请手动解决冲突并提交后重试；插件不会自动中止合并或挑选冲突一侧。',
      };
    }
    if (worktree.staged.length > 0) {
      return {
        ok: false,
        reason: 'staged-changes',
        paths: worktree.staged,
        worktree,
        message:
          `暂存区已有未提交的更改（${worktree.staged.length} 个文件：${joinPaths(worktree.staged)}）。` +
          '请先提交或取消暂存后再同步；插件不会修改或重置用户暂存区。',
      };
    }

    const head = await this.client.headCommit();
    return {
      ok: true,
      repoRoot,
      branch,
      remote,
      syncBranch,
      head,
      worktree,
    };
  }

  /**
   * Re-check local state with read-only Git commands after a network wait, immediately
   * before staging or merging. Never resets, cleans or otherwise modifies the user index.
   */
  async recheckPinnedState(
    expectedBranch: string,
    expectedHead: string | null,
  ): Promise<PreflightFail | null> {
    const operationPause = await this.operationPause();
    if (operationPause) {
      return operationPause;
    }

    const branch = await this.client.symbolicHeadBranch();
    if (!branch) {
      return {
        ok: false,
        reason: 'detached-head',
        message:
          '同步期间 HEAD 变为分离状态（detached HEAD），已暂停且未改动你的暂存区。请先切换到原分支后再同步。',
      };
    }
    if (branch !== expectedBranch) {
      return {
        ok: false,
        reason: 'repository-changed',
        message:
          `同步期间当前分支已变化（原为 ${expectedBranch}，现为 ${branch}），已暂停且未改动你的暂存区。请重新同步。`,
      };
    }

    const head = await this.client.headCommit();
    if (head !== expectedHead) {
      return {
        ok: false,
        reason: 'repository-changed',
        message:
          `同步期间 HEAD 已变化（原为 ${expectedHead ?? '尚无提交'}，现为 ${head ?? '尚无提交'}），` +
          '已暂停且未改动你的暂存区。请重新同步。',
      };
    }

    const worktreePolicyPause = await this.obsidianWorktreePause();
    if (worktreePolicyPause) {
      return worktreePolicyPause;
    }

    const worktree = await this.client.status();
    if (worktree.unmerged.length > 0) {
      return {
        ok: false,
        reason: 'conflict',
        paths: worktree.unmerged,
        worktree,
        message:
          `同步期间出现未解决的冲突：${joinPaths(worktree.unmerged)}。` +
          '已暂停且未改动你的暂存区；请处理冲突后重新同步。',
      };
    }
    if (worktree.staged.length > 0) {
      return {
        ok: false,
        reason: 'staged-changes',
        paths: worktree.staged,
        worktree,
        message:
          `同步期间暂存区出现未提交的更改（${worktree.staged.length} 个文件：${joinPaths(worktree.staged)}）。` +
          '已暂停且未改动你的暂存区；请先提交或取消暂存后再同步。',
      };
    }
    return null;
  }

  private async obsidianWorktreePause(): Promise<PreflightFail | null> {
    if (!this.obsidianPolicy.syncObsidianSettings) {
      return null;
    }
    const entries = await this.client.lsFilesStage([OBSIDIAN_ROOT_PATHSPEC]);
    const trackedAllowed = entries.filter(
      (entry) =>
        entry.stage === 0 &&
        isAllowedSyncableIndexEntry(entry.path, entry.mode) &&
        isSyncableObsidianPath(entry.path),
    );
    if (trackedAllowed.length === 0) {
      return null;
    }

    const violations: string[] = [];
    let parentState: 'directory' | 'missing' | 'invalid' = 'directory';
    try {
      const parent = await lstat(path.join(this.vaultPath, OBSIDIAN_CONFIG_DIR));
      parentState = parent.isDirectory() ? 'directory' : 'invalid';
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        parentState = 'missing';
      } else {
        throw error;
      }
    }

    if (parentState === 'invalid') {
      violations.push(...new Set(trackedAllowed.map((entry) => entry.path)));
    } else if (parentState === 'directory') {
      for (const entry of trackedAllowed) {
        const target = path.join(this.vaultPath, ...entry.path.split('/'));
        try {
          const info = await lstat(target);
          if (
            info.isSymbolicLink() ||
            info.isDirectory() ||
            !info.isFile() ||
            (info.mode & 0o111) !== 0
          ) {
            violations.push(entry.path);
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') {
            throw error;
          }
          // Missing file is a normal deletion of a tracked whitelist entry.
        }
      }
    }

    if (violations.length === 0) {
      return null;
    }
    const unique = [...new Set(violations)];
    return {
      ok: false,
      reason: 'local-obsidian-tracked',
      paths: unique,
      message:
        `已跟踪的便携设置路径被替换为符号链接、目录、可执行文件或位于非真实目录中（${joinPaths(unique)}）。` +
        '已在暂存任何文件前暂停；请恢复为常规非可执行 JSON 文件或删除该跟踪文件后重试。',
    };
  }

  private async operationPause(): Promise<PreflightFail | null> {
    for (const marker of OPERATION_MARKERS) {
      const markerPath = await this.client.gitPath(marker.gitPath);
      if (await exists(markerPath)) {
        let worktree: PorcelainStatus | undefined;
        try {
          worktree = await this.client.status();
        } catch {
          worktree = undefined;
        }
        const conflicts = worktree?.unmerged ?? [];
        const conflictNote = conflicts.length > 0 ? `冲突文件：${joinPaths(conflicts)}。` : '';
        let localCommit: string | null | undefined;
        let remoteCommit: string | null | undefined;
        if (marker.operation === 'merge') {
          const [head, mergeHead] = await Promise.all([
            this.client.headCommit().catch(() => null),
            this.client.commitOf('MERGE_HEAD').catch(() => null),
          ]);
          localCommit = head;
          remoteCommit = mergeHead;
        }
        const commitNote =
          marker.operation === 'merge' && (localCommit || remoteCommit)
            ? `本地提交 ${localCommit ?? '未知'}，远端提交 ${remoteCommit ?? '未知'}。`
            : '';
        return {
          ok: false,
          reason: 'git-operation',
          operation: marker.operation,
          paths: conflicts.length > 0 ? conflicts : undefined,
          worktree,
          ...(marker.operation === 'merge' ? { localCommit, remoteCommit } : {}),
          message:
            `检测到进行中的 Git 操作（${OPERATION_LABELS[marker.operation]}）。` +
            `${conflictNote}${commitNote}请先在插件外完成或处理该操作后重试；插件不会自动中止、重置或覆盖现场。`,
        };
      }
    }
    return null;
  }
}
