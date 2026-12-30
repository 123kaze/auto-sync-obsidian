import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { nodeUpdateFs } from './node-fs';
import { compareVersions, isStableVersion, parseRepository, type ParsedRepository } from './semver';
import {
  DEFAULT_HTTP_USER_AGENT,
  type HttpClient,
  type HttpGetOptions,
  type HttpResponse,
  type UpdateApplyResult,
  type UpdateCheckResult,
  type UpdateFile,
  type UpdateFileName,
  type UpdateFs,
} from './types';

export const MAX_ASSET_SIZES: Record<UpdateFileName, number> = {
  'manifest.json': 64 * 1024,
  'main.js': 5 * 1024 * 1024,
  'styles.css': 1024 * 1024,
};

export const MAX_RELEASE_JSON_BYTES = 1024 * 1024;
export const MAX_REDIRECTS = 5;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const FIXED_FILE_NAMES: UpdateFileName[] = ['manifest.json', 'main.js', 'styles.css'];
const REQUIRED_FILE_NAMES: UpdateFileName[] = ['manifest.json', 'main.js'];
const DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/i;
const SHA256_PATTERN = /^[0-9a-f]{64}$/i;
const RELEASE_API_BASE = 'https://api.github.com/repos';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const API_REDIRECT_HOSTS = new Set(['api.github.com']);
const ASSET_REDIRECT_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
export const BACKUP_ROOT_NAME = '.obsidian-git-sync-backup';
export const PENDING_INSTALL_JOURNAL = 'pending-install.json';

export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpdateError';
  }
}

export interface ReleaseUpdaterOptions {
  http: HttpClient;
  pluginDir: string;
  workRoot: string;
  pluginId: string;
  currentVersion: string;
  obsidianVersion: string;
  repository: string;
  platform?: 'desktop' | 'mobile';
  fs?: UpdateFs;
  now?: () => Date;
  randomId?: () => string;
  requestTimeoutMs?: number;
}

interface RequestPolicy {
  label: string;
  maxBytes: number;
  allowedRedirectHosts: ReadonlySet<string>;
  allowRedirect?: (target: URL) => boolean;
}

interface ParsedRelease {
  version: string;
  assets: Array<Record<string, unknown>>;
}

interface ValidatedAsset {
  name: UpdateFileName;
  size: number;
  digest: string;
  url: string;
}

interface InstallRecord {
  file: UpdateFile;
  target: string;
  backupPath: string;
  tempPath: string;
  existed: boolean;
  backedUp: boolean;
  installed: boolean;
  backupSha256?: string;
}

interface PendingInstallFile {
  name: UpdateFileName;
  existed: boolean;
  sha256?: string;
}

interface PendingInstallJournal {
  format: 1;
  pluginId: string;
  targetVersion: string;
  installId: string;
  backupDirName: string;
  files: PendingInstallFile[];
}

export interface PendingInstallRecovery {
  status: 'none' | 'recovered' | 'failed';
  message: string;
  version?: string;
}

