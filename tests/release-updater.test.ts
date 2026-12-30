import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nodeUpdateFs } from '../src/update/node-fs';
import { withDefaultHttpHeaders } from '../src/update/obsidian-http';
import {
  BACKUP_ROOT_NAME,
  MAX_ASSET_SIZES,
  MAX_RELEASE_JSON_BYTES,
  PENDING_INSTALL_JOURNAL,
  ReleaseUpdater,
  sha256Hex,
  type ReleaseUpdaterOptions,
} from '../src/update/release-updater';
import type {
  HttpClient,
  HttpGetOptions,
  HttpResponse,
  UpdateCheckResult,
  UpdateFile,
  UpdateFileName,
  UpdateFs,
} from '../src/update/types';

const PLUGIN_ID = 'obsidian-git-sync';
const REPOSITORY = 'trusted-owner/trusted-repo';
const API_URL = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;

const OLD_MANIFEST = JSON.stringify({
  id: PLUGIN_ID,
  name: 'Obsidian Git Sync (Desktop)',
  version: '0.1.0',
  minAppVersion: '1.6.0',
  description: 'old',
  author: 'Kaze',
  isDesktopOnly: true,
});
const OLD_MAIN = 'module.exports = { version: "0.1.0" };\n';
const OLD_STYLES = 'body { color: blue; }\n';
const OLD_DATA = JSON.stringify({ syncOnSave: true, gitPath: '/custom/git', autoUpdate: false });

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) {
      await rm(root, { recursive: true, force: true });
    }
  }
});

interface MockRoute {
  status: number;
  body: Uint8Array;
  headers?: Record<string, string>;
}

class MockHttp implements HttpClient {
  readonly calls: string[] = [];
  readonly requestOptions: Array<HttpGetOptions | undefined> = [];
  readonly requestHeaders: Array<Record<string, string> | undefined> = [];

  constructor(private readonly routes: Record<string, MockRoute>) {}

  async get(url: string, headers?: Record<string, string>, options?: HttpGetOptions): Promise<HttpResponse> {
    this.calls.push(url);
    this.requestOptions.push(options);
    this.requestHeaders.push(headers ? { ...headers } : undefined);
    const route = this.routes[url];
    if (!route) {
      return { status: 404, headers: {}, body: new Uint8Array() };
    }
    return {
      status: route.status,
      headers: route.headers ?? {},
      body: new Uint8Array(route.body),
    };
  }
}

