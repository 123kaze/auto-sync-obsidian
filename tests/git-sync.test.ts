import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SuccessOutcome, SyncOutcome } from '../src/core/outcome';
import { SYNCABLE_OBSIDIAN_FILES } from '../src/git/obsidian-policy';
import type { GitRunner } from '../src/git/runner';
import { GitSyncService } from '../src/git/sync';
import { createVaultFixture, type VaultFixture } from './helpers/git-fixture';

const fixtures: VaultFixture[] = [];

async function makeFixture(): Promise<VaultFixture> {
  const fixture = await createVaultFixture();
  fixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop();
    if (fixture) {
      await fixture.cleanup();
    }
  }
});

function expectSuccess(outcome: SyncOutcome): SuccessOutcome {
  expect(outcome.kind, outcome.message).toBe('success');
  if (outcome.kind !== 'success') {
    throw new Error(`expected success, got ${JSON.stringify(outcome)}`);
  }
  return outcome;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function snapshotVault(fixture: VaultFixture, vault: string) {
  return {
    head: (await fixture.git(vault, ['rev-parse', 'HEAD'])).trim(),
    status: await fixture.git(vault, ['status', '--porcelain=v2', '-z', '--untracked-files=all']),
    unmerged: await fixture.git(vault, ['ls-files', '-u', '-z']),
    baseline: await readFile(path.join(vault, 'notes', 'baseline.md'), 'utf8'),
  };
}

async function divergeWithManualConflict(fixture: VaultFixture) {
  const baselineA = path.join(fixture.a, 'notes', 'baseline.md');
  await writeFile(baselineA, 'line one\nshared\nline three\n');
  expectSuccess(await fixture.serviceA().sync());
  expectSuccess(await fixture.serviceB().sync());

  await writeFile(baselineA, 'line one\nA manual conflict\nline three\n');
  const pushed = expectSuccess(await fixture.serviceA().sync());

  const baselineB = path.join(fixture.b, 'notes', 'baseline.md');
  await writeFile(baselineB, 'line one\nB manual conflict\nline three\n');
  await fixture.git(fixture.b, ['add', '-A']);
  await fixture.git(fixture.b, ['commit', '-m', 'B local commit']);
  return { remoteCommit: pushed.head as string };
}

describe('Git sync integration over a bare remote with clones A and B', () => {
  it('syncs new Markdown notes and binary attachments, and excludes .obsidian', async () => {
    const fixture = await makeFixture();
    const binary = Buffer.from([
      0x00, 0x01, 0x02, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x7f,
      0x80,
    ]);
    const noteText = '# 新笔记\n\n二进制与 Unicode 内容：你好，世界。\n';

    await mkdir(path.join(fixture.a, 'assets'), { recursive: true });
    await writeFile(path.join(fixture.a, 'assets', 'image.png'), binary);
    await writeFile(path.join(fixture.a, 'notes', 'new note.md'), noteText);
    await writeFile(path.join(fixture.a, '.obsidian', 'state.json'), '{"excluded":true}\n');

    const pushed = expectSuccess(await fixture.serviceA().sync());
    expect(pushed.createdCommit, pushed.message).toBe(true);
    expect(pushed.pushed, pushed.message).toBe(true);
    expect(pushed.head, pushed.message).toBeTruthy();

    const pulled = expectSuccess(await fixture.serviceB().sync());
    expect(pulled.pushed, pulled.message).toBe(true);

    const receivedBinary = await readFile(path.join(fixture.b, 'assets', 'image.png'));
    expect(receivedBinary.equals(binary)).toBe(true);
    expect(await readFile(path.join(fixture.b, 'notes', 'new note.md'), 'utf8')).toBe(noteText);
    expect(await exists(path.join(fixture.a, '.obsidian', 'state.json'))).toBe(true);

    const aTree = await fixture.git(fixture.a, ['ls-tree', '-r', '--name-only', 'HEAD']);
    const bTree = await fixture.git(fixture.b, ['ls-tree', '-r', '--name-only', 'HEAD']);
    const remoteTree = await fixture.git(fixture.remote, ['ls-tree', '-r', '--name-only', 'main']);
    for (const tree of [aTree, bTree, remoteTree]) {
      expect(tree.split('\n')).not.toContain('.obsidian/app.json');
      expect(tree.split('\n')).not.toContain('.obsidian/state.json');
      expect(tree).not.toContain('.obsidian/');
    }
    expect(remoteTree).toContain('assets/image.png');
  });

  it('propagates renames and deletions to the other computer', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, 'notes', 'rename-me.md'), 'rename body\n');
    await writeFile(path.join(fixture.a, 'notes', 'delete-me.md'), 'delete body\n');
    expectSuccess(await fixture.serviceA().sync());
    expectSuccess(await fixture.serviceB().sync());

    await rename(
      path.join(fixture.a, 'notes', 'rename-me.md'),
      path.join(fixture.a, 'notes', 'renamed.md'),
    );
    await unlink(path.join(fixture.a, 'notes', 'delete-me.md'));
    const renamed = expectSuccess(await fixture.serviceA().sync());
    expectSuccess(await fixture.serviceB().sync());

    expect(await readFile(path.join(fixture.b, 'notes', 'renamed.md'), 'utf8')).toBe('rename body\n');
    expect(await exists(path.join(fixture.b, 'notes', 'rename-me.md'))).toBe(false);
    expect(await exists(path.join(fixture.b, 'notes', 'delete-me.md'))).toBe(false);

    const shown = await fixture.git(fixture.b, [
      'show',
      '--name-status',
      '--format=',
      '-M',
      renamed.head as string,
    ]);
    expect(shown).toMatch(/^R100\s+notes\/rename-me\.md\s+notes\/renamed\.md$/m);
    expect(shown).toMatch(/^D\s+notes\/delete-me\.md$/m);
  });

  it('merges changes made to different notes on A and B', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, 'notes', 'from-a.md'), 'change from A\n');
    await writeFile(path.join(fixture.b, 'notes', 'from-b.md'), 'change from B\n');

    expectSuccess(await fixture.serviceA().sync());
    const mergedOnB = expectSuccess(await fixture.serviceB().sync());
    expect(mergedOnB.createdCommit, mergedOnB.message).toBe(true);
    expect(mergedOnB.merged, mergedOnB.message).toBe(true);
    expect(mergedOnB.pushed, mergedOnB.message).toBe(true);

    const fastForwardedOnA = expectSuccess(await fixture.serviceA().sync());
    expect(fastForwardedOnA.merged, fastForwardedOnA.message).toBe(false);
    expect(fastForwardedOnA.head, fastForwardedOnA.message).toBe(mergedOnB.head);
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(mergedOnB.head);
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(mergedOnB.head);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      mergedOnB.head,
    );

    for (const vault of [fixture.a, fixture.b]) {
      expect(await readFile(path.join(vault, 'notes', 'from-a.md'), 'utf8')).toBe('change from A\n');
      expect(await readFile(path.join(vault, 'notes', 'from-b.md'), 'utf8')).toBe('change from B\n');
    }

    const parents = await fixture.git(fixture.b, [
      'rev-list',
      '--parents',
      '-n',
      '1',
      mergedOnB.head as string,
    ]);
    expect(parents.trim().split(/\s+/).length).toBe(3);
  });

  it('preserves a same-line conflict, both commits and the worktree across retries', async () => {
    const fixture = await makeFixture();
    const baselineA = path.join(fixture.a, 'notes', 'baseline.md');
    const baselineB = path.join(fixture.b, 'notes', 'baseline.md');
    await writeFile(baselineA, 'line one\nshared\nline three\n');
    expectSuccess(await fixture.serviceA().sync());
    expectSuccess(await fixture.serviceB().sync());

    await writeFile(baselineA, 'line one\nA version\nline three\n');
    expectSuccess(await fixture.serviceA().sync());

    await writeFile(baselineB, 'line one\nB version\nline three\n');

    const recorded: string[][] = [];
    const recordingRunner: GitRunner = {
      run: (args, options) => {
        recorded.push([...args]);
        return fixture.runner.run(args, options);
      },
    };
    const serviceB = new GitSyncService({ runner: recordingRunner, vaultPath: fixture.b });

    const conflict = await serviceB.sync();
    expect(conflict.kind, conflict.message).toBe('paused');
    if (conflict.kind !== 'paused') {
      throw new Error('expected paused conflict');
    }
    expect(conflict.reason, conflict.message).toBe('conflict');
    expect(conflict.paths, conflict.message).toContain('notes/baseline.md');
    expect(conflict.localCommit, conflict.message).toBeTruthy();
    expect(conflict.remoteCommit, conflict.message).toBeTruthy();
    expect(conflict.localCommit, conflict.message).not.toBe(conflict.remoteCommit);

    const localVersion = await fixture.git(fixture.b, [
      'show',
      `${conflict.localCommit}:notes/baseline.md`,
    ]);
    const remoteVersion = await fixture.git(fixture.b, [
      'show',
      `${conflict.remoteCommit}:notes/baseline.md`,
    ]);
    expect(localVersion).toContain('B version');
    expect(remoteVersion).toContain('A version');

    const conflictedFile = await readFile(baselineB, 'utf8');
    expect(conflictedFile).toContain('<<<<<<<');
    expect(conflictedFile).toContain('B version');
    expect(conflictedFile).toContain('A version');
    expect(await exists(path.join(fixture.b, '.git', 'MERGE_HEAD'))).toBe(true);

    const remoteTipBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    expect(remoteTipBefore).toBe(conflict.remoteCommit);
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(conflict.localCommit);

    const before = await snapshotVault(fixture, fixture.b);
    const retry = await serviceB.sync();
    expect(retry.kind, retry.message).toBe('paused');
    if (retry.kind !== 'paused') {
      throw new Error('expected paused retry');
    }
    expect(retry.reason, retry.message).toBe('git-operation');
    expect(retry.operation, retry.message).toBe('merge');
    expect(retry.paths, retry.message).toContain('notes/baseline.md');
    expect(retry.localCommit, retry.message).toBe(conflict.localCommit);
    expect(retry.remoteCommit, retry.message).toBe(conflict.remoteCommit);
    const retryStatus = await serviceB.getStatus();
    expect(retryStatus.ok).toBe(false);
    if (!retryStatus.ok) {
      expect(retryStatus.reason).toBe('git-operation');
      expect(retryStatus.operation).toBe('merge');
      expect(retryStatus.localCommit).toBe(conflict.localCommit);
      expect(retryStatus.remoteCommit).toBe(conflict.remoteCommit);
      expect(retryStatus.paths).toContain('notes/baseline.md');
    }

    const after = await snapshotVault(fixture, fixture.b);
    expect(after).toEqual(before);
    expect(await exists(path.join(fixture.b, '.git', 'MERGE_HEAD'))).toBe(true);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteTipBefore,
    );

    for (const args of recorded) {
      expect(args).not.toContain('pull');
      expect(args).not.toContain('stash');
      expect(args).not.toContain('reset');
      expect(args).not.toContain('clean');
      expect(args).not.toContain('rebase');
      expect(args).not.toContain('--abort');
      expect(args).not.toContain('--quit');
      expect(args).not.toContain('--force');
      expect(args).not.toContain('-f');
      expect(args).not.toContain('--allow-unrelated-histories');
      expect(args.some((arg) => arg.startsWith('--force'))).toBe(false);
      expect(args.some((arg) => arg.startsWith('+'))).toBe(false);
    }
    expect(recorded.some((args) => args[0] === 'merge')).toBe(true);
  });

  it('keeps local work and the local commit when the remote is unreachable, then recovers', async () => {
    const fixture = await makeFixture();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();

    const missingRemote = path.join(fixture.root, 'missing-remote.git');
    await fixture.git(fixture.a, ['remote', 'set-url', 'origin', missingRemote]);
    await writeFile(path.join(fixture.a, 'notes', 'offline.md'), 'written while offline\n');

    const offline = await fixture.serviceA().sync();
    expect(offline.kind, offline.message).toBe('failed');
    if (offline.kind !== 'failed') {
      throw new Error('expected failed offline sync');
    }
    expect(offline.reason, offline.message).toBe('network');
    expect(offline.localCommit, offline.message).toBeTruthy();
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(offline.localCommit);
    expect(await readFile(path.join(fixture.a, 'notes', 'offline.md'), 'utf8')).toBe(
      'written while offline\n',
    );
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, 'notes', 'offline.md'))).toBe(true);

    await fixture.git(fixture.a, ['remote', 'set-url', 'origin', fixture.remote]);
    const recovered = expectSuccess(await fixture.serviceA().sync());
    expect(recovered.pushed, recovered.message).toBe(true);
    expect(recovered.localCommit, recovered.message).toBe(offline.localCommit);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      recovered.head,
    );

    expectSuccess(await fixture.serviceB().sync());
    expect(await readFile(path.join(fixture.b, 'notes', 'offline.md'), 'utf8')).toBe(
      'written while offline\n',
    );
  });

  it('pauses on user-staged changes without changing the index, HEAD or remote', async () => {
    const fixture = await makeFixture();
    const stagedFile = path.join(fixture.a, 'notes', 'staged.md');
    await writeFile(stagedFile, 'staged content\n');
    await fixture.git(fixture.a, ['add', 'notes/staged.md']);

    const indexBefore = await fixture.git(fixture.a, ['ls-files', '-s', '-z']);
    const cachedBefore = await fixture.git(fixture.a, ['diff', '--cached', '--name-only', '-z']);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused staged-changes');
    }
    expect(outcome.reason, outcome.message).toBe('staged-changes');
    expect(outcome.paths, outcome.message).toContain('notes/staged.md');

    expect(await fixture.git(fixture.a, ['ls-files', '-s', '-z'])).toBe(indexBefore);
    expect(await fixture.git(fixture.a, ['diff', '--cached', '--name-only', '-z'])).toBe(cachedBefore);
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect(await readFile(stagedFile, 'utf8')).toBe('staged content\n');
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
  });

  it('pauses on a manual rebase in progress and leaves the rebase state untouched', async () => {
    const fixture = await makeFixture();
    await divergeWithManualConflict(fixture);
    await fixture.git(fixture.b, ['fetch', 'origin', 'main']);
    const rebase = await fixture.runner.run(['rebase', 'FETCH_HEAD'], { cwd: fixture.b });
    expect(rebase.exitCode).not.toBe(0);
    expect(await exists(path.join(fixture.b, '.git', 'rebase-merge'))).toBe(true);

    const before = await snapshotVault(fixture, fixture.b);
    const outcome = await fixture.serviceB().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused git-operation');
    }
    expect(outcome.reason, outcome.message).toBe('git-operation');
    expect(outcome.operation, outcome.message).toBe('rebase');
    expect(outcome.paths, outcome.message).toContain('notes/baseline.md');
    expect(await snapshotVault(fixture, fixture.b)).toEqual(before);
    expect(await exists(path.join(fixture.b, '.git', 'rebase-merge'))).toBe(true);
  });

  it('pauses on a manual cherry-pick in progress and leaves the cherry-pick state untouched', async () => {
    const fixture = await makeFixture();
    await divergeWithManualConflict(fixture);
    await fixture.git(fixture.b, ['fetch', 'origin', 'main']);
    const cherryPick = await fixture.runner.run(['cherry-pick', 'FETCH_HEAD'], {
      cwd: fixture.b,
    });
    expect(cherryPick.exitCode).not.toBe(0);
    expect(await exists(path.join(fixture.b, '.git', 'CHERRY_PICK_HEAD'))).toBe(true);

    const before = await snapshotVault(fixture, fixture.b);
    const outcome = await fixture.serviceB().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused git-operation');
    }
    expect(outcome.reason, outcome.message).toBe('git-operation');
    expect(outcome.operation, outcome.message).toBe('cherry-pick');
    expect(outcome.paths, outcome.message).toContain('notes/baseline.md');
    expect(await snapshotVault(fixture, fixture.b)).toEqual(before);
    expect(await exists(path.join(fixture.b, '.git', 'CHERRY_PICK_HEAD'))).toBe(true);
  });

  it('never commits .obsidian even when it is not ignored locally', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.gitignore'), '# intentionally no ignore rule\n');
    await writeFile(path.join(fixture.a, '.obsidian', 'not-ignored.json'), '{"secret":false}\n');
    await writeFile(path.join(fixture.a, 'notes', 'visible.md'), 'visible note\n');

    const outcome = expectSuccess(await fixture.serviceA().sync());
    const headTree = await fixture.git(fixture.a, ['ls-tree', '-r', '--name-only', outcome.head as string]);
    const remoteTree = await fixture.git(fixture.remote, ['ls-tree', '-r', '--name-only', 'main']);
    for (const tree of [headTree, remoteTree]) {
      expect(tree).not.toContain('.obsidian');
      expect(tree).toContain('notes/visible.md');
    }
    expect(await exists(path.join(fixture.a, '.obsidian', 'app.json'))).toBe(true);
    expect(await exists(path.join(fixture.a, '.obsidian', 'not-ignored.json'))).toBe(true);

    expectSuccess(await fixture.serviceB().sync());
    expect(await exists(path.join(fixture.b, '.obsidian', 'not-ignored.json'))).toBe(false);
    expect(await exists(path.join(fixture.b, '.obsidian', 'app.json'))).toBe(false);
  });

  it('pauses when .obsidian is already tracked locally', async () => {
    const fixture = await makeFixture();
    await fixture.git(fixture.a, ['add', '-f', '.obsidian/app.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'track obsidian by mistake']);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'pending.md'), 'pending\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused local-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.obsidian/app.json');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, 'notes', 'pending.md'))).toBe(true);
  });

  it('pauses when a mixed-case .Obsidian directory is already tracked locally', async () => {
    const fixture = await makeFixture();
    await mkdir(path.join(fixture.b, '.Obsidian'), { recursive: true });
    await writeFile(path.join(fixture.b, '.Obsidian', 'app.json'), '{"mixedCase":true}\n');
    await fixture.git(fixture.b, ['add', '-f', '.Obsidian/app.json']);
    await fixture.git(fixture.b, ['commit', '-m', 'track mixed-case obsidian by mistake']);
    const headBefore = (await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    await writeFile(path.join(fixture.b, 'notes', 'pending.md'), 'pending\n');

    const outcome = await fixture.serviceB().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused local-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.Obsidian/app.json');
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.b, 'notes', 'pending.md'))).toBe(true);
  });

  it('pauses before a local commit when the remote branch tracks .obsidian', async () => {
    const fixture = await makeFixture();
    const c = path.join(fixture.root, 'vault-c');
    await fixture.git(fixture.root, ['clone', fixture.remote, c]);
    await mkdir(path.join(c, '.obsidian'), { recursive: true });
    await writeFile(path.join(c, '.obsidian', 'remote.json'), '{"trackedRemotely":true}\n');
    await fixture.git(c, ['add', '-f', '.obsidian/remote.json']);
    await fixture.git(c, ['commit', '-m', 'remote tracks obsidian']);
    await fixture.git(c, ['push', 'origin', 'main']);
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();

    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'pending.md'), 'keep local work\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused remote-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('remote-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.obsidian/remote.json');
    expect(outcome.remoteCommit, outcome.message).toBe(remoteBefore);
    expect(outcome.localCommit, outcome.message).toBe(headBefore);
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, '.obsidian', 'remote.json'))).toBe(false);
    expect(await exists(path.join(fixture.a, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(await readFile(path.join(fixture.a, 'notes', 'pending.md'), 'utf8')).toBe(
      'keep local work\n',
    );
  });

  it('pauses before a local commit when the remote branch tracks a mixed-case .Obsidian directory', async () => {
    const fixture = await makeFixture();
    const c = path.join(fixture.root, 'vault-c-mixed');
    await fixture.git(fixture.root, ['clone', fixture.remote, c]);
    await mkdir(path.join(c, '.Obsidian'), { recursive: true });
    await writeFile(path.join(c, '.Obsidian', 'remote.json'), '{"trackedRemotely":true}\n');
    await fixture.git(c, ['add', '-f', '.Obsidian/remote.json']);
    await fixture.git(c, ['commit', '-m', 'remote tracks mixed-case obsidian']);
    await fixture.git(c, ['push', 'origin', 'main']);
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();

    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'pending.md'), 'keep local work\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused remote-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('remote-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.Obsidian/remote.json');
    expect(outcome.remoteCommit, outcome.message).toBe(remoteBefore);
    expect(outcome.localCommit, outcome.message).toBe(headBefore);
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, '.Obsidian', 'remote.json'))).toBe(false);
    expect(await exists(path.join(fixture.a, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(await readFile(path.join(fixture.a, 'notes', 'pending.md'), 'utf8')).toBe(
      'keep local work\n',
    );
  });
});

