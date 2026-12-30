import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitSyncService } from '../src/git/sync';
import { createVaultFixture, type VaultFixture } from './helpers/git-fixture';

const fixtures: VaultFixture[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (fixtures.length > 0) {
    const fixture = fixtures.pop();
    if (fixture) {
      await fixture.cleanup();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function makeFixture(): Promise<VaultFixture> {
  const fixture = await createVaultFixture();
  fixtures.push(fixture);
  return fixture;
}

describe('preflight validation', () => {
  it('reports a directory that is not a Git repository', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'obsidian-git-sync-nonrepo-'));
    tempDirs.push(dir);
    const fixture = await makeFixture();
    const service = new GitSyncService({ runner: fixture.runner, vaultPath: dir });

    const status = await service.getStatus();
    expect(status.ok, status.message).toBe(false);
    if (!status.ok) {
      expect(status.reason, status.message).toBe('not-a-repository');
    }

    const outcome = await service.sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind === 'paused') {
      expect(outcome.reason, outcome.message).toBe('not-a-repository');
    }
  });

  it('rejects a subdirectory instead of the Git worktree root', async () => {
    const fixture = await makeFixture();
    const service = new GitSyncService({
      runner: fixture.runner,
      vaultPath: path.join(fixture.a, 'notes'),
    });
    const outcome = await service.sync();
    expect(outcome.kind, outcome.message).toBe('paused');
    if (outcome.kind === 'paused') {
      expect(outcome.reason, outcome.message).toBe('not-git-root');
    }
  });

  it('reports normal status for a valid vault with an explicit upstream', async () => {
    const fixture = await makeFixture();
    const status = await fixture.serviceA().getStatus();
    expect(status.ok, status.message).toBe(true);
    if (status.ok) {
      expect(status.branch, status.message).toBe('main');
      expect(status.remote, status.message).toBe('origin');
      expect(status.syncBranch, status.message).toBe('main');
      expect(status.head, status.message).toBeTruthy();
      expect(status.worktree.staged, status.message).toEqual([]);
      expect(status.worktree.unmerged, status.message).toEqual([]);
    }
  });

  it('pauses when the branch has no explicit upstream and when HEAD is detached', async () => {
    const fixture = await makeFixture();
    await fixture.git(fixture.b, ['checkout', '-b', 'topic']);
    const note = path.join(fixture.b, 'notes', 'topic-note.md');
    await writeFile(note, 'topic note\n');
    const headBefore = (await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim();
    const remoteBefore = (await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim();

    const missingUpstream = await fixture.serviceB().sync();
    expect(missingUpstream.kind, missingUpstream.message).toBe('paused');
    if (missingUpstream.kind === 'paused') {
      expect(missingUpstream.reason, missingUpstream.message).toBe('missing-upstream');
    }
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );

    await unlink(note);
    await fixture.git(fixture.b, ['checkout', '--detach', 'main']);
    await writeFile(path.join(fixture.b, 'notes', 'detached-note.md'), 'detached note\n');
    const detached = await fixture.serviceB().sync();
    expect(detached.kind, detached.message).toBe('paused');
    if (detached.kind === 'paused') {
      expect(detached.reason, detached.message).toBe('detached-head');
    }
    expect((await fixture.git(fixture.b, ['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await fixture.git(fixture.remote, ['rev-parse', 'refs/heads/main'])).trim()).toBe(
      remoteBefore,
    );
  });
});