function getHeader(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

interface ReleaseOptions {
  tag?: string;
  manifest?: Record<string, unknown>;
  main?: string;
  styles?: string | null;
  assetOverrides?: Partial<Record<UpdateFileName, Record<string, unknown>>>;
  bodyOverrides?: Partial<Record<UpdateFileName, Uint8Array>>;
  releaseOverrides?: Record<string, unknown>;
}

function encode(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

function assetUrl(name: string, tag: string): string {
  return `https://github.com/${REPOSITORY}/releases/download/${tag}/${name}`;
}

function buildRelease(options: ReleaseOptions = {}) {
  const tag = options.tag ?? 'v1.1.0';
  const version = tag.replace(/^[vV]/, '');
  const manifest = {
    id: PLUGIN_ID,
    name: 'Obsidian Git Sync (Desktop)',
    version,
    minAppVersion: '1.6.0',
    description: 'test release',
    author: 'Kaze',
    isDesktopOnly: true,
    ...(options.manifest ?? {}),
  };
  const files: Partial<Record<UpdateFileName, Uint8Array>> = {
    'manifest.json': encode(JSON.stringify(manifest)),
    'main.js': encode(options.main ?? 'module.exports = { version: "1.1.0" };\n'),
  };
  const styles = options.styles === undefined ? 'body { color: red; }\n' : options.styles;
  if (styles !== null) {
    files['styles.css'] = encode(styles);
  }

  const assets: Array<Record<string, unknown>> = [];
  const routes: Record<string, MockRoute> = {};
  for (const name of Object.keys(files) as UpdateFileName[]) {
    const bytes = files[name] as Uint8Array;
    const url = assetUrl(name, tag);
    assets.push({
      name,
      size: bytes.byteLength,
      digest: `sha256:${sha256Hex(bytes)}`,
      browser_download_url: url,
      ...(options.assetOverrides?.[name] ?? {}),
    });
    routes[url] = { status: 200, body: options.bodyOverrides?.[name] ?? bytes };
  }
  const release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets,
    ...(options.releaseOverrides ?? {}),
  };
  routes[API_URL] = { status: 200, body: encode(JSON.stringify(release)) };
  return { tag, version, manifest, files, assets, routes };
}

interface Harness {
  root: string;
  pluginDir: string;
  workRoot: string;
  http: MockHttp;
  updater: ReleaseUpdater;
  release: ReturnType<typeof buildRelease>;
}

async function createHarness(
  releaseOptions: ReleaseOptions = {},
  updaterOverrides: Partial<ReleaseUpdaterOptions> = {},
  mutateRoutes?: (routes: Record<string, MockRoute>) => void,
): Promise<Harness> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'obsidian-git-sync-update-test-'));
  tempRoots.push(root);
  const pluginDir = path.join(root, 'vault', '.obsidian', 'plugins', PLUGIN_ID);
  const workRoot = path.join(root, 'work');
  await mkdir(pluginDir, { recursive: true });
  await mkdir(workRoot, { recursive: true });

  const release = buildRelease(releaseOptions);
  mutateRoutes?.(release.routes);
  const http = new MockHttp(release.routes);
  let counter = 0;
  const updater = new ReleaseUpdater({
    http,
    pluginDir,
    workRoot,
    pluginId: PLUGIN_ID,
    currentVersion: '0.1.0',
    obsidianVersion: '1.8.0',
    repository: REPOSITORY,
    platform: 'desktop',
    now: () => new Date('2026-03-04T05:06:07.000Z'),
    randomId: () => `r${(counter += 1)}`,
    ...updaterOverrides,
  });
  return { root, pluginDir, workRoot, http, updater, release };
}

async function writeOldInstall(pluginDir: string, withStyles: boolean): Promise<void> {
  await writeFile(path.join(pluginDir, 'manifest.json'), OLD_MANIFEST);
  await writeFile(path.join(pluginDir, 'main.js'), OLD_MAIN);
  await writeFile(path.join(pluginDir, 'data.json'), OLD_DATA);
  await writeFile(path.join(pluginDir, 'notes.txt'), 'unrelated file\n');
  if (withStyles) {
    await writeFile(path.join(pluginDir, 'styles.css'), OLD_STYLES);
  }
}

async function checkAvailable(updater: ReleaseUpdater) {
  const result = await updater.check();
  expect(result.status).toBe('available');
  if (result.status !== 'available') {
    throw new Error(`expected available, got ${JSON.stringify(result)}`);
  }
  return result;
}

async function expectCheckError(updater: ReleaseUpdater, fragment: string): Promise<UpdateCheckResult> {
  const result = await updater.check();
  expect(result.status).toBe('error');
  if (result.status === 'error') {
    expect(result.message).toContain(fragment);
  }
  return result;
}

async function expectApplyError(
  updater: ReleaseUpdater,
  files: UpdateFile[],
  version: string,
  fragment: string,
) {
  const result = await updater.apply(files, version);
  expect(result.status).toBe('failed');
  if (result.status === 'failed') {
    expect(result.message).toContain(fragment);
  }
  return result;
}

