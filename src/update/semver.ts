const STABLE_VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const REPOSITORY = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface ParsedRepository {
  owner: string;
  name: string;
  slug: string;
}

export function isStableVersion(value: string): boolean {
  return STABLE_VERSION.test(value);
}

function parseStable(value: string): [number, number, number] {
  const match = STABLE_VERSION.exec(value);
  if (!match) {
    throw new Error(`无效的稳定版本号：${value}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compares strict x.y.z versions; returns -1, 0 or 1. */
export function compareVersions(left: string, right: string): number {
  const a = parseStable(left);
  const b = parseStable(right);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) {
      return -1;
    }
    if (a[i] > b[i]) {
      return 1;
    }
  }
  return 0;
}

/** Accepts owner/repo only; rejects URLs, whitespace and path traversal. */
export function parseRepository(input: string): ParsedRepository {
  const text = input.trim();
  const match = REPOSITORY.exec(text);
  if (!match) {
    throw new Error('更新仓库格式无效，应为 owner/repo（不要填写 URL 或示例仓库）。');
  }
  const owner = match[1];
  const name = match[2];
  if (owner === '.' || owner === '..' || name === '.' || name === '..') {
    throw new Error('更新仓库名称无效。');
  }
  return { owner, name, slug: `${owner}/${name}` };
}