export function pendingInstallJournalPath(pluginDir: string): string {
  return path.join(pluginDir, BACKUP_ROOT_NAME, PENDING_INSTALL_JOURNAL);
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function parsePendingInstallJournal(
  raw: unknown,
  expectedPluginId?: string,
): PendingInstallJournal {
  if (!isRecord(raw) || raw.format !== 1) {
    throw new UpdateError('待恢复的安装日志格式无效。');
  }
  if (typeof raw.pluginId !== 'string' || raw.pluginId.length === 0) {
    throw new UpdateError('待恢复的安装日志缺少插件 ID。');
  }
  if (expectedPluginId !== undefined && raw.pluginId !== expectedPluginId) {
    throw new UpdateError('待恢复的安装日志插件 ID 与当前插件不一致。');
  }
  if (typeof raw.targetVersion !== 'string' || !isStableVersion(raw.targetVersion)) {
    throw new UpdateError('待恢复的安装日志版本无效。');
  }
  if (typeof raw.installId !== 'string' || !/^[0-9A-Za-z_-]+$/.test(raw.installId)) {
    throw new UpdateError('待恢复的安装日志标识无效。');
  }
  const expectedBackupName = `${raw.targetVersion}-${raw.installId}`;
  if (raw.backupDirName !== expectedBackupName) {
    throw new UpdateError('待恢复的安装日志备份目录无效。');
  }
  if (!Array.isArray(raw.files)) {
    throw new UpdateError('待恢复的安装日志缺少文件列表。');
  }
  const seen = new Set<UpdateFileName>();
  const files: PendingInstallFile[] = [];
  for (const entry of raw.files) {
    if (!isRecord(entry) || typeof entry.name !== 'string') {
      throw new UpdateError('待恢复的安装日志文件条目无效。');
    }
    if (!(FIXED_FILE_NAMES as string[]).includes(entry.name)) {
      throw new UpdateError(`待恢复的安装日志包含不允许的文件名：${entry.name}`);
    }
    const name = entry.name as UpdateFileName;
    if (seen.has(name)) {
      throw new UpdateError(`待恢复的安装日志文件重复：${name}`);
    }
    seen.add(name);
    if (typeof entry.existed !== 'boolean') {
      throw new UpdateError(`待恢复的安装日志文件状态无效：${name}`);
    }
    let sha256: string | undefined;
    if (entry.existed) {
      if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
        throw new UpdateError(`待恢复的安装日志备份摘要无效：${name}`);
      }
      sha256 = entry.sha256.toLowerCase();
    }
    files.push(sha256 ? { name, existed: entry.existed, sha256 } : { name, existed: entry.existed });
  }
  for (const required of REQUIRED_FILE_NAMES) {
    if (!seen.has(required)) {
      throw new UpdateError(`待恢复的安装日志缺少必需文件：${required}`);
    }
  }
  return {
    format: 1,
    pluginId: raw.pluginId,
    targetVersion: raw.targetVersion,
    installId: raw.installId,
    backupDirName: raw.backupDirName,
    files,
  };
}

/**
 * Recover a previously interrupted install using only fixed plugin file names and its
 * durable backup. data.json is never read, restored or removed.
 */
export async function recoverPendingInstall(
  pluginDir: string,
  fs: UpdateFs = nodeUpdateFs,
  expectedPluginId?: string,
): Promise<PendingInstallRecovery> {
  const journalPath = pendingInstallJournalPath(pluginDir);
  try {
    if (!(await fileExists(fs, journalPath))) {
      return { status: 'none', message: '没有待恢复的更新。' };
    }
    const journalBytes = await fs.readFile(journalPath);
    const journal = parsePendingInstallJournal(
      parseJsonObject(journalBytes, '待恢复的安装日志'),
      expectedPluginId,
    );
    const backupDir = path.join(pluginDir, BACKUP_ROOT_NAME, journal.backupDirName);
    const plan: Array<{ name: UpdateFileName; existed: boolean; backupPath?: string; sha256?: string }> =
      [];
    for (const entry of journal.files) {
      if (entry.existed) {
        const backupPath = path.join(backupDir, entry.name);
        if (!(await fileExists(fs, backupPath))) {
          throw new UpdateError(`缺少恢复所需的备份文件：${entry.name}`);
        }
        const backupBytes = await fs.readFile(backupPath);
        if (sha256Hex(backupBytes) !== entry.sha256) {
          throw new UpdateError(`恢复备份摘要校验失败：${entry.name}`);
        }
        plan.push({ ...entry, backupPath });
      } else {
        plan.push({ ...entry });
      }
    }

    for (const entry of plan) {
      const target = path.join(pluginDir, entry.name);
      if (entry.existed && entry.backupPath) {
        await fs.copyFile(entry.backupPath, target);
        const restored = await fs.readFile(target);
        if (sha256Hex(restored) !== entry.sha256) {
          throw new UpdateError(`恢复后文件校验失败：${entry.name}`);
        }
      } else {
        await unlinkIfExists(fs, target);
      }
      try {
        await unlinkIfExists(
          fs,
          path.join(pluginDir, `.${entry.name}.update-${journal.installId}.tmp`),
        );
      } catch {
        // Best-effort cleanup of temp files from the interrupted install.
      }
    }

    await unlinkIfExists(fs, journalPath);
    return {
      status: 'recovered',
      version: journal.targetVersion,
      message: `已从持久备份恢复未完成的插件更新（目标版本 ${journal.targetVersion}）。`,
    };
  } catch (error) {
    return { status: 'failed', message: errorMessage(error) };
  }
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function decodeUtf8(data: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new UpdateError(`${label} 不是有效的 UTF-8 文本。`);
  }
}

