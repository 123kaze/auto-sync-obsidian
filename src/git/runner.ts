import { execFile } from 'node:child_process';

export interface GitRunOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Data written to stdin before closing it (for NUL-delimited pathspec files). */
  input?: string;
}

export interface GitRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  launchError?: string;
}

export interface GitRunner {
  run(args: string[], options: GitRunOptions): Promise<GitRunResult>;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Runs Git with an argument vector and shell disabled.
 * Interactive terminal prompts are disabled; existing credential helpers and SSH agents
 * remain responsible for authentication.
 */
export class NodeGitRunner implements GitRunner {
  constructor(
    private readonly gitExecutable = 'git',
    private readonly baseEnv: NodeJS.ProcessEnv = {},
  ) {}

  run(args: string[], options: GitRunOptions): Promise<GitRunResult> {
    const executable = this.gitExecutable.trim() || 'git';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.baseEnv,
      ...options.env,
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      LC_ALL: 'C',
      LANG: 'C',
    };

    return new Promise<GitRunResult>((resolve) => {
      const child = execFile(
        executable,
        args,
        {
          cwd: options.cwd,
          env,
          encoding: 'utf8',
          maxBuffer: MAX_BUFFER_BYTES,
          timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          killSignal: 'SIGTERM',
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : '';
          const err = typeof stderr === 'string' ? stderr : '';
          if (!error) {
            resolve({ stdout: out, stderr: err, exitCode: 0, timedOut: false });
            return;
          }

          const errno = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: NodeJS.Signals | null;
            status?: number | null;
          };
          const code = errno.code;
          const launchError =
            typeof code === 'string' ? `${code}: ${error.message}` : undefined;
          const timedOut =
            Boolean(errno.killed) &&
            typeof code !== 'number' &&
            typeof code !== 'string';
          let exitCode = 1;
          if (typeof code === 'number') {
            exitCode = code;
          } else if (typeof errno.status === 'number') {
            exitCode = errno.status;
          } else if (launchError) {
            exitCode = 127;
          }
          resolve({
            stdout: out,
            stderr: err || (launchError ? '' : error.message),
            exitCode,
            timedOut,
            launchError,
          });
        },
      );
      if (options.input !== undefined) {
        child.stdin?.on('error', () => {
          // Ignore EPIPE when the process exits or fails to launch before reading stdin.
        });
        child.stdin?.end(options.input, 'utf8');
      }
    });
  }
}