describe('ReleaseUpdater check validation', () => {
  it('reports up-to-date without downloading assets when the release is not newer', async () => {
    const harness = await createHarness({ tag: 'v0.1.0' });
    const result = await harness.updater.check();
    expect(result).toMatchObject({
      status: 'up-to-date',
      currentVersion: '0.1.0',
      latestVersion: '0.1.0',
    });
    expect(harness.http.calls).toEqual([API_URL]);

    const older = await createHarness({ tag: 'v0.0.9' });
    const olderResult = await older.updater.check();
    expect(olderResult.status).toBe('up-to-date');
  });

  it('check-only validates metadata and manifest but never downloads main.js or styles', async () => {
    const harness = await createHarness();
    const result = await checkAvailable(harness.updater);
    expect(result.currentVersion).toBe('0.1.0');
    expect(result.latestVersion).toBe('1.1.0');
    expect(result.files.map((file) => file.name)).toEqual([
      'manifest.json',
      'main.js',
      'styles.css',
    ]);
    expect(result.files.find((file) => file.name === 'manifest.json')?.data).toBeInstanceOf(
      Uint8Array,
    );
    expect(result.files.find((file) => file.name === 'main.js')?.data).toBeUndefined();
    expect(result.files.find((file) => file.name === 'styles.css')?.data).toBeUndefined();
    expect(harness.http.calls).toContain(API_URL);
    expect(harness.http.calls).toContain(assetUrl('manifest.json', 'v1.1.0'));
    expect(harness.http.calls).not.toContain(assetUrl('main.js', 'v1.1.0'));
    expect(harness.http.calls).not.toContain(assetUrl('styles.css', 'v1.1.0'));
    const apiCall = harness.http.calls.indexOf(API_URL);
    expect(getHeader(harness.http.requestHeaders[apiCall], 'User-Agent')).toBe(
      'obsidian-git-sync',
    );

    await writeOldInstall(harness.pluginDir, false);
    const applied = await harness.updater.apply(result.files, result.latestVersion);
    expect(applied.status).toBe('applied');
    expect(harness.http.calls).toContain(assetUrl('main.js', 'v1.1.0'));
    expect(harness.http.calls).toContain(assetUrl('styles.css', 'v1.1.0'));
  });

  it('accepts a release without optional styles.css', async () => {
    const harness = await createHarness({ styles: null });
    const result = await checkAvailable(harness.updater);
    expect(result.files.map((file) => file.name)).toEqual(['manifest.json', 'main.js']);
    expect(harness.http.calls.some((url) => url.endsWith('/styles.css'))).toBe(false);
  });

  it('rejects a release manifest with the wrong plugin id, wrong version or missing fields', async () => {
    const wrongId = await createHarness({ manifest: { id: 'someone-else' } });
    await expectCheckError(wrongId.updater, 'manifest.id');
    expect(wrongId.http.calls.some((url) => url.endsWith('/main.js'))).toBe(false);

    const wrongVersion = await createHarness({ manifest: { version: '1.2.0' } });
    await expectCheckError(wrongVersion.updater, 'manifest.version');

    const missingName = await createHarness({ manifest: { name: '' } });
    await expectCheckError(missingName.updater, 'name');

    const badMinApp = await createHarness({ manifest: { minAppVersion: '1.6' } });
    await expectCheckError(badMinApp.updater, 'minAppVersion');
  });

  it('rejects non-desktop manifests and non-desktop platforms', async () => {
    const notDesktop = await createHarness({ manifest: { isDesktopOnly: false } });
    await expectCheckError(notDesktop.updater, 'isDesktopOnly');

    const mobile = await createHarness({}, { platform: 'mobile' });
    await expectCheckError(mobile.updater, '桌面平台');
    expect(mobile.http.calls).toEqual([]);
  });

  it('rejects a release requiring a newer Obsidian version', async () => {
    const harness = await createHarness({ manifest: { minAppVersion: '1.9.0' } });
    await expectCheckError(harness.updater, '1.9.0');
    expect(harness.http.calls.some((url) => url.endsWith('/main.js'))).toBe(false);
  });

  it('rejects prerelease, draft, non-semver tags and malformed API responses', async () => {
    const prerelease = await createHarness({ releaseOverrides: { prerelease: true } });
    await expectCheckError(prerelease.updater, '稳定');

    const draft = await createHarness({ releaseOverrides: { draft: true } });
    await expectCheckError(draft.updater, '稳定');

    const badTag = await createHarness({ tag: 'release-1.1.0' });
    await expectCheckError(badTag.updater, 'x.y.z');

    const malformed = await createHarness({}, {}, (routes) => {
      routes[API_URL] = { status: 200, body: encode('{not json') };
    });
    await expectCheckError(malformed.updater, 'JSON');
  });

  it('rejects digest mismatch, size mismatch, missing digest, oversized assets and untrusted URLs', async () => {
    const sameLengthTamper = await createHarness(
      { main: 'A'.repeat(200), bodyOverrides: { 'main.js': encode('B'.repeat(200)) } },
    );
    const tamperedAvailable = await checkAvailable(sameLengthTamper.updater);
    expect(sameLengthTamper.http.calls.some((url) => url.endsWith('/main.js'))).toBe(false);
    await expectApplyError(
      sameLengthTamper.updater,
      tamperedAvailable.files,
      tamperedAvailable.latestVersion,
      'SHA-256',
    );

    const sizeMismatch = await createHarness({
      assetOverrides: { 'main.js': { size: 999 } },
    });
    const sizeMismatchAvailable = await checkAvailable(sizeMismatch.updater);
    await expectApplyError(
      sizeMismatch.updater,
      sizeMismatchAvailable.files,
      sizeMismatchAvailable.latestVersion,
      '大小不匹配',
    );

    const missingDigest = await createHarness({
      assetOverrides: { 'manifest.json': { digest: undefined } },
    });
    await expectCheckError(missingDigest.updater, '摘要');

    const oversized = await createHarness({
      assetOverrides: { 'main.js': { size: MAX_ASSET_SIZES['main.js'] + 1 } },
    });
    await expectCheckError(oversized.updater, '超过上限');
    expect(oversized.http.calls.some((url) => url.endsWith('/main.js'))).toBe(false);

    const foreignHost = await createHarness({
      assetOverrides: {
        'main.js': {
          browser_download_url: `https://evil.example/${REPOSITORY}/releases/download/v1.1.0/main.js`,
        },
      },
    });
    await expectCheckError(foreignHost.updater, '受信任');

    const wrongRepo = await createHarness({
      assetOverrides: {
        'main.js': {
          browser_download_url:
            'https://github.com/other-owner/other-repo/releases/download/v1.1.0/main.js',
        },
      },
    });
    await expectCheckError(wrongRepo.updater, '发布仓库');

    const wrongFileName = await createHarness({
      assetOverrides: {
        'main.js': {
          browser_download_url: assetUrl('other.js', 'v1.1.0'),
        },
      },
    });
    await expectCheckError(wrongFileName.updater, '文件名');
  });

  it('reports HTTP, malformed JSON, invalid repository and network failures as errors', async () => {
    const apiError = await createHarness({}, {}, (routes) => {
      routes[API_URL] = { status: 500, body: encode('server error') };
    });
    await expectCheckError(apiError.updater, 'HTTP 500');

    const downloadError = await createHarness({}, {}, (routes) => {
      delete routes[assetUrl('main.js', 'v1.1.0')];
    });
    const downloadErrorAvailable = await checkAvailable(downloadError.updater);
    await expectApplyError(
      downloadError.updater,
      downloadErrorAvailable.files,
      downloadErrorAvailable.latestVersion,
      'HTTP 404',
    );

    for (const repository of ['', 'owner', 'https://github.com/owner/repo', 'owner/repo/extra']) {
      const harness = await createHarness({}, { repository });
      await expectCheckError(harness.updater, 'owner/repo');
      expect(harness.http.calls).toEqual([]);
    }

    const throwing: HttpClient = {
      get: async () => {
        throw new Error('network down');
      },
    };
    const network = await createHarness({}, { http: throwing });
    await expectCheckError(network.updater, 'network down');
  });

  it('bounds response sizes for the release API and asset downloads', async () => {
    const oversizedApi = await createHarness({}, {}, (routes) => {
      routes[API_URL] = {
        status: 200,
        body: new Uint8Array(MAX_RELEASE_JSON_BYTES + 1),
      };
    });
    await expectCheckError(oversizedApi.updater, '过大');

    const oversizedManifest = await createHarness({}, {}, (routes) => {
      routes[assetUrl('manifest.json', 'v1.1.0')] = {
        status: 200,
        body: new Uint8Array(MAX_ASSET_SIZES['manifest.json'] + 1),
      };
    });
    await expectCheckError(oversizedManifest.updater, '过大');
  });

  it('sends a generic User-Agent without personal information or credentials on metadata and assets', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const available = await checkAvailable(harness.updater);
    const applied = await harness.updater.apply(available.files, available.latestVersion);
    expect(applied.status).toBe('applied');

    expect(harness.http.calls.length).toBeGreaterThanOrEqual(4);
    for (const headers of harness.http.requestHeaders) {
      expect(getHeader(headers, 'User-Agent')).toBe('obsidian-git-sync');
      for (const [key, value] of Object.entries(headers ?? {})) {
        const lower = key.toLowerCase();
        expect(lower).not.toBe('authorization');
        expect(lower).not.toBe('cookie');
        expect(value.toLowerCase()).not.toContain('token');
        expect(value.toLowerCase()).not.toContain('password');
      }
    }

    expect(withDefaultHttpHeaders(undefined)).toEqual({ 'User-Agent': 'obsidian-git-sync' });
    expect(withDefaultHttpHeaders({ Accept: 'application/json' })).toEqual({
      Accept: 'application/json',
      'User-Agent': 'obsidian-git-sync',
    });
    expect(withDefaultHttpHeaders({ 'user-agent': 'custom-agent' })).toEqual({
      'user-agent': 'custom-agent',
    });
  });

  it('times out a stalled request', async () => {
    const hanging: HttpClient = {
      get: () => new Promise<HttpResponse>(() => undefined),
    };
    const harness = await createHarness({}, { http: hanging, requestTimeoutMs: 20 });
    await expectCheckError(harness.updater, '超时');
  });

  it('follows approved GitHub redirects and rejects unapproved redirect targets', async () => {
    const manifestRedirect = 'https://objects.githubusercontent.com/manifest-blob';
    const mainRedirect = 'https://release-assets.githubusercontent.com/main-blob';
    const approved = await createHarness({}, {}, (routes) => {
      const manifestRoute = routes[assetUrl('manifest.json', 'v1.1.0')];
      const mainRoute = routes[assetUrl('main.js', 'v1.1.0')];
      if (!manifestRoute || !mainRoute) {
        throw new Error('missing default routes');
      }
      routes[assetUrl('manifest.json', 'v1.1.0')] = {
        status: 302,
        headers: { location: manifestRedirect },
        body: new Uint8Array(),
      };
      routes[manifestRedirect] = { status: 200, body: manifestRoute.body };
      routes[assetUrl('main.js', 'v1.1.0')] = {
        status: 307,
        headers: { location: mainRedirect },
        body: new Uint8Array(),
      };
      routes[mainRedirect] = { status: 200, body: mainRoute.body };
    });

    const available = await checkAvailable(approved.updater);
    expect(approved.http.calls).toContain(manifestRedirect);
    expect(approved.http.calls).not.toContain(assetUrl('main.js', 'v1.1.0'));
    await writeOldInstall(approved.pluginDir, false);
    const applied = await approved.updater.apply(available.files, available.latestVersion);
    expect(applied.status).toBe('applied');
    expect(approved.http.calls).toContain(mainRedirect);
    expect(await readFile(path.join(approved.pluginDir, 'main.js'))).toEqual(
      Buffer.from(approved.release.files['main.js'] as Uint8Array),
    );

    const unapprovedTarget = 'https://evil.example/manifest.json';
    const rejected = await createHarness({}, {}, (routes) => {
      routes[assetUrl('manifest.json', 'v1.1.0')] = {
        status: 302,
        headers: { location: unapprovedTarget },
        body: new Uint8Array(),
      };
      routes[unapprovedTarget] = { status: 200, body: encode('{"malicious":true}') };
    });
    await expectCheckError(rejected.updater, '批准');
    expect(rejected.http.calls).not.toContain(unapprovedTarget);
  });
});