function parseJsonObject(data: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(data, label));
  } catch (error) {
    if (error instanceof UpdateError) {
      throw error;
    }
    throw new UpdateError(`${label} 不是有效的 JSON。`);
  }
  if (!isRecord(parsed)) {
    throw new UpdateError(`${label} 必须是 JSON 对象。`);
  }
  return parsed;
}

function parseRelease(raw: unknown): ParsedRelease {
  if (!isRecord(raw)) {
    throw new UpdateError('发布信息格式无效。');
  }
  if (raw.draft !== false || raw.prerelease !== false) {
    throw new UpdateError('只接受稳定的正式发布（非草稿、非预发布）。');
  }
  if (typeof raw.tag_name !== 'string') {
    throw new UpdateError('发布缺少 tag_name。');
  }
  const version = raw.tag_name.replace(/^[vV]/, '');
  if (!isStableVersion(version)) {
    throw new UpdateError(`发布标签不是稳定的 x.y.z 版本：${raw.tag_name}`);
  }
  if (!Array.isArray(raw.assets)) {
    throw new UpdateError('发布缺少资产列表。');
  }
  const assets: Array<Record<string, unknown>> = [];
  for (const entry of raw.assets) {
    if (!isRecord(entry) || typeof entry.name !== 'string') {
      throw new UpdateError('发布资产条目格式无效。');
    }
    assets.push(entry);
  }
  return { version, assets };
}

function validateReleaseManifest(
  manifest: Record<string, unknown>,
  expected: { pluginId: string; version: string; obsidianVersion: string },
): void {
  if (manifest.id !== expected.pluginId) {
    throw new UpdateError(
      `发布 manifest.id（${String(manifest.id)}）与当前插件 ID（${expected.pluginId}）不一致，已拒绝。`,
    );
  }
  if (manifest.version !== expected.version) {
    throw new UpdateError(
      `发布 manifest.version（${String(manifest.version)}）与发布标签版本（${expected.version}）不一致，已拒绝。`,
    );
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    throw new UpdateError('发布 manifest 缺少有效的 name，已拒绝。');
  }
  if (typeof manifest.minAppVersion !== 'string' || !isStableVersion(manifest.minAppVersion)) {
    throw new UpdateError('发布 manifest.minAppVersion 无效，已拒绝。');
  }
  if (compareVersions(manifest.minAppVersion, expected.obsidianVersion) > 0) {
    throw new UpdateError(
      `该更新需要 Obsidian ${manifest.minAppVersion} 或更高版本（当前 ${expected.obsidianVersion}），已拒绝。`,
    );
  }
  if (manifest.isDesktopOnly !== true) {
    throw new UpdateError(
      '发布 manifest 未声明 isDesktopOnly: true，不符合桌面专用插件要求，已拒绝。',
    );
  }
}

function validateAssetUrl(
  urlText: unknown,
  repo: ParsedRepository,
  name: UpdateFileName,
): string {
  if (typeof urlText !== 'string' || urlText.length === 0) {
    throw new UpdateError(`资产 ${name} 缺少下载地址。`);
  }
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw new UpdateError(`资产 ${name} 的下载地址无效。`);
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') {
    throw new UpdateError(`资产 ${name} 的下载地址不是受信任的 GitHub 发布地址。`);
  }
  if (url.username || url.password || (url.port !== '' && url.port !== '443')) {
    throw new UpdateError(`资产 ${name} 的下载地址包含不允许的认证或端口信息。`);
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    throw new UpdateError(`资产 ${name} 的下载地址路径无法解析。`);
  }
  const prefix = `/${repo.owner}/${repo.name}/releases/download/`.toLowerCase();
  if (!decodedPath.toLowerCase().startsWith(prefix)) {
    throw new UpdateError(`资产 ${name} 不属于已配置的发布仓库。`);
  }
  if (!decodedPath.endsWith(`/${name}`)) {
    throw new UpdateError(`资产 ${name} 的下载地址文件名不匹配。`);
  }
  return url.toString();
}