describe('remote URL validation and push safety', () => {
  it('pauses when the upstream remote has multiple effective URLs', async () => {
    const fixture = await makeFixture();
    const secondRemote = path.join(fixture.root, 'second-remote.git');
    await fixture.git(fixture.root, ['init', '--bare', secondRemote]);
    await fixture.git(fixture.a, ['remote', 'set-url', '--add', 'origin', secondRemote]);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'pending.md'), 'pending\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused ambiguous-remote');
    }
    expect(outcome.reason, outcome.message).toBe('ambiguous-remote');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect(await exists(path.join(fixture.a, 'notes', 'pending.md'))).toBe(true);
  });

  it('pauses when the upstream push URL differs from its fetch URL', async () => {
    const fixture = await makeFixture();
    const pushRemote = path.join(fixture.root, 'push-remote.git');
    await fixture.git(fixture.root, ['init', '--bare', pushRemote]);
    await fixture.git(fixture.a, ['remote', 'set-url', '--push', 'origin', pushRemote]);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'pending.md'), 'pending\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused ambiguous-remote');
    }
    expect(outcome.reason, outcome.message).toBe('ambiguous-remote');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect(await exists(path.join(fixture.a, 'notes', 'pending.md'))).toBe(true);
  });

  it('pushes the pinned commit with follow-tags and recursive pushes disabled', async () => {
    const fixture = await makeFixture();
    const recorded: string[][] = [];
    const recordingRunner: GitRunner = {
      run: (args, options) => {
        recorded.push([...args]);
        return fixture.runner.run(args, options);
      },
    };
    const service = new GitSyncService({ runner: recordingRunner, vaultPath: fixture.a });
    await writeFile(path.join(fixture.a, 'notes', 'pinned-push.md'), 'pinned\n');

    const outcome = expectSuccess(await service.sync());
    const pushArgs = recorded.find((args) => args[0] === 'push');
    if (!pushArgs) {
      throw new Error(`expected a push command; outcome: ${outcome.message}`);
    }
    expect(pushArgs, outcome.message).toContain('--no-follow-tags');
    expect(pushArgs, outcome.message).toContain('--recurse-submodules=no');
    expect(pushArgs, outcome.message).toContain(`${outcome.head}:refs/heads/main`);
    expect(pushArgs, outcome.message).not.toContain('HEAD:refs/heads/main');
  });

  it('does not push annotated tags even when push.followTags is enabled', async () => {
    const fixture = await makeFixture();
    await fixture.git(fixture.a, ['config', 'push.followTags', 'true']);
    await writeFile(path.join(fixture.a, 'notes', 'tagged.md'), 'tagged note\n');
    await fixture.git(fixture.a, ['add', 'notes/tagged.md']);
    await fixture.git(fixture.a, ['commit', '-m', 'local tagged commit']);
    await fixture.git(fixture.a, ['tag', '-a', 'v-test', '-m', 'annotated test tag']);

    const outcome = expectSuccess(await fixture.serviceA().sync());
    expect(outcome.pushed, outcome.message).toBe(true);
    expect((await fixture.git(fixture.remote, ['tag', '--list'])).trim()).toBe('');
    expect(await fixture.git(fixture.remote, ['show', 'refs/heads/main:notes/tagged.md'])).toBe(
      'tagged note\n',
    );
  });
});

