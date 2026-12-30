export const DEFAULT_HTTP_USER_AGENT = 'obsidian-git-sync';

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface HttpGetOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

export interface HttpClient {
  get(
    url: string,
    headers?: Record<string, string>,
    options?: HttpGetOptions,
  ): Promise<HttpResponse>;
}

export interface UpdateFs {
  mkdir(target: string, options?: { recursive?: boolean }): Promise<void>;
  writeFile(target: string, data: Uint8Array): Promise<void>;
  readFile(target: string): Promise<Uint8Array>;
  copyFile(source: string, destination: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  unlink(target: string): Promise<void>;
  stat(target: string): Promise<{ isFile(): boolean }>;
  rm(target: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
}

export type UpdateFileName = 'manifest.json' | 'main.js' | 'styles.css';

export interface UpdateFile {
  name: UpdateFileName;
  /** Downloaded bytes for files already in memory; omitted for assets deferred to apply(). */
  data?: Uint8Array;
  /** Approved download URL for deferred assets returned by check(). */
  url?: string;
  /** Declared asset size in bytes for deferred assets. */
  size?: number;
  sha256: string;
}

export type UpdateCheckResult =
  | {
      status: 'up-to-date';
      currentVersion: string;
      latestVersion: string;
      message: string;
    }
  | {
      status: 'available';
      currentVersion: string;
      latestVersion: string;
      files: UpdateFile[];
      message: string;
    }
  | {
      status: 'error';
      message: string;
    };

export type UpdateApplyResult =
  | {
      status: 'applied';
      version: string;
      files: UpdateFileName[];
      restartRequired: true;
      backupDir: string;
      message: string;
    }
  | {
      status: 'failed';
      message: string;
      rolledBack: boolean;
      backupDir?: string;
    };