describe('ReleaseUpdater apply and recovery', () => {
  it('stages, verifies and installs files while preserving data.json and backing up old files', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, true);
    const available = await checkAvailable(harness.updater);

    const result = await harness.updater.apply(available.files, available.latestVersion);
    expect(result.status).toBe('applied');
    if (result.status !== 'applied') {
      throw new Error(`expected applied, got ${JSON.stringify(result)}`);
    }
    expect(result.restartRequired).toBe(true);
    expect(result.version).toBe('1.1.0');
    expect(result.files).toEqual(['main.js', 'styles.css', 'manifest.json']);

    const newMain = harness.release.files['main.js'] as Uint8Array;
    const newManifest = harness.release.files['manifest.json'] as Uint8Array;
    const newStyles = harness.release.files['styles.css'] as Uint8Array;
    expect(await readFile(path.join(harness.pluginDir, 'main.js'))).toEqual(Buffer.from(newMain));
    expect(await readFile(path.join(harness.pluginDir, 'manifest.json'))).toEqual(
      Buffer.from(newManifest),
    );
    expect(await readFile(path.join(harness.pluginDir, 'styles.css'))).toEqual(
      Buffer.from(newStyles),
    );
    expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
    expect(await readFile(path.join(harness.pluginDir, 'notes.txt'), 'utf8')).toBe(
      'unrelated file\n',
    );
    expect((await readdir(harness.pluginDir)).sort()).toEqual([
      '.obsidian-git-sync-backup',
      'data.json',
      'main.js',
      'manifest.json',
      'notes.txt',
      'styles.css',
    ]);
    expect(path.relative(harness.pluginDir, result.backupDir).startsWith('..')).toBe(false);

    expect(await readFile(path.join(result.backupDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
    expect(await readFile(path.join(result.backupDir, 'manifest.json'), 'utf8')).toBe(OLD_MANIFEST);
    expect(await readFile(path.join(result.backupDir, 'styles.css'), 'utf8')).toBe(OLD_STYLES);
    expect(await readFile(path.join(result.backupDir, 'data.json'), 'utf8').catch(() => 'absent')).toBe(
      'absent',
    );

    const parsedManifest = JSON.parse(
      await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(parsedManifest.version).toBe('1.1.0');
    expect(parsedManifest.id).toBe(PLUGIN_ID);
  });

  it('rolls back replaced and newly added files when install fails midway', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const available = await checkAvailable(harness.updater);

    const base: UpdateFs = nodeUpdateFs;
    const failingFs: UpdateFs = {
      ...base,
      async rename(oldPath, newPath) {
        if (newPath.endsWith(`${path.sep}manifest.json`)) {
          throw new Error('simulated manifest rename failure');
        }
        return base.rename(oldPath, newPath);
      },
    };
    const failingUpdater = new ReleaseUpdater({
      http: harness.http,
      fs: failingFs,
      pluginDir: harness.pluginDir,
      workRoot: harness.workRoot,
      pluginId: PLUGIN_ID,
      currentVersion: '0.1.0',
      obsidianVersion: '1.8.0',
      repository: REPOSITORY,
      now: () => new Date('2026-03-04T05:06:07.000Z'),
      randomId: () => 'failing',
    });

    const result = await failingUpdater.apply(available.files, available.latestVersion);
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') {
      throw new Error('expected failed apply');
    }
    expect(result.rolledBack).toBe(true);
    expect(result.message).toContain('回退');
    expect(result.message).toContain('simulated manifest rename failure');
    expect(result.backupDir).toBeTruthy();

    expect(await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8')).toBe(OLD_MANIFEST);
    expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
    expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
    expect(await readdir(harness.pluginDir)).not.toContain('styles.css');
    expect((await readdir(harness.pluginDir)).sort()).toEqual([
      '.obsidian-git-sync-backup',
      'data.json',
      'main.js',
      'manifest.json',
      'notes.txt',
    ]);
    expect(
      (await readdir(harness.pluginDir)).some((name) => name.includes('.update-')),
    ).toBe(false);

    const backupDir = result.backupDir as string;
    expect(path.relative(harness.pluginDir, backupDir).startsWith('..')).toBe(false);
    expect(await readFile(path.join(backupDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
    expect(await readFile(path.join(backupDir, 'manifest.json'), 'utf8')).toBe(OLD_MANIFEST);
    expect(await readFile(path.join(backupDir, 'data.json'), 'utf8').catch(() => 'absent')).toBe(
      'absent',
    );
  });

  it('refuses to write data.json or other non-plugin files', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const available = await checkAvailable(harness.updater);
    const evil = encode('{"syncOnSave":false,"pwned":true}');
    const files = [
      ...available.files,
      { name: 'data.json' as unknown as UpdateFileName, data: evil, sha256: sha256Hex(evil) },
    ];

    const result = await harness.updater.apply(files, available.latestVersion);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.message).toContain('不允许写入');
    }
    expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
    expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
    expect(await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8')).toBe(OLD_MANIFEST);
  });

  it('rejects tampered UpdateFile data before touching installed files', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const available = await checkAvailable(harness.updater);
    const tampered = available.files.map((file) =>
      file.name === 'main.js' ? { ...file, sha256: '0'.repeat(64) } : file,
    );
    const result = await harness.updater.apply(tampered, available.latestVersion);
    expect(result.status).toBe('failed');
    expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
  });

  it('recovers an interrupted install from the pending journal without touching data.json', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const version = '1.1.0';
    const installId = '20260304T050607000Z-interrupted';
    const backupDirName = `${version}-${installId}`;
    const backupRoot = path.join(harness.pluginDir, BACKUP_ROOT_NAME);
    const backupDir = path.join(backupRoot, backupDirName);
    await mkdir(backupDir, { recursive: true });
    await writeFile(path.join(backupDir, 'manifest.json'), OLD_MANIFEST);
    await writeFile(path.join(backupDir, 'main.js'), OLD_MAIN);
    const journal = {
      format: 1,
      pluginId: PLUGIN_ID,
      targetVersion: version,
      installId,
      backupDirName,
      files: [
        { name: 'manifest.json', existed: true, sha256: sha256Hex(encode(OLD_MANIFEST)) },
        { name: 'main.js', existed: true, sha256: sha256Hex(encode(OLD_MAIN)) },
        { name: 'styles.css', existed: false },
      ],
    };
    await writeFile(path.join(backupRoot, PENDING_INSTALL_JOURNAL), JSON.stringify(journal));

    // Simulate a process kill during install: new main/styles already written, manifest not yet.
    await writeFile(path.join(harness.pluginDir, 'main.js'), 'PARTIAL NEW MAIN\n');
    await writeFile(path.join(harness.pluginDir, 'styles.css'), 'PARTIAL NEW STYLES\n');
    await writeFile(
      path.join(harness.pluginDir, `.main.js.update-${installId}.tmp`),
      'PARTIAL TEMP\n',
    );

    const check = await harness.updater.check();
    expect(check.status).toBe('available');
    expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
    expect(await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8')).toBe(OLD_MANIFEST);
    expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
    expect(await readFile(path.join(harness.pluginDir, 'notes.txt'), 'utf8')).toBe(
      'unrelated file\n',
    );
    expect(await readFile(path.join(harness.pluginDir, 'styles.css')).catch(() => 'absent')).toBe(
      'absent',
    );
    expect(
      await readFile(path.join(harness.pluginDir, `.main.js.update-${installId}.tmp`)).catch(
        () => 'absent',
      ),
    ).toBe('absent');
    expect(
      await readFile(path.join(backupRoot, PENDING_INSTALL_JOURNAL)).catch(() => 'absent'),
    ).toBe('absent');
  });

  it('validates the staged manifest id, version and platform when apply is invoked directly', async () => {
    const mainBytes = encode('module.exports = { version: "1.1.0" };\n');
    const cases: Array<{ manifest: Record<string, unknown>; fragment: string }> = [
      {
        manifest: { id: 'someone-else', version: '1.1.0', isDesktopOnly: true },
        fragment: 'manifest.id',
      },
      {
        manifest: { id: PLUGIN_ID, version: '1.0.0', isDesktopOnly: true },
        fragment: 'manifest.version',
      },
      {
        manifest: { id: PLUGIN_ID, version: '1.1.0', isDesktopOnly: false },
        fragment: 'isDesktopOnly',
      },
    ];
    for (const testCase of cases) {
      const harness = await createHarness();
      await writeOldInstall(harness.pluginDir, false);
      await writeFile(path.join(harness.pluginDir, 'manifest.json'), OLD_MANIFEST);
      const manifestBytes = encode(
        JSON.stringify({
          name: 'Obsidian Git Sync (Desktop)',
          minAppVersion: '1.6.0',
          ...testCase.manifest,
        }),
      );
      const files = [
        { name: 'manifest.json' as const, data: manifestBytes, sha256: sha256Hex(manifestBytes) },
        { name: 'main.js' as const, data: mainBytes, sha256: sha256Hex(mainBytes) },
      ];
      const result = await harness.updater.apply(files, '1.1.0');
      expect(result.status).toBe('failed');
      if (result.status === 'failed') {
        expect(result.message).toContain(testCase.fragment);
      }
      expect(await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8')).toBe(
        OLD_MANIFEST,
      );
      expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe(OLD_MAIN);
      expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
    }

    const mobileHarness = await createHarness({}, { platform: 'mobile' });
    const mobile = await mobileHarness.updater.apply([], '1.1.0');
    expect(mobile.status).toBe('failed');
    if (mobile.status === 'failed') {
      expect(mobile.message).toContain('桌面平台');
    }
  });

  it('refuses to reapply or downgrade the version currently on disk', async () => {
    const harness = await createHarness();
    await writeOldInstall(harness.pluginDir, false);
    const onDiskManifest = JSON.stringify({
      id: PLUGIN_ID,
      name: 'Obsidian Git Sync (Desktop)',
      version: '1.1.0',
      minAppVersion: '1.6.0',
      description: 'installed',
      author: 'Kaze',
      isDesktopOnly: true,
    });
    await writeFile(path.join(harness.pluginDir, 'manifest.json'), onDiskManifest);
    await writeFile(path.join(harness.pluginDir, 'main.js'), 'INSTALLED MAIN\n');
    const available = await checkAvailable(harness.updater);

    const reapply = await harness.updater.apply(available.files, '1.1.0');
    expect(reapply.status).toBe('failed');
    if (reapply.status === 'failed') {
      expect(reapply.message).toContain('不高于');
    }
    const downgrade = await harness.updater.apply(available.files, '1.0.9');
    expect(downgrade.status).toBe('failed');
    if (downgrade.status === 'failed') {
      expect(downgrade.message).toContain('不高于');
    }
    expect(await readFile(path.join(harness.pluginDir, 'manifest.json'), 'utf8')).toBe(
      onDiskManifest,
    );
    expect(await readFile(path.join(harness.pluginDir, 'main.js'), 'utf8')).toBe('INSTALLED MAIN\n');
    expect(await readFile(path.join(harness.pluginDir, 'data.json'), 'utf8')).toBe(OLD_DATA);
  });
});