describe('push rejection recovery', () => {
  it('keeps the local commit when push is rejected and pushes on the next sync', async () => {
    const fixture = await makeFixture();
    const hook = path.join(fixture.remote, 'hooks', 'pre-receive');
    await writeFile(hook, '#!/bin/sh\necho "test hook rejection" >&2\nexit 1\n');
    await chmod(hook, 0o755);

    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    await writeFile(path.join(fixture.b, 'notes', 'rejected-push.md'), 'must survive rejection\n');

    const rejected = await fixture.serviceB().sync();
    expect(rejected.kind, rejected.message).toBe('failed');
    if (rejected.kind !== 'failed') {
      throw new Error('expected failed push');
    }
    expect(rejected.reason, rejected.message).toBe('push-rejected');
    expect(rejected.localCommit, rejected.message).toBeTruthy();
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(rejected.localCommit);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await readFile(path.join(fixture.b, 'notes', 'rejected-push.md'), 'utf8')).toBe(
      'must survive rejection\n',
    );

    await unlink(hook);
    const recovered = expectSuccess(await fixture.serviceB().sync());
    expect(recovered.pushed, recovered.message).toBe(true);
    expect(recovered.localCommit, recovered.message).toBe(rejected.localCommit);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      recovered.head,
    );
  });
});

