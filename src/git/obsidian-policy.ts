import { isObsidianPath } from './porcelain';

export const OBSIDIAN_CONFIG_DIR = '.obsidian';

/** Exact portable configuration files allowed when Obsidian settings sync is enabled. */
export const SYNCABLE_OBSIDIAN_FILES = [
  'app.json',
  'appearance.json',
  'hotkeys.json',
  'core-plugins.json',
  'graph.json',
  'bookmarks.json',
  'templates.json',
  'daily-notes.json',
  'types.json',
] as const;

export interface ObsidianSettingsSyncPolicy {
  syncObsidianSettings: boolean;
  configDir: string;
}

export interface ObsidianIndexEntryLike {
  path: string;
  mode: string;
}

export function resolveConfigDir(configDir: string | undefined): string {
  return configDir && configDir.length > 0 ? configDir : OBSIDIAN_CONFIG_DIR;
}

export function isCustomConfigDir(policy: ObsidianSettingsSyncPolicy): boolean {
  // A custom config directory is unsupported regardless of the sync toggle: otherwise it
  // would be treated as ordinary Vault content and synced as notes.
  return resolveConfigDir(policy.configDir) !== OBSIDIAN_CONFIG_DIR;
}

/** True only for an exact lowercase root `.obsidian/<whitelisted>.json` path. */
export function isSyncableObsidianPath(filePath: string): boolean {
  if (!filePath.startsWith(`${OBSIDIAN_CONFIG_DIR}/`)) {
    return false;
  }
  const relative = filePath.slice(OBSIDIAN_CONFIG_DIR.length + 1);
  return (SYNCABLE_OBSIDIAN_FILES as readonly string[]).includes(relative);
}

export function isAllowedSyncableIndexEntry(path: string, mode: string): boolean {
  return mode === '100644' && isSyncableObsidianPath(path);
}

/** Returns entries under a root `.obsidian` path that violate the active policy. */
export function disallowedObsidianEntries<T extends ObsidianIndexEntryLike>(
  entries: T[],
  syncObsidianSettings: boolean,
): T[] {
  return entries.filter((entry) => {
    if (!isObsidianPath(entry.path)) {
      return false;
    }
    if (!syncObsidianSettings) {
      return true;
    }
    return !isAllowedSyncableIndexEntry(entry.path, entry.mode);
  });
}
