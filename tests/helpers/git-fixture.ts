import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { NodeGitRunner } from '../../src/git/runner';
import { GitSyncService } from '../../src/git/sync';

export interface VaultFixtureServiceOptions {
  syncObsidianSettings?: boolean;
  configDir?: string;
}

export interface VaultFixture {
  root: string;
  remote: string;
  a: string;
  b: string;
  env: NodeJS.ProcessEnv;
  runner: NodeGitRunner;
  git(cwd: string, args: string[]): Promise<string>;
  serviceA(options?: VaultFixtureServiceOptions): GitSyncService;
  serviceB(options?: VaultFixtureServiceOptions): GitSyncService;
  cleanup(): Promise<void>;
}

/**
 * Creates a temporary bare remote plus two independent clones (A and B).
 * Git configuration is isolated from the developer's machine; no network is used.
 */
export async function createVaultFixture(): Promise<VaultFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'obsidian-git-sync-test-'));
  const configDir = path.join(root, 'config');
  await mkdir(configDir, { recursive: true });
  const globalConfig = path.join(configDir, 'global.gitconfig');
  const systemConfig = path.join(configDir, 'system.gitconfig');
  await writeFile(globalConfig, '');
  await writeFile(systemConfig, '');

  const env: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: systemConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture User',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture User',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
    GIT_MERGE_AUTOEDIT: 'no',
  };

  const runner = new NodeGitRunner('git', env);
  const git = async (cwd: string, args: string[]): Promise<string> => {
    const result = await runner.run(args, { cwd });
    if (result.launchError) {
      throw new Error(`git launch failed: ${result.launchError}`);
    }
    if (result.timedOut) {
      throw new Error(`git timed out: ${args.join(' ')}`);
    }
    if (result.exitCode !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed (${result.exitCode}): ${result.stderr || result.stdout}`,
      );
    }
    return result.stdout;
  };

  const remote = path.join(root, 'remote.git');
  const a = path.join(root, 'vault-a');
  const b = path.join(root, 'vault-b');

  await git(root, ['init', '--bare', remote]);
  await git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  await git(root, ['clone', remote, a]);

  await mkdir(path.join(a, 'notes'), { recursive: true });
  await mkdir(path.join(a, '.obsidian'), { recursive: true });
  await writeFile(path.join(a, '.gitignore'), '/.obsidian/\n');
  await writeFile(path.join(a, '.obsidian', 'app.json'), '{"theme":"system"}\n');
  await writeFile(path.join(a, 'notes', 'baseline.md'), '# Baseline\n\nline one\nshared line\nline three\n');
  await git(a, ['add', '-A']);
  await git(a, ['commit', '-m', 'initial baseline']);
  await git(a, ['push', '-u', 'origin', 'main']);
  await git(root, ['clone', remote, b]);

  return {
    root,
    remote,
    a,
    b,
    env,
    runner,
    git,
    serviceA: (options = {}) => new GitSyncService({ runner, vaultPath: a, ...options }),
    serviceB: (options = {}) => new GitSyncService({ runner, vaultPath: b, ...options }),
    cleanup: async () => {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}