describe('data safety regressions', () => {
  it('does not overwrite an ignored local file during merge', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.gitignore'), '/.obsidian/\nignored-local.md\n');
    expectSuccess(await fixture.serviceA().sync());
    expectSuccess(await fixture.serviceB().sync());

    const c = path.join(fixture.root, 'vault-c-ignored');
    await fixture.git(fixture.root, ['clone', fixture.remote, c]);
    await writeFile(path.join(c, 'ignored-local.md'), 'REMOTE IGNORED CONTENT\n');
    await fixture.git(c, ['add', '-f', 'ignored-local.md']);
    await fixture.git(c, ['commit', '-m', 'remote adds an ignored file']);
    await fixture.git(c, ['push', 'origin', 'main']);

    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(fixture.a, 'ignored-local.md'), 'LOCAL IGNORED CONTENT\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('failed');
    if (outcome.kind !== 'failed') {
      throw new Error('expected failed merge, not success');
    }
    expect(outcome.reason, outcome.message).toBe('git-error');
    expect(await readFile(path.join(fixture.a, 'ignored-local.md'), 'utf8')).toBe(
      'LOCAL IGNORED CONTENT\n',
    );
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  it('pauses instead of pushing when the upstream remote is configured as a mirror', async () => {
    const fixture = await makeFixture();
    await fixture.git(fixture.a, ['config', 'remote.origin.mirror', 'true']);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    await writeFile(path.join(fixture.a, 'notes', 'mirror.md'), 'mirror note\n');

    const outcome = await fixture.serviceA().sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused mirror-remote');
    }
    expect(outcome.reason, outcome.message).toBe('mirror-remote');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
    expect(await exists(path.join(fixture.a, 'notes', 'mirror.md'))).toBe(true);
  });

  it('pauses without touching a note staged while ls-remote is in flight', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, 'notes', 'race.md'), 'race content\n');
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();
    let injected = false;
    const runner: GitRunner = {
      run: async (args, options) => {
        if (!injected && args[0] === 'ls-remote') {
          injected = true;
          await fixture.git(fixture.a, ['add', 'notes/race.md']);
        }
        return fixture.runner.run(args, options);
      },
    };
    const service = new GitSyncService({ runner, vaultPath: fixture.a });

    const outcome = await service.sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused staged-changes');
    }
    expect(outcome.reason, outcome.message).toBe('staged-changes');
    expect(outcome.paths, outcome.message).toContain('notes/race.md');
    expect(await fixture.git(fixture.a, ['diff', '--cached', '--name-only', '-z'])).toContain(
      'notes/race.md',
    );
    expect(await fixture.git(fixture.a, ['status', '--porcelain=v2'])).toContain(
      '1 A. ',
    );
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
  });

  it('pauses without committing a note staged while an offline ls-remote is in flight', async () => {
    const fixture = await makeFixture();
    const missingRemote = path.join(fixture.root, 'missing-remote.git');
    await fixture.git(fixture.a, ['remote', 'set-url', 'origin', missingRemote]);
    await writeFile(path.join(fixture.a, 'notes', 'offline-race.md'), 'offline race\n');
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    let injected = false;
    const runner: GitRunner = {
      run: async (args, options) => {
        if (!injected && args[0] === 'ls-remote') {
          injected = true;
          await fixture.git(fixture.a, ['add', 'notes/offline-race.md']);
        }
        return fixture.runner.run(args, options);
      },
    };
    const service = new GitSyncService({ runner, vaultPath: fixture.a });

    const outcome = await service.sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused staged-changes');
    }
    expect(outcome.reason, outcome.message).toBe('staged-changes');
    expect(outcome.paths, outcome.message).toContain('notes/offline-race.md');
    expect(await fixture.git(fixture.a, ['diff', '--cached', '--name-only', '-z'])).toContain(
      'notes/offline-race.md',
    );
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
  });
});

