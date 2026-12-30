export interface PluginSettings {
  /** Empty means use `git` from PATH. Otherwise an explicit executable path. */
  gitPath: string;
  syncOnStartup: boolean;
  /** 0 disables the timer. Default 10 minutes. */
  syncIntervalMinutes: number;
  syncOnSave: boolean;
  syncOnSwitch: boolean;
  /** Default-on: sync on-disk note/attachment changes after a 5s trailing debounce. */
  syncOnFileChange: boolean;
  /** Default-on: one shot after 60s of Obsidian inactivity following trusted input. */
  syncOnInactivity: boolean;
  /** Opt-in: sync only the exact portable root .obsidian JSON whitelist (default off). */
  syncObsidianSettings: boolean;
  /** Separate trusted public GitHub release repository, formatted as owner/repo. */
  updateRepository: string;
  checkUpdatesOnStartup: boolean;
  /** Opt-in: automatically download, verify and apply a newer release on startup. */
  autoUpdate: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  gitPath: '',
  syncOnStartup: true,
  syncIntervalMinutes: 10,
  syncOnSave: false,
  syncOnSwitch: false,
  syncOnFileChange: true,
  syncOnInactivity: true,
  syncObsidianSettings: false,
  updateRepository: '',
  checkUpdatesOnStartup: true,
  autoUpdate: false,
};

export const MAX_INTERVAL_MINUTES = 10_080;

function normalizeRepository(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  let text = value.trim();
  const httpsPrefix = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
  const match = httpsPrefix.exec(text);
  if (match) {
    text = match[1];
  }
  return text;
}

export function sanitizeSettings(raw: unknown): PluginSettings {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const intervalRaw = input.syncIntervalMinutes;
  let interval = DEFAULT_SETTINGS.syncIntervalMinutes;
  if (typeof intervalRaw === 'number' && Number.isFinite(intervalRaw)) {
    interval = Math.min(MAX_INTERVAL_MINUTES, Math.max(0, Math.round(intervalRaw)));
  }
  // Legacy data may explicitly disable old save-triggered sync without the new field.
  const legacySaveDisabled =
    typeof input.syncOnFileChange !== 'boolean' && input.syncOnSave === false;
  const defaultFileChange = legacySaveDisabled ? false : DEFAULT_SETTINGS.syncOnFileChange;

  return {
    gitPath: typeof input.gitPath === 'string' ? input.gitPath.trim() : DEFAULT_SETTINGS.gitPath,
    syncOnStartup:
      typeof input.syncOnStartup === 'boolean'
        ? input.syncOnStartup
        : DEFAULT_SETTINGS.syncOnStartup,
    syncIntervalMinutes: interval,
    syncOnSave:
      typeof input.syncOnSave === 'boolean' ? input.syncOnSave : DEFAULT_SETTINGS.syncOnSave,
    syncOnSwitch:
      typeof input.syncOnSwitch === 'boolean' ? input.syncOnSwitch : DEFAULT_SETTINGS.syncOnSwitch,
    syncOnFileChange:
      typeof input.syncOnFileChange === 'boolean'
        ? input.syncOnFileChange
        : defaultFileChange,
    syncOnInactivity:
      typeof input.syncOnInactivity === 'boolean'
        ? input.syncOnInactivity
        : DEFAULT_SETTINGS.syncOnInactivity,
    syncObsidianSettings:
      typeof input.syncObsidianSettings === 'boolean'
        ? input.syncObsidianSettings
        : DEFAULT_SETTINGS.syncObsidianSettings,
    updateRepository: normalizeRepository(input.updateRepository),
    checkUpdatesOnStartup:
      typeof input.checkUpdatesOnStartup === 'boolean'
        ? input.checkUpdatesOnStartup
        : DEFAULT_SETTINGS.checkUpdatesOnStartup,
    autoUpdate:
      typeof input.autoUpdate === 'boolean' ? input.autoUpdate : DEFAULT_SETTINGS.autoUpdate,
  };
}

export function triggerSettingsView(settings: PluginSettings) {
  return {
    syncOnStartup: settings.syncOnStartup,
    syncIntervalMinutes: settings.syncIntervalMinutes,
    syncOnSave: settings.syncOnSave,
    syncOnSwitch: settings.syncOnSwitch,
    syncOnFileChange: settings.syncOnFileChange,
    syncOnInactivity: settings.syncOnInactivity,
  };
}
