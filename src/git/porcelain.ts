export interface PorcelainStatus {
  branchOid: string | null;
  branchHead: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Paths whose index entry differs from HEAD (user staged changes). */
  staged: string[];
  /** Tracked paths whose worktree content differs from the index. */
  unstaged: string[];
  /** Untracked, non-ignored paths. */
  untracked: string[];
  /** Unmerged paths (conflicts). */
  unmerged: string[];
  /** Original paths of rename/copy records, so staging also updates the old path. */
  renamedFrom: string[];
}

function applyXY(result: PorcelainStatus, xy: string, filePath: string): void {
  const x = xy[0] ?? '.';
  const y = xy[1] ?? '.';
  if (x !== '.') {
    result.staged.push(filePath);
  }
  if (y !== '.') {
    result.unstaged.push(filePath);
  }
}

/**
 * Parses `git status --porcelain=v2 --branch -z`.
 * Splitting on NUL keeps paths with spaces, newlines and Unicode intact.
 */
export function parsePorcelainV2Z(output: string): PorcelainStatus {
  const result: PorcelainStatus = {
    branchOid: null,
    branchHead: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    unmerged: [],
    renamedFrom: [],
  };

  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    if (token.startsWith('# ')) {
      const parts = token.split(' ');
      const key = parts[1];
      if (key === 'branch.oid') {
        const value = parts[2];
        result.branchOid = value && value !== '(initial)' ? value : null;
      } else if (key === 'branch.head') {
        const value = parts.slice(2).join(' ');
        result.branchHead = value && value !== '(detached)' ? value : null;
      } else if (key === 'branch.upstream') {
        result.upstream = parts.slice(2).join(' ') || null;
      } else if (key === 'branch.ab') {
        const aheadMatch = /^\+(\d+)$/.exec(parts[2] ?? '');
        const behindMatch = /^-(\d+)$/.exec(parts[3] ?? '');
        result.ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
        result.behind = behindMatch ? Number(behindMatch[1]) : 0;
      }
      continue;
    }

    const type = token[0];
    if (type === '1') {
      const parts = token.split(' ');
      applyXY(result, parts[1] ?? '..', parts.slice(8).join(' '));
    } else if (type === '2') {
      const parts = token.split(' ');
      const xy = parts[1] ?? '..';
      applyXY(result, xy, parts.slice(9).join(' '));
      // A rename/copy record is followed by the original path as its own NUL field.
      // Only an unstaged rename still tracks the old path in the index, so staging
      // must include it to record the deletion.
      const originalPath = tokens[i + 1];
      if (xy[0] === '.' && originalPath) {
        result.renamedFrom.push(originalPath);
      }
      i += 1;
    } else if (type === 'u') {
      const parts = token.split(' ');
      result.unmerged.push(parts.slice(10).join(' '));
    } else if (type === '?') {
      result.untracked.push(token.slice(2));
    }
    // `!` (ignored) records are not requested and are intentionally ignored.
  }

  return result;
}

export function splitNul(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

/** Case-insensitive pathspec matching the root `.obsidian` directory and anything inside it. */
export const OBSIDIAN_ROOT_PATHSPEC = ':(icase).obsidian';

/** True for the root `.obsidian` directory or anything inside it, in any letter case. */
export function isObsidianPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const firstSegment = normalized.split('/')[0] ?? '';
  return firstSegment.toLowerCase() === '.obsidian';
}