function validateAsset(
  entry: Record<string, unknown>,
  name: UpdateFileName,
  repo: ParsedRepository,
): ValidatedAsset {
  const size = entry.size;
  if (typeof size !== 'number' || !Number.isInteger(size) || size <= 0) {
    throw new UpdateError(`资产 ${name} 的大小无效。`);
  }
  const maxSize = MAX_ASSET_SIZES[name];
  if (size > maxSize) {
    throw new UpdateError(`资产 ${name} 大小 ${size} 字节超过上限 ${maxSize} 字节，已拒绝。`);
  }
  if (typeof entry.digest !== 'string') {
    throw new UpdateError(`资产 ${name} 缺少 SHA-256 摘要（release asset digest），已拒绝。`);
  }
  const digestMatch = DIGEST_PATTERN.exec(entry.digest);
  if (!digestMatch) {
    throw new UpdateError(`资产 ${name} 的摘要格式无效（需要 sha256:<64位十六进制>）。`);
  }
  const url = validateAssetUrl(entry.browser_download_url, repo, name);
  return { name, size, digest: digestMatch[1].toLowerCase(), url };
}

async function fileExists(fs: UpdateFs, target: string): Promise<boolean> {
  try {
    const info = await fs.stat(target);
    return info.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false;
    }
    throw error;
  }
}

async function unlinkIfExists(fs: UpdateFs, target: string): Promise<void> {
  try {
    await fs.unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }
}

function installRank(name: UpdateFileName): number {
  // manifest.json is installed last so the declared version changes only after code is in place.
  if (name === 'main.js') {
    return 0;
  }
  if (name === 'styles.css') {
    return 1;
  }
  return 2;
}

/**
 * Checks a separately configured, trusted public GitHub release repository and applies
 * stable releases after verifying version, manifest id/platform/minAppVersion, asset
 * size and SHA-256 digest. Only manifest.json, main.js and optional styles.css are ever
 * written; data.json is never touched.
 */
export class ReleaseUpdater {
  private readonly http: HttpClient;
  private readonly fs: UpdateFs;
  private readonly pluginDir: string;
  private readonly workRoot: string;
  private readonly pluginId: string;
  private readonly currentVersion: string;
  private readonly obsidianVersion: string;
  private readonly repository: string;
  private readonly platform: 'desktop' | 'mobile';
  private readonly now: () => Date;
  private readonly randomId: () => string;
  private readonly requestTimeoutMs: number;

