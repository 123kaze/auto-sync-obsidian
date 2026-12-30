import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { GitError, redactSecrets, summarizeOutput } from './errors';
import { OBSIDIAN_CONFIG_DIR, isSyncableObsidianPath } from './obsidian-policy';
import { parsePorcelainV2Z, splitNul, isObsidianPath, type PorcelainStatus } from './porcelain';
import type { GitRunner } from './runner';

export interface GitClientOptions {
  syncObsidianSettings?: boolean;
}

export interface GitIndexEntry {
  mode: string;
  oid: string;
  stage: number;
  path: string;
}

export interface GitTreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

function parseLsFilesStageZ(output: string): GitIndexEntry[] {
  const entries: GitIndexEntry[] = [];
  for (const record of splitNul(output)) {
    const tab = record.indexOf('\t');
    if (tab < 0) {
      continue;
    }
    const [mode, oid, stage] = record.slice(0, tab).split(' ');
    const entryPath = record.slice(tab + 1);
    if (!mode || !oid || !stage || !entryPath) {
      continue;
    }
    entries.push({ mode, oid, stage: Number(stage), path: entryPath });
  }
  return entries;
}

function parseLsTreeZ(output: string): GitTreeEntry[] {
  const entries: GitTreeEntry[] = [];
  for (const record of splitNul(output)) {
    const tab = record.indexOf('\t');
    if (tab < 0) {
      continue;
    }
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const entryPath = record.slice(tab + 1);
    if (!mode || !type || !oid || !entryPath) {
      continue;
    }
    entries.push({ mode, type, oid, path: entryPath });
  }
  return entries;
}

export interface GitClientTimeouts {
  localMs: number;
  networkMs: number;
}

export interface GitRawOptions {
  network?: boolean;
  timeoutMs?: number;
  allowedExitCodes?: number[];
  input?: string;
}

const DEFAULT_TIMEOUTS: GitClientTimeouts = {
  localMs: 30_000,
  networkMs: 180_000,
};

function assertSafeRemoteName(remote: string): void {
  if (!remote || remote.startsWith('-') || /[\s\0]/.test(remote)) {
    throw new GitError('远端名称无效；请在终端检查 git remote -v。', {
      kind: 'exit',
      command: 'remote',
    });
  }
}

/**
 * Plumbing-level Git access using only explicit argument vectors.
 * No shell is involved and no command here force-pushes, stashes, resets or aborts operations.
 */
export class GitClient {
  private readonly timeouts: GitClientTimeouts;
  private readonly syncObsidianSettings: boolean;

  constructor(
    private readonly runner: GitRunner,
    readonly cwd: string,
    timeouts: Partial<GitClientTimeouts> = {},
    options: GitClientOptions = {},
  ) {
    this.timeouts = {
      localMs: timeouts.localMs ?? DEFAULT_TIMEOUTS.localMs,
      networkMs: timeouts.networkMs ?? DEFAULT_TIMEOUTS.networkMs,
    };
    this.syncObsidianSettings = options.syncObsidianSettings === true;
  }

  async raw(args: string[], options: GitRawOptions = {}): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const timeoutMs =
      options.timeoutMs ?? (options.network ? this.timeouts.networkMs : this.timeouts.localMs);
    const result = await this.runner.run(args, {
      cwd: this.cwd,
      timeoutMs,
      input: options.input,
    });
    const command = args[0] ?? 'git';

    if (result.launchError) {
      throw new GitError(
        '无法启动 Git 可执行文件。请确认已安装 Git，或在插件设置中填写 Git 可执行文件的绝对路径。',
        { kind: 'launch', command, stderr: result.stderr },
      );
    }
    if (result.timedOut) {
      throw new GitError(
        `Git ${command} 命令超时（${Math.round(timeoutMs / 1000)} 秒），已停止等待。`,
        {
          kind: 'timeout',
          command,
          exitCode: result.exitCode,
          stderr: redactSecrets(result.stderr),
        },
      );
    }

