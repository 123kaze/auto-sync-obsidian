export type GitErrorKind = 'launch' | 'timeout' | 'exit';

export interface GitErrorInit {
  kind: GitErrorKind;
  command: string;
  exitCode?: number;
  stderr?: string;
  stdout?: string;
}

export class GitError extends Error {
  readonly kind: GitErrorKind;
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;

  constructor(message: string, init: GitErrorInit) {
    super(message);
    this.name = 'GitError';
    this.kind = init.kind;
    this.command = init.command;
    this.exitCode = init.exitCode ?? -1;
    this.stderr = init.stderr ?? '';
    this.stdout = init.stdout ?? '';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Remove URL credentials and cap the size of Git output that may be shown in the UI.
 * Never log tokens, passwords or full authenticated URLs.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1***@')
    .replace(/(Authorization:\s*(?:Bearer|Basic)\s+)[^\s]+/gi, '$1***');
}

export function summarizeOutput(text: string, maxLength = 1200): string {
  const redacted = redactSecrets(text).replace(/\0/g, '').trim();
  if (redacted.length === 0) {
    return '';
  }
  const shortened = redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
  return shortened;
}