  constructor(options: ReleaseUpdaterOptions) {
    this.http = options.http;
    this.fs = options.fs ?? nodeUpdateFs;
    this.pluginDir = options.pluginDir;
    this.workRoot = options.workRoot;
    this.pluginId = options.pluginId;
    this.currentVersion = options.currentVersion;
    this.obsidianVersion = options.obsidianVersion;
    this.repository = options.repository;
    this.platform = options.platform ?? 'desktop';
    this.now = options.now ?? (() => new Date());
    this.randomId = options.randomId ?? (() => randomBytes(6).toString('hex'));
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async requestOnce(
    url: string,
    headers: Record<string, string> | undefined,
    maxBytes: number,
    label: string,
  ): Promise<HttpResponse> {
    const timeoutMs = this.requestTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const requestOptions: HttpGetOptions = { timeoutMs, maxBytes };
      const response = await Promise.race([
        this.http.get(url, headers, requestOptions),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new UpdateError(`${label} 请求超时（${timeoutMs} 毫秒）。`)),
            timeoutMs,
          );
        }),
      ]);
      if (response.body.byteLength > maxBytes) {
        throw new UpdateError(`${label} 响应过大（超过 ${maxBytes} 字节上限）。`);
      }
      return response;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private assertApprovedRedirect(target: URL, policy: RequestPolicy): void {
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      (target.port !== '' && target.port !== '443')
    ) {
      throw new UpdateError(`${policy.label} 的重定向地址包含不允许的协议、认证或端口。`);
    }
    if (!policy.allowedRedirectHosts.has(target.hostname.toLowerCase())) {
      throw new UpdateError(
        `${policy.label} 的重定向目标主机未经批准：${target.hostname}。`,
      );
    }
    if (policy.allowRedirect && !policy.allowRedirect(target)) {
      throw new UpdateError(`${policy.label} 的重定向目标地址未经批准。`);
    }
  }

  private async fetchWithPolicy(
    initialUrl: string,
    headers: Record<string, string> | undefined,
    policy: RequestPolicy,
  ): Promise<HttpResponse> {
    let currentUrl = initialUrl;
    const visited = new Set<string>();
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      if (visited.has(currentUrl)) {
        throw new UpdateError(`${policy.label} 发生重定向循环。`);
      }
      visited.add(currentUrl);
      const response = await this.requestOnce(currentUrl, headers, policy.maxBytes, policy.label);
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      if (redirects === MAX_REDIRECTS) {
        throw new UpdateError(
          `${policy.label} 重定向次数过多（上限 ${MAX_REDIRECTS} 次）。`,
        );
      }
      const location = headerValue(response.headers ?? {}, 'location');
      if (!location) {
        throw new UpdateError(`${policy.label} 重定向缺少 Location。`);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new UpdateError(`${policy.label} 重定向地址无效。`);
      }
      this.assertApprovedRedirect(nextUrl, policy);
      currentUrl = nextUrl.href;
    }
    throw new UpdateError(`${policy.label} 重定向次数过多（上限 ${MAX_REDIRECTS} 次）。`);
  }

  async recoverPendingInstall(): Promise<PendingInstallRecovery> {
    return recoverPendingInstall(this.pluginDir, this.fs, this.pluginId);
  }

  async check(): Promise<UpdateCheckResult> {
    try {
      return await this.checkInternal();
    } catch (error) {
      return { status: 'error', message: `检查更新失败：${errorMessage(error)}` };
    }
  }

  private async checkInternal(): Promise<UpdateCheckResult> {
    if (this.platform !== 'desktop') {
      throw new UpdateError('插件更新仅支持桌面平台。');
    }
    const recovery = await this.recoverPendingInstall();
    if (recovery.status === 'failed') {
      throw new UpdateError(`无法恢复未完成的更新：${recovery.message}`);
    }
    const repo = parseRepository(this.repository);
    if (!isStableVersion(this.currentVersion)) {
      throw new UpdateError(`当前插件版本格式无效：${this.currentVersion}`);
    }
    if (!isStableVersion(this.obsidianVersion)) {
      throw new UpdateError(`当前 Obsidian 版本格式无效：${this.obsidianVersion}`);
    }

    const releaseUrl = `${RELEASE_API_BASE}/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/releases/latest`;
    const response = await this.fetchWithPolicy(
      releaseUrl,
      {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': DEFAULT_HTTP_USER_AGENT,
      },
      {
        label: '发布信息',
        maxBytes: MAX_RELEASE_JSON_BYTES,
        allowedRedirectHosts: API_REDIRECT_HOSTS,
      },
    );
    if (response.status !== 200) {
      throw new UpdateError(`读取发布信息失败（HTTP ${response.status}）。`);
    }
    const release = parseRelease(parseJsonObject(response.body, 'GitHub 发布信息'));

    if (compareVersions(release.version, this.currentVersion) <= 0) {
      return {
        status: 'up-to-date',
        currentVersion: this.currentVersion,
        latestVersion: release.version,
        message: `当前已是最新版本（${this.currentVersion}）。`,
      };
    }

    const assets = new Map<UpdateFileName, Record<string, unknown>>();
    for (const entry of release.assets) {
      const name = entry.name;
      if (typeof name !== 'string') {
        continue;
      }
      if (!(FIXED_FILE_NAMES as string[]).includes(name)) {
        continue;
      }
      const fileName = name as UpdateFileName;
      if (assets.has(fileName)) {
        throw new UpdateError(`发布包含重复的资产 ${fileName}，已拒绝。`);
      }
      assets.set(fileName, entry);
    }

    const manifestEntry = assets.get('manifest.json');
    if (!manifestEntry) {
      throw new UpdateError('发布缺少固定的 manifest.json 资产。');
    }
    const manifestAsset = validateAsset(manifestEntry, 'manifest.json', repo);
    const manifestBytes = await this.downloadAssetBytes(manifestAsset, repo);
    const manifest = parseJsonObject(manifestBytes, '发布 manifest.json');
    validateReleaseManifest(manifest, {
      pluginId: this.pluginId,
      version: release.version,
      obsidianVersion: this.obsidianVersion,
    });

    const mainEntry = assets.get('main.js');
    if (!mainEntry) {
      throw new UpdateError('发布缺少固定的 main.js 资产。');
    }
    const mainAsset = validateAsset(mainEntry, 'main.js', repo);

    const files: UpdateFile[] = [
      {
        name: 'manifest.json',
        data: manifestBytes,
        sha256: sha256Hex(manifestBytes),
        size: manifestBytes.byteLength,
        url: manifestAsset.url,
      },
      { name: 'main.js', sha256: mainAsset.digest, size: mainAsset.size, url: mainAsset.url },
    ];

    const stylesEntry = assets.get('styles.css');
    if (stylesEntry) {
      const stylesAsset = validateAsset(stylesEntry, 'styles.css', repo);
      files.push({
        name: 'styles.css',
        sha256: stylesAsset.digest,
        size: stylesAsset.size,
        url: stylesAsset.url,
      });
    }

    // Check-only result: main.js and styles.css are validated by metadata but not downloaded.
    return {
      status: 'available',
      currentVersion: this.currentVersion,
      latestVersion: release.version,
      files,
      message: `发现新版本 ${release.version}（当前 ${this.currentVersion}）。`,
    };
  }

  private async downloadAssetBytes(
    asset: ValidatedAsset,
    repo: ParsedRepository,
  ): Promise<Uint8Array> {
    const releasePrefix = `/${repo.owner}/${repo.name}/releases/download/`.toLowerCase();
    const response = await this.fetchWithPolicy(
      asset.url,
      { Accept: 'application/octet-stream', 'User-Agent': DEFAULT_HTTP_USER_AGENT },
      {
        label: `资产 ${asset.name}`,
        maxBytes: MAX_ASSET_SIZES[asset.name],
        allowedRedirectHosts: ASSET_REDIRECT_HOSTS,
        allowRedirect: (target) => {
          const host = target.hostname.toLowerCase();
          if (host === 'github.com') {
            return target.pathname.toLowerCase().startsWith(releasePrefix);
          }
          return ASSET_REDIRECT_HOSTS.has(host);
        },
      },
    );
    if (response.status !== 200) {
      throw new UpdateError(`下载资产 ${asset.name} 失败（HTTP ${response.status}）。`);
    }
    if (response.body.byteLength !== asset.size) {
      throw new UpdateError(
        `资产 ${asset.name} 大小不匹配：声明 ${asset.size} 字节，实际 ${response.body.byteLength} 字节。`,
      );
    }
    const actualDigest = sha256Hex(response.body);
    if (actualDigest !== asset.digest) {
      throw new UpdateError(`资产 ${asset.name} 的 SHA-256 摘要不匹配，已拒绝。`);
    }
    return new Uint8Array(response.body);
  }

  private async downloadDeferredFile(
    file: UpdateFile,
    repo: ParsedRepository,
  ): Promise<Uint8Array> {
    if (typeof file.url !== 'string' || typeof file.size !== 'number') {
      throw new UpdateError(`更新文件缺少下载信息：${file.name}`);
    }
    const asset: ValidatedAsset = {
      name: file.name,
      size: file.size,
      digest: file.sha256.toLowerCase(),
      url: validateAssetUrl(file.url, repo, file.name),
    };
    return this.downloadAssetBytes(asset, repo);
  }

  private async installedManifestVersion(): Promise<string | null> {
    const manifestPath = path.join(this.pluginDir, 'manifest.json');
    if (!(await fileExists(this.fs, manifestPath))) {
      return null;
    }
    const manifest = parseJsonObject(await this.fs.readFile(manifestPath), '已安装 manifest.json');
    if (typeof manifest.version !== 'string' || !isStableVersion(manifest.version)) {
      throw new UpdateError('当前已安装插件的 manifest.json 版本无效，已拒绝更新。');
    }
    return manifest.version;
  }

  async apply(files: UpdateFile[], version: string): Promise<UpdateApplyResult> {
    const recovery = await this.recoverPendingInstall();
    if (recovery.status === 'failed') {
      return {
        status: 'failed',
        rolledBack: false,
        message: `无法恢复未完成的更新：${recovery.message}`,
      };
    }
    const records: InstallRecord[] = [];
    let stagingDir: string | undefined;
    let backupDir: string | undefined;
    let journalPath: string | undefined;
    let journalWritten = false;

    try {
      if (this.platform !== 'desktop') {
        throw new UpdateError('插件更新仅支持桌面平台。');
      }
      if (!isStableVersion(version)) {
        throw new UpdateError(`版本号无效：${version}`);
      }
      const installedVersion = await this.installedManifestVersion();
      if (installedVersion !== null && compareVersions(version, installedVersion) <= 0) {
        throw new UpdateError(
          `目标版本 ${version} 不高于当前已安装版本 ${installedVersion}，已拒绝重复应用或降级。`,
        );
      }
      const stamp = this.now().toISOString().replace(/[^0-9A-Za-z]/g, '');
      const id = `${stamp}-${this.randomId()}`;
      const stagingDirPath = path.join(this.workRoot, 'staging', id);
      stagingDir = stagingDirPath;
      // Durable backup beside the installed plugin files, outside temporary directories.
      const backupDirPath = path.join(this.pluginDir, BACKUP_ROOT_NAME, `${version}-${id}`);
      backupDir = backupDirPath;
      const repo = parseRepository(this.repository);

      const seen = new Set<UpdateFileName>();
      for (const file of files) {
        if (!(FIXED_FILE_NAMES as string[]).includes(file.name)) {
          throw new UpdateError(`不允许写入插件文件：${String(file.name)}`);
        }
        if (seen.has(file.name)) {
          throw new UpdateError(`更新文件重复：${file.name}`);
        }
        seen.add(file.name);
        if (file.data !== undefined) {
          if (file.data.byteLength === 0 || file.data.byteLength > MAX_ASSET_SIZES[file.name]) {
            throw new UpdateError(`更新文件大小无效：${file.name}`);
          }
          if (sha256Hex(file.data) !== file.sha256) {
            throw new UpdateError(`更新文件摘要校验失败：${file.name}`);
          }
        } else {
          if (typeof file.sha256 !== 'string' || !SHA256_PATTERN.test(file.sha256)) {
            throw new UpdateError(`更新文件摘要校验失败：${file.name}`);
          }
          if (
            typeof file.size !== 'number' ||
            !Number.isInteger(file.size) ||
            file.size <= 0 ||
            file.size > MAX_ASSET_SIZES[file.name]
          ) {
            throw new UpdateError(`更新文件大小无效：${file.name}`);
          }
          if (typeof file.url !== 'string') {
            throw new UpdateError(`更新文件缺少下载地址：${file.name}`);
          }
          validateAssetUrl(file.url, repo, file.name);
        }
      }
      for (const required of REQUIRED_FILE_NAMES) {
        if (!seen.has(required)) {
          throw new UpdateError(`更新缺少必需文件：${required}`);
        }
      }

      await this.fs.mkdir(stagingDirPath, { recursive: true });
      for (const file of files) {
        // Download deferred assets only when applying, never during a check-only run.
        const bytes = file.data ?? (await this.downloadDeferredFile(file, repo));
        const stagedPath = path.join(stagingDirPath, file.name);
        await this.fs.writeFile(stagedPath, bytes);
        const stagedBytes = await this.fs.readFile(stagedPath);
        if (sha256Hex(stagedBytes) !== file.sha256) {
          throw new UpdateError(`暂存文件校验失败：${file.name}`);
        }
        if (file.name === 'manifest.json') {
          const stagedManifest = parseJsonObject(stagedBytes, '更新 manifest.json');
          validateReleaseManifest(stagedManifest, {
            pluginId: this.pluginId,
            version,
            obsidianVersion: this.obsidianVersion,
          });
        }
      }

      await this.fs.mkdir(backupDirPath, { recursive: true });
      await this.fs.mkdir(this.pluginDir, { recursive: true });

      for (const file of files) {
        const target = path.join(this.pluginDir, file.name);
        const backupPath = path.join(backupDirPath, file.name);
        const record: InstallRecord = {
          file,
          target,
          backupPath,
          tempPath: path.join(this.pluginDir, `.${file.name}.update-${id}.tmp`),
          existed: false,
          backedUp: false,
          installed: false,
        };
        records.push(record);
        record.existed = await fileExists(this.fs, target);
        if (record.existed) {
          await this.fs.copyFile(target, backupPath);
          const [originalBytes, backupBytes] = await Promise.all([
            this.fs.readFile(target),
            this.fs.readFile(backupPath),
          ]);
          if (!bytesEqual(originalBytes, backupBytes)) {
            throw new UpdateError(`备份校验失败：${file.name}`);
          }
          record.backupSha256 = sha256Hex(backupBytes);
          record.backedUp = true;
        }
      }

      journalPath = pendingInstallJournalPath(this.pluginDir);
      const journal: PendingInstallJournal = {
        format: 1,
        pluginId: this.pluginId,
        targetVersion: version,
        installId: id,
        backupDirName: `${version}-${id}`,
        files: records.map((record) =>
          record.existed
            ? {
                name: record.file.name,
                existed: true,
                sha256: record.backupSha256 as string,
              }
            : { name: record.file.name, existed: false },
        ),
      };
      journalWritten = true;
      await this.fs.writeFile(journalPath, encodeUtf8(JSON.stringify(journal)));
      const journalBytes = await this.fs.readFile(journalPath);
      parsePendingInstallJournal(parseJsonObject(journalBytes, '待恢复的安装日志'), this.pluginId);

      const ordered = [...records].sort(
        (a, b) => installRank(a.file.name) - installRank(b.file.name),
      );
      for (const record of ordered) {
        await this.fs.copyFile(path.join(stagingDirPath, record.file.name), record.tempPath);
        await this.fs.rename(record.tempPath, record.target);
        record.installed = true;
        const written = await this.fs.readFile(record.target);
        if (sha256Hex(written) !== record.file.sha256) {
          throw new UpdateError(`安装后校验失败：${record.file.name}`);
        }
      }

      await unlinkIfExists(this.fs, journalPath);
      journalWritten = false;
      await this.fs.rm(stagingDirPath, { recursive: true, force: true }).catch(() => undefined);

      return {
        status: 'applied',
        version,
        files: ordered.map((record) => record.file.name),
        restartRequired: true,
        backupDir: backupDirPath,
        message: `已安装版本 ${version}，请重启 Obsidian 使新插件生效。备份位于：${backupDirPath}`,
      };
    } catch (error) {
      let rolledBack = true;
      const rollbackProblems: string[] = [];
      for (const record of records) {
        try {
          await unlinkIfExists(this.fs, record.tempPath);
        } catch (cleanupError) {
          rolledBack = false;
          rollbackProblems.push(`${record.file.name} 临时文件清理失败：${errorMessage(cleanupError)}`);
        }
        try {
          if (record.existed) {
            if (record.backedUp) {
              await this.fs.copyFile(record.backupPath, record.target);
            }
          } else if (record.installed) {
            await unlinkIfExists(this.fs, record.target);
          }
        } catch (rollbackError) {
          rolledBack = false;
          rollbackProblems.push(`${record.file.name} 回退失败：${errorMessage(rollbackError)}`);
        }
      }
      if (stagingDir) {
        await this.fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
      if (rolledBack && journalWritten && journalPath) {
        try {
          await unlinkIfExists(this.fs, journalPath);
          journalWritten = false;
        } catch (cleanupError) {
          rolledBack = false;
          rollbackProblems.push(`安装日志清理失败：${errorMessage(cleanupError)}`);
        }
      }

      const reason = errorMessage(error);
      const backupInfo = backupDir ? { backupDir } : {};
      if (rolledBack) {
        return {
          status: 'failed',
          rolledBack: true,
          ...backupInfo,
          message: `安装更新失败，已回退到原插件文件：${reason}`,
        };
      }
      const restoreHint = backupDir
        ? `请从备份目录手动恢复：${backupDir}`
        : '备份目录尚未创建，请检查插件目录。';
      return {
        status: 'failed',
        rolledBack: false,
        ...backupInfo,
        message:
          `安装更新失败，且自动回退未完全成功：${reason}；${rollbackProblems.join('；')}。` +
          restoreHint,
      };
    }
  }
}