    const allowed = options.allowedExitCodes ?? [0];
    if (!allowed.includes(result.exitCode)) {
      const detail = summarizeOutput(result.stderr || result.stdout);
      throw new GitError(
        `Git ${command} 失败（退出码 ${result.exitCode}）${detail ? `：${detail}` : ''}`,
        {
          kind: 'exit',
          command,
          exitCode: result.exitCode,
          stderr: result.stderr,
          stdout: result.stdout,
        },
      );
    }

    return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
  }

  async isBareRepository(): Promise<boolean | null> {
    const result = await this.raw(['rev-parse', '--is-bare-repository'], {
      allowedExitCodes: [0, 128],
    });
    if (result.exitCode !== 0) {
      return null;
    }
    return result.stdout.trim() === 'true';
  }

  async isInsideWorkTree(): Promise<boolean> {
    const result = await this.raw(['rev-parse', '--is-inside-work-tree'], {
      allowedExitCodes: [0, 128],
    });
    return result.exitCode === 0 && result.stdout.trim() === 'true';
  }

  async showTopLevel(): Promise<string> {
    const result = await this.raw(['rev-parse', '--show-toplevel']);
    return result.stdout.trim();
  }

  async gitPath(name: string): Promise<string> {
    const result = await this.raw(['rev-parse', '--git-path', name]);
    return path.resolve(this.cwd, result.stdout.trim());
  }

  async symbolicHeadBranch(): Promise<string | null> {
    const result = await this.raw(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
      allowedExitCodes: [0, 1],
    });
    if (result.exitCode !== 0) {
      return null;
    }
    const branch = result.stdout.trim();
    return branch.length > 0 ? branch : null;
  }

  async headCommit(): Promise<string | null> {
    return this.commitOf('HEAD');
  }

  async commitOf(ref: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_./-]+$/.test(ref)) {
      return null;
    }
    const result = await this.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      allowedExitCodes: [0, 1],
    });
    const hash = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/i.test(hash)) {
      return null;
    }
    return hash.toLowerCase();
  }

  async configGet(key: string): Promise<string | null> {
    const result = await this.raw(['config', '--get', key], { allowedExitCodes: [0, 1] });
    if (result.exitCode !== 0) {
      return null;
    }
    return result.stdout.replace(/\r?\n$/, '');
  }

  async configGetBoolean(key: string): Promise<boolean | null> {
    const result = await this.raw(['config', '--bool', '--get', key], {
      allowedExitCodes: [0, 1],
    });
    if (result.exitCode !== 0) {
      return null;
    }
    return result.stdout.trim().toLowerCase() === 'true';
  }

  async remotes(): Promise<string[]> {
    const result = await this.raw(['remote']);
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  /** Effective fetch or push URLs for a remote, after Git URL rewriting. */
  async remoteUrls(remote: string, push = false): Promise<string[]> {
    assertSafeRemoteName(remote);
    const args = ['remote', 'get-url'];
    if (push) {
      args.push('--push');
    }
    args.push('--all', remote);
    const result = await this.raw(args, { allowedExitCodes: [0, 2] });
    if (result.exitCode !== 0) {
      return [];
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  async checkRefFormat(ref: string): Promise<boolean> {
    const result = await this.raw(['check-ref-format', ref], { allowedExitCodes: [0, 1] });
    return result.exitCode === 0;
  }

  async status(): Promise<PorcelainStatus> {
    const result = await this.raw([
      'status',
      '--porcelain=v2',
      '--branch',
      '-z',
      '--untracked-files=all',
    ]);
    return parsePorcelainV2Z(result.stdout);
  }

  async lsFiles(paths: string[]): Promise<string[]> {
    const result = await this.raw(['ls-files', '-z', '--', ...paths]);
    return splitNul(result.stdout);
  }

  async lsFilesStage(paths: string[]): Promise<GitIndexEntry[]> {
    const result = await this.raw(['ls-files', '--stage', '-z', '--', ...paths]);
    return parseLsFilesStageZ(result.stdout);
  }

  /** Lists only top-level tracked entries of a pinned commit; no -r and no pathspec magic. */
  async lsTreeTopLevel(commit: string): Promise<string[]> {
    const result = await this.raw(['ls-tree', '-z', '--name-only', commit]);
    return splitNul(result.stdout);
  }

  /** Lists tracked entries under one exact top-level path (a literal name read from the tree). */
  async lsTreeContents(commit: string, topLevelPath: string): Promise<string[]> {
    const result = await this.raw([
      'ls-tree',
      '-r',
      '-z',
      '--name-only',
      commit,
      '--',
      topLevelPath,
    ]);
    return splitNul(result.stdout);
  }

  async lsTreeTopLevelEntries(commit: string): Promise<GitTreeEntry[]> {
    const result = await this.raw(['ls-tree', '-z', commit]);
    return parseLsTreeZ(result.stdout);
  }

  async lsTreeEntries(commit: string, topLevelPath: string): Promise<GitTreeEntry[]> {
    const result = await this.raw([
      'ls-tree',
      '-r',
      '-t',
      '-z',
      commit,
      '--',
      topLevelPath,
    ]);
    return parseLsTreeZ(result.stdout);
  }

  /**
   * Stages non-ignored worktree additions, modifications, renames and deletions.
   *
   * The path list comes from `git status`, so ignored files are never passed to
   * `git add`. Paths are sent as literal pathspecs via a NUL-delimited pathspec file on
   * stdin, which avoids argument-length limits as well as pathspec magic in user file
   * names. Root `.obsidian` paths are always excluded unless portable settings sync is
   * enabled and the exact path is a whitelisted regular non-executable JSON file under a
   * real `.obsidian` directory.
   */
  private async isRegularOrDeleted(filePath: string): Promise<boolean> {
    try {
      const parent = await lstat(path.resolve(this.cwd, OBSIDIAN_CONFIG_DIR));
      if (!parent.isDirectory()) {
        // Reject intermediate symlink directories; never traverse into a lookalike parent.
        return false;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw error;
      }
      return true;
    }
    try {
      const info = await lstat(path.resolve(this.cwd, filePath));
      // Executable whitelist files are outside policy and must not be staged as 100755.
      return info.isFile() && (info.mode & 0o111) === 0;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return true;
      }
      throw error;
    }
  }

  private async eligibleWorktreeChangePaths(): Promise<string[]> {
    const before = await this.status();
    const candidates = [
      ...new Set([...before.unstaged, ...before.renamedFrom, ...before.untracked]),
    ];
    const paths: string[] = [];
    for (const filePath of candidates) {
      if (!isObsidianPath(filePath)) {
        paths.push(filePath);
        continue;
      }
      if (!this.syncObsidianSettings || !isSyncableObsidianPath(filePath)) {
        continue;
      }
      if (await this.isRegularOrDeleted(filePath)) {
        paths.push(filePath);
      }
    }
    return paths;
  }

  /** Read-only probe using the exact same eligible path predicate as staging. */
  async hasEligibleWorktreeChanges(): Promise<boolean> {
    return (await this.eligibleWorktreeChangePaths()).length > 0;
  }

  async addAllExceptObsidian(): Promise<void> {
    const paths = await this.eligibleWorktreeChangePaths();
    if (paths.length === 0) {
      return;
    }
    const input = `${paths.map((filePath) => `:(literal)${filePath}`).join('\0')}\0`;
    try {
      await this.raw(
        ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { input },
      );
    } catch (error) {
      if (error instanceof GitError && error.kind === 'exit') {
        throw new GitError(
          `暂存工作树改动失败（${paths.length} 个路径），未创建提交；请检查 git status：${error.message}`,
          {
            kind: 'exit',
            command: 'add',
            exitCode: error.exitCode,
            stderr: error.stderr,
            stdout: error.stdout,
          },
        );
      }
      throw error;
    }
  }

  async commit(message: string): Promise<string> {
    await this.raw(['commit', '-m', message]);
    const head = await this.headCommit();
    if (!head) {
      throw new GitError('提交后无法读取 HEAD。', { kind: 'exit', command: 'commit' });
    }
    return head;
  }

  async unmergedPaths(): Promise<string[]> {
    const result = await this.raw(['diff', '--name-only', '--diff-filter=U', '-z']);
    return splitNul(result.stdout);
  }

  /**
   * Explicit merge of a fixed commit. Never uses squash, autostash or abort, and never
   * overwrites ignored local files.
   */
  async merge(commit: string): Promise<void> {
    await this.raw([
      'merge',
      '--no-edit',
      '--no-autostash',
      '--no-overwrite-ignore',
      commit,
    ]);
  }

  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.raw(['merge-base', '--is-ancestor', ancestor, descendant], {
      allowedExitCodes: [0, 1],
    });
    return result.exitCode === 0;
  }

  /** Lists commits reachable from localCommit that would be sent to the remote branch. */
  async revListOutgoing(localCommit: string, remoteCommit: string | null): Promise<string[]> {
    const args = ['rev-list', localCommit];
    if (remoteCommit) {
      args.push('--not', remoteCommit);
    }
    const result = await this.raw(args);
    const commits = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const commit of commits) {
      if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
        throw new GitError('无法解析待推送提交列表。', {
          kind: 'exit',
          command: 'rev-list',
          exitCode: 0,
          stdout: result.stdout,
        });
      }
    }
    return commits;
  }

  /**
   * Returns the remote branch tip without touching the worktree, or null when the
   * branch does not exist yet. Transport failures throw GitError.
   */
  async lookupRemoteBranch(remote: string, branch: string): Promise<string | null> {
    assertSafeRemoteName(remote);
    const ref = `refs/heads/${branch}`;
    const result = await this.raw(
      ['ls-remote', '--exit-code', '--heads', '--', remote, ref],
      { network: true, allowedExitCodes: [0, 2] },
    );
    if (result.exitCode === 2) {
      return null;
    }
    for (const line of result.stdout.split(/\r?\n/)) {
      const [hash, name] = line.split('\t');
      if (name === ref && hash && /^[0-9a-f]{40,64}$/i.test(hash)) {
        return hash.toLowerCase();
      }
    }
    return null;
  }

  /**
   * Fetches only the configured branch into FETCH_HEAD (no tags, no remote-tracking
   * refs, no worktree changes) and returns the fetched commit ID.
   */
  async fetchRemoteBranch(remote: string, branch: string): Promise<string> {
    assertSafeRemoteName(remote);
    const ref = `refs/heads/${branch}`;
    await this.raw(['fetch', '--no-tags', '--no-recurse-submodules', '--', remote, ref], {
      network: true,
    });
    const result = await this.raw(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], {
      allowedExitCodes: [0, 1],
    });
    const hash = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[0-9a-f]{40,64}$/i.test(hash)) {
      throw new GitError('获取远端分支后无法确定远端提交 ID。', {
        kind: 'exit',
        command: 'fetch',
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
    }
    return hash.toLowerCase();
  }

  /** Ordinary, non-force push of one pinned commit to the explicit remote branch. */
  async pushHead(remote: string, branch: string, commit: string): Promise<void> {
    assertSafeRemoteName(remote);
    if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
      throw new GitError('本地提交 ID 无效，已停止推送。', {
        kind: 'exit',
        command: 'push',
      });
    }
    await this.raw(
      [
        'push',
        '--no-follow-tags',
        '--recurse-submodules=no',
        '--',
        remote,
        `${commit}:refs/heads/${branch}`,
      ],
      { network: true },
    );
  }
}