describe('portable Obsidian settings sync', () => {
  const whitelistGitignore = [
    '/.obsidian/*',
    ...SYNCABLE_OBSIDIAN_FILES.map((name) => `!/.obsidian/${name}`),
    '',
  ].join('\n');

  function service(
    fixture: VaultFixture,
    side: 'a' | 'b',
    options: { syncObsidianSettings?: boolean; configDir?: string } = {},
  ): GitSyncService {
    return new GitSyncService({
      runner: fixture.runner,
      vaultPath: side === 'a' ? fixture.a : fixture.b,
      syncObsidianSettings: options.syncObsidianSettings ?? true,
      configDir: options.configDir ?? '.obsidian',
    });
  }

  it('is off by default and never stages a whitelisted name when disabled', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.gitignore'), whitelistGitignore);
    await writeFile(path.join(fixture.a, '.obsidian', 'app.json'), '{"enabled":false}\n');
    await writeFile(path.join(fixture.a, 'notes', 'toggle-off.md'), 'note\n');

    expectSuccess(await fixture.serviceA().sync());
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/app.json');
    expect(await exists(path.join(fixture.a, '.obsidian', 'app.json'))).toBe(true);
  });

  it('uses a read-only dirty probe with the same eligible path predicate as staging', async () => {
    const fixture = await makeFixture();
    const syncService = service(fixture, 'a');
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);

    await writeFile(path.join(fixture.a, 'notes', 'probe-note.md'), 'probe\n');
    expect(await syncService.hasPendingWorktreeChanges()).toBe(true);
    await unlink(path.join(fixture.a, 'notes', 'probe-note.md'));
    await writeFile(path.join(fixture.a, '.obsidian', 'workspace.json'), '{"device":true}\n');
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);

    await writeFile(
      path.join(fixture.a, '.gitignore'),
      '/.obsidian/*\n!/.obsidian/types.json\n',
    );
    expect(await syncService.hasPendingWorktreeChanges()).toBe(true);
    expectSuccess(await syncService.sync());
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);

    const typesPath = path.join(fixture.a, '.obsidian', 'types.json');
    await writeFile(typesPath, '{"types":{}}\n');
    expect(await syncService.hasPendingWorktreeChanges()).toBe(true);

    await unlink(typesPath);
    await symlink(path.join(fixture.a, 'notes', 'baseline.md'), typesPath);
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);

    await unlink(typesPath);
    await mkdir(typesPath);
    await writeFile(path.join(typesPath, 'nested.txt'), 'x\n');
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);
    await rm(typesPath, { recursive: true, force: true });

    await writeFile(typesPath, '{"executable":true}\n');
    await chmod(typesPath, 0o755);
    expect(await syncService.hasPendingWorktreeChanges()).toBe(false);
    await chmod(typesPath, 0o644);
    expect(await syncService.hasPendingWorktreeChanges()).toBe(true);
  });

  it('syncs only exact regular whitelist JSON files between peers when enabled', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.gitignore'), whitelistGitignore);
    const allowedContent = new Map<string, string>();
    for (const name of SYNCABLE_OBSIDIAN_FILES) {
      const content = JSON.stringify({ file: name }) + '\n';
      allowedContent.set(name, content);
      await writeFile(path.join(fixture.a, '.obsidian', name), content);
    }
    await writeFile(path.join(fixture.a, '.obsidian', 'workspace.json'), '{"device":true}\n');
    await writeFile(
      path.join(fixture.a, '.obsidian', 'community-plugins.json'),
      '["plugin"]\n',
    );
    await mkdir(path.join(fixture.a, '.obsidian', 'plugins', 'demo'), { recursive: true });
    await writeFile(path.join(fixture.a, '.obsidian', 'plugins', 'demo', 'main.js'), 'code\n');
    await mkdir(path.join(fixture.a, '.obsidian', 'themes', 'demo'), { recursive: true });
    await writeFile(path.join(fixture.a, '.obsidian', 'themes', 'demo', 'theme.css'), 'css\n');
    await mkdir(path.join(fixture.a, '.obsidian', 'snippets'), { recursive: true });
    await writeFile(path.join(fixture.a, '.obsidian', 'snippets', 'demo.css'), 'css\n');
    await writeFile(path.join(fixture.a, 'notes', 'settings-sync.md'), 'note\n');

    expectSuccess(await service(fixture, 'a').sync());
    const remoteTree = (
      await fixture.git(fixture.remote, ['ls-tree', '-r', '--name-only', 'main'])
    ).split('\n');
    for (const name of SYNCABLE_OBSIDIAN_FILES) {
      expect(remoteTree).toContain(`.obsidian/${name}`);
    }
    for (const disallowed of [
      '.obsidian/workspace.json',
      '.obsidian/community-plugins.json',
      '.obsidian/plugins/demo/main.js',
      '.obsidian/themes/demo/theme.css',
      '.obsidian/snippets/demo.css',
    ]) {
      expect(remoteTree).not.toContain(disallowed);
    }

    expectSuccess(await service(fixture, 'b').sync());
    for (const name of SYNCABLE_OBSIDIAN_FILES) {
      expect(await readFile(path.join(fixture.b, '.obsidian', name), 'utf8')).toBe(
        allowedContent.get(name),
      );
    }
    expect(await exists(path.join(fixture.b, '.obsidian', 'workspace.json'))).toBe(false);
    expect(await exists(path.join(fixture.b, '.obsidian', 'plugins'))).toBe(false);
    expect(await exists(path.join(fixture.b, '.obsidian', 'themes'))).toBe(false);
    expect(await exists(path.join(fixture.b, '.obsidian', 'snippets'))).toBe(false);
    expect(await exists(path.join(fixture.a, '.obsidian', 'workspace.json'))).toBe(true);

    const updatedApp = '{"updatedBy":"b"}\n';
    await writeFile(path.join(fixture.b, '.obsidian', 'app.json'), updatedApp);
    expectSuccess(await service(fixture, 'b').sync());
    expectSuccess(await service(fixture, 'a').sync());
    expect(await readFile(path.join(fixture.a, '.obsidian', 'app.json'), 'utf8')).toBe(updatedApp);
  });

  it('pauses on a custom configDir with settings sync both off and on', async () => {
    for (const syncObsidianSettings of [false, true]) {
      const fixture = await makeFixture();
      const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
      const outcome = await service(fixture, 'a', {
        configDir: '.obsidian-custom',
        syncObsidianSettings,
      }).sync();
      expect(outcome.kind, outcome.message).toBe('paused');
      if (outcome.kind !== 'paused') {
        throw new Error('expected paused custom-config-dir');
      }
      expect(outcome.reason, outcome.message).toBe('custom-config-dir');
      expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    }
  });

  it('pauses when a disallowed .obsidian path is already tracked locally', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.obsidian', 'workspace.json'), '{"device":true}\n');
    await fixture.git(fixture.a, ['add', '-f', '.obsidian/workspace.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'track disallowed obsidian file']);

    const outcome = await service(fixture, 'a').sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused local-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.obsidian/workspace.json');
  });

  it('never stages an untracked symlink even at a whitelisted .obsidian path', async () => {
    const fixture = await makeFixture();
    await writeFile(
      path.join(fixture.a, '.gitignore'),
      '/.obsidian/*\n!/.obsidian/appearance.json\n',
    );
    await mkdir(path.join(fixture.a, '.obsidian'), { recursive: true });
    await symlink(
      path.join(fixture.a, 'notes', 'baseline.md'),
      path.join(fixture.a, '.obsidian', 'appearance.json'),
    );
    await writeFile(path.join(fixture.a, 'notes', 'symlink-note.md'), 'note\n');

    expectSuccess(await service(fixture, 'a').sync());
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/appearance.json');
    expect(await exists(path.join(fixture.a, '.obsidian', 'appearance.json'))).toBe(true);
  });

  async function setupTrackedWhitelist(fixture: VaultFixture): Promise<void> {
    await writeFile(path.join(fixture.a, '.gitignore'), '/.obsidian/*\n!/.obsidian/app.json\n');
    await writeFile(path.join(fixture.a, '.obsidian', 'app.json'), '{"v":1}\n');
    await writeFile(path.join(fixture.a, 'notes', 'seed.md'), 'seed\n');
    expectSuccess(await service(fixture, 'a').sync());
  }

  const replacementCases: Array<{
    label: string;
    mutate: (fixture: VaultFixture) => Promise<void>;
  }> = [
    {
      label: 'symlink',
      mutate: async (fixture) => {
        await unlink(path.join(fixture.a, '.obsidian', 'app.json'));
        await symlink(
          path.join(fixture.a, 'notes', 'baseline.md'),
          path.join(fixture.a, '.obsidian', 'app.json'),
        );
      },
    },
    {
      label: 'directory',
      mutate: async (fixture) => {
        await unlink(path.join(fixture.a, '.obsidian', 'app.json'));
        await mkdir(path.join(fixture.a, '.obsidian', 'app.json'));
        await writeFile(path.join(fixture.a, '.obsidian', 'app.json', 'nested.txt'), 'x\n');
      },
    },
    {
      label: 'executable file',
      mutate: async (fixture) => {
        await chmod(path.join(fixture.a, '.obsidian', 'app.json'), 0o755);
      },
    },
  ];

  for (const replacement of replacementCases) {
    it(`pauses before staging any files when a tracked whitelist path becomes an ${replacement.label}`, async () => {
      const fixture = await makeFixture();
      await setupTrackedWhitelist(fixture);
      await replacement.mutate(fixture);
      await writeFile(path.join(fixture.a, 'notes', 'must-not-stage.md'), 'not staged\n');
      const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
      const remoteBefore = (
        await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])
      ).trim();

      const outcome = await service(fixture, 'a').sync();
      expect(outcome.kind, outcome.message).toBe('paused');
      if (outcome.kind !== 'paused') {
        throw new Error('expected paused local-obsidian-tracked');
      }
      expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
      expect(outcome.paths, outcome.message).toContain('.obsidian/app.json');
      expect(await fixture.git(fixture.a, ['diff', '--cached', '--name-only', '-z'])).toBe('');
      expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
      expect(
        (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim(),
      ).toBe(remoteBefore);
      expect(await exists(path.join(fixture.a, 'notes', 'must-not-stage.md'))).toBe(true);
    });
  }

  it('does not stage a new executable whitelist file as 100755', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.gitignore'), '/.obsidian/*\n!/.obsidian/app.json\n');
    await writeFile(path.join(fixture.a, '.obsidian', 'app.json'), '{"executable":true}\n');
    await chmod(path.join(fixture.a, '.obsidian', 'app.json'), 0o755);
    await writeFile(path.join(fixture.a, 'notes', 'executable-note.md'), 'note\n');

    expectSuccess(await service(fixture, 'a').sync());
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/app.json');
    expect(await exists(path.join(fixture.a, '.obsidian', 'app.json'))).toBe(true);
  });

  it('still syncs deletion of a tracked whitelist file', async () => {
    const fixture = await makeFixture();
    await setupTrackedWhitelist(fixture);
    await unlink(path.join(fixture.a, '.obsidian', 'app.json'));
    await writeFile(path.join(fixture.a, 'notes', 'after-delete.md'), 'note\n');

    expectSuccess(await service(fixture, 'a').sync());
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/app.json');
    expect(tree.split('\n')).toContain('notes/after-delete.md');
  });

  it('pauses when an unpublished outgoing commit contains then removes an excluded file', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, '.obsidian', 'workspace.json'), '{"device":true}\n');
    await fixture.git(fixture.a, ['add', '-f', '.obsidian/workspace.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'unpublished add excluded']);
    await fixture.git(fixture.a, ['rm', '.obsidian/workspace.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'unpublished remove excluded']);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (
      await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])
    ).trim();

    const outcome = await service(fixture, 'a').sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused local-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.obsidian/workspace.json');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect(
      (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim(),
    ).toBe(remoteBefore);
  });

  it('allows migration when excluded files exist only in history reachable from the fetched tip', async () => {
    const fixture = await makeFixture();
    const c = path.join(fixture.root, 'vault-migration');
    await fixture.git(fixture.root, ['clone', fixture.remote, c]);
    await mkdir(path.join(c, '.obsidian'), { recursive: true });
    await writeFile(path.join(c, '.obsidian', 'workspace.json'), '{"device":true}\n');
    await fixture.git(c, ['add', '-f', '.obsidian/workspace.json']);
    await fixture.git(c, ['commit', '-m', 'old remote adds excluded file']);
    await fixture.git(c, ['rm', '.obsidian/workspace.json']);
    await fixture.git(c, ['commit', '-m', 'old remote removes excluded file']);
    await fixture.git(c, ['push', 'origin', 'main']);
    await writeFile(path.join(fixture.a, 'notes', 'migration.md'), 'migrated\n');

    const outcome = expectSuccess(await service(fixture, 'a').sync());
    expect(outcome.pushed, outcome.message).toBe(true);
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/workspace.json');
    expect(tree.split('\n')).toContain('notes/migration.md');
  });

  it('validates all historical commits when pushing a new remote branch', async () => {
    const fixture = await makeFixture();
    await fixture.git(fixture.a, ['checkout', '-b', 'feature']);
    await fixture.git(fixture.a, ['config', 'branch.feature.remote', 'origin']);
    await fixture.git(fixture.a, ['config', 'branch.feature.merge', 'refs/heads/feature']);
    await writeFile(path.join(fixture.a, '.obsidian', 'workspace.json'), '{"device":true}\n');
    await fixture.git(fixture.a, ['add', '-f', '.obsidian/workspace.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'feature add excluded']);
    await fixture.git(fixture.a, ['rm', '.obsidian/workspace.json']);
    await fixture.git(fixture.a, ['commit', '-m', 'feature remove excluded']);
    const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();

    const outcome = await service(fixture, 'a').sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind !== 'paused') {
      throw new Error('expected paused local-obsidian-tracked');
    }
    expect(outcome.reason, outcome.message).toBe('local-obsidian-tracked');
    expect(outcome.paths, outcome.message).toContain('.obsidian/workspace.json');
    expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    const remoteHeads = await fixture.git(fixture.remote, [
      'for-each-ref',
      '--format=%(refname)',
      'refs/heads',
    ]);
    expect(remoteHeads).not.toContain('refs/heads/feature');
  });

  it('fails closed when outgoing commit validation hits a Git error', async () => {
    const fixture = await makeFixture();
    await writeFile(path.join(fixture.a, 'notes', 'fail-closed.md'), 'note\n');
    const remoteBefore = (
      await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])
    ).trim();
    const failingRunner: GitRunner = {
      run: async (args, options) => {
        if (args[0] === 'rev-list') {
          return {
            stdout: '',
            stderr: 'simulated rev-list failure',
            exitCode: 128,
            timedOut: false,
          };
        }
        return fixture.runner.run(args, options);
      },
    };
    const failingService = new GitSyncService({
      runner: failingRunner,
      vaultPath: fixture.a,
      syncObsidianSettings: true,
      configDir: '.obsidian',
    });

    const outcome = await failingService.sync();
    expect(outcome.kind, outcome.message).toBe('failed');
    if (outcome.kind !== 'failed') {
      throw new Error('expected failed git-error');
    }
    expect(outcome.reason, outcome.message).toBe('git-error');
    expect(
      (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim(),
    ).toBe(remoteBefore);
  });

  it('never stages whitelisted files through a symlinked .obsidian parent directory', async () => {
    const fixture = await makeFixture();
    await rm(path.join(fixture.a, '.obsidian'), { recursive: true, force: true });
    const outside = path.join(fixture.root, 'outside-config');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'app.json'), '{"outside":true}\n');
    await symlink(outside, path.join(fixture.a, '.obsidian'));
    await writeFile(
      path.join(fixture.a, '.gitignore'),
      '/.obsidian/*\n!/.obsidian/app.json\n',
    );
    await writeFile(path.join(fixture.a, 'notes', 'parent-symlink.md'), 'note\n');

    expectSuccess(await service(fixture, 'a').sync());
    const tree = await fixture.git(fixture.remote, [
      'ls-tree',
      '-r',
      '--name-only',
      'main',
    ]);
    expect(tree.split('\n')).not.toContain('.obsidian/app.json');
    expect(await exists(path.join(outside, 'app.json'))).toBe(true);
  });

  const remoteViolations: Array<{
    label: string;
    expectedPath: string;
    setup: (fixture: VaultFixture, cloneDir: string) => Promise<void>;
  }> = [
    {
      label: 'workspace.json',
      expectedPath: '.obsidian/workspace.json',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.obsidian'), { recursive: true });
        await writeFile(path.join(cloneDir, '.obsidian', 'workspace.json'), '{"device":true}\n');
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/workspace.json']);
      },
    },
    {
      label: 'plugins directory',
      expectedPath: '.obsidian/plugins/demo/main.js',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.obsidian', 'plugins', 'demo'), { recursive: true });
        await writeFile(
          path.join(cloneDir, '.obsidian', 'plugins', 'demo', 'main.js'),
          'plugin code\n',
        );
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/plugins/demo/main.js']);
      },
    },
    {
      label: 'themes directory',
      expectedPath: '.obsidian/themes/demo/theme.css',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.obsidian', 'themes', 'demo'), { recursive: true });
        await writeFile(
          path.join(cloneDir, '.obsidian', 'themes', 'demo', 'theme.css'),
          'theme\n',
        );
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/themes/demo/theme.css']);
      },
    },
    {
      label: 'snippets directory',
      expectedPath: '.obsidian/snippets/demo.css',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.obsidian', 'snippets'), { recursive: true });
        await writeFile(path.join(cloneDir, '.obsidian', 'snippets', 'demo.css'), 'snippet\n');
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/snippets/demo.css']);
      },
    },
    {
      label: 'mixed-case root',
      expectedPath: '.Obsidian/app.json',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.Obsidian'), { recursive: true });
        await writeFile(path.join(cloneDir, '.Obsidian', 'app.json'), '{}\n');
        await fixture.git(cloneDir, ['add', '-f', '.Obsidian/app.json']);
      },
    },
    {
      label: 'mixed-case filename',
      expectedPath: '.obsidian/App.json',
      setup: async (fixture, cloneDir) => {
        await mkdir(path.join(cloneDir, '.obsidian'), { recursive: true });
        await writeFile(path.join(cloneDir, '.obsidian', 'App.json'), '{}\n');
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/App.json']);
      },
    },
    {
      label: 'symlink',
      expectedPath: '.obsidian/app.json',
      setup: async (fixture, cloneDir) => {
        const outside = path.join(fixture.root, 'outside.json');
        await writeFile(outside, '{"outside":true}\n');
        await mkdir(path.join(cloneDir, '.obsidian'), { recursive: true });
        await symlink(outside, path.join(cloneDir, '.obsidian', 'app.json'));
        await fixture.git(cloneDir, ['add', '-f', '.obsidian/app.json']);
      },
    },
    {
      label: 'gitlink',
      expectedPath: '.obsidian/app.json',
      setup: async (fixture, cloneDir) => {
        const commit = (await fixture.git(cloneDir, ['rev-parse', 'HEAD'])).trim();
        await fixture.git(cloneDir, [
          'update-index',
          '--add',
          '--cacheinfo',
          `160000,${commit},.obsidian/app.json`,
        ]);
      },
    },
  ];

  for (const scenario of remoteViolations) {
    it(`pauses on incoming disallowed .obsidian content (${scenario.label})`, async () => {
      const fixture = await makeFixture();
      const cloneDir = path.join(fixture.root, 'vault-policy');
      await fixture.git(fixture.root, ['clone', fixture.remote, cloneDir]);
      await scenario.setup(fixture, cloneDir);
      await fixture.git(cloneDir, ['commit', '-m', `policy violation: ${scenario.label}`]);
      await fixture.git(cloneDir, ['push', 'origin', 'main']);
      const remoteBefore = (
        await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])
      ).trim();
      const headBefore = (await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim();
      await writeFile(path.join(fixture.a, 'notes', 'policy-pending.md'), 'keep\n');

      const outcome = await service(fixture, 'a').sync();
      expect(outcome.kind, outcome.message).toBe('paused');
      if (outcome.kind !== 'paused') {
        throw new Error('expected paused remote-obsidian-tracked');
      }
      expect(outcome.reason, outcome.message).toBe('remote-obsidian-tracked');
      expect(outcome.paths, outcome.message).toContain(scenario.expectedPath);
      expect((await fixture.git(fixture.a, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
      expect(
        (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim(),
      ).toBe(remoteBefore);
      expect(await exists(path.join(fixture.a, 'notes', 'policy-pending.md'))).toBe(true);
    });
  }
});
