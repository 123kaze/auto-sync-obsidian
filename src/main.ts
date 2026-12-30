import os from 'node:os';
import path from 'node:path';
import {
  FileSystemAdapter,
  MarkdownView,
  Notice,
  Platform,
  Plugin,
  TFile,
  apiVersion,
} from 'obsidian';
import { SyncCoordinator } from './core/coordinator';
import { outcomeSignature, type SyncOutcome, type TriggerSource } from './core/outcome';
import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
  triggerSettingsView,
  type PluginSettings,
} from './core/settings';
import {
  SyncStatusTracker,
  formatStatusBar,
  formatStatusDetails,
} from './core/sync-status';
import { TriggerManager, systemTimers } from './core/triggers';
import { ConflictDetailModal } from './conflict-modal';
import { NodeGitRunner } from './git/runner';
import { GitSyncService } from './git/sync';
import { GitSyncSettingTab } from './settings-tab';
import { obsidianHttpClient } from './update/obsidian-http';
import { ReleaseUpdater, recoverPendingInstall } from './update/release-updater';

type UpdateFlowMode = 'startup' | 'manual-check' | 'manual-apply';

function readPersistedLastSuccess(data: unknown): string | null {
  if (!data || typeof data !== 'object') {
    return null;
  }
  const value = (data as Record<string, unknown>).lastSuccessAt;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export default class GitSyncPlugin extends Plugin {
  override settings: PluginSettings = { ...DEFAULT_SETTINGS };
  readonly status = new SyncStatusTracker();
  service!: GitSyncService;
  coordinator!: SyncCoordinator;
  triggers!: TriggerManager;

  private statusBarEl: HTMLElement | null = null;
  private lastActiveMarkdownFile: TFile | null = null;
  private updateBusy = false;
  private lastNotifiedSignature: string | null = null;
  private unconfiguredUpdateNoticeShown = false;
  private desktop = true;
  private persistedLastSuccessAt: string | null = null;
  private settingsWriteChain: Promise<void> = Promise.resolve();

  override async onload(): Promise<void> {
    await this.loadSettings();
    this.desktop = Platform.isDesktopApp;
    this.addSettingTab(new GitSyncSettingTab(this.app, this));

    if (!this.desktop) {
      new Notice('Obsidian Git Sync 仅支持桌面版 Obsidian。');
      return;
    }

    await this.recoverPendingUpdateOnStartup();

    try {
      this.service = this.createSyncService();
    } catch (error) {
      new Notice(
        `无法初始化 Git 同步：${error instanceof Error ? error.message : String(error)}`,
        10000,
      );
      return;
    }
    this.coordinator = new SyncCoordinator((source) => this.performSync(source), {
      onChange: (running) => {
        this.triggers?.setSyncInProgress(running);
        this.renderStatusBar();
      },
    });
    this.triggers = new TriggerManager(
      this.coordinator,
      () => triggerSettingsView(this.settings),
      {
        timers: systemTimers,
        hasDirtyChanges: () => this.service.hasPendingWorktreeChanges(),
      },
    );

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('obsidian-git-sync-status');
    this.registerDomEvent(this.statusBarEl, 'click', () => this.triggerManualSync());
    this.renderStatusBar();

    this.addCommand({
      id: 'sync-now',
      name: '立即同步 Git',
      callback: () => this.triggerManualSync(),
    });
    this.addCommand({
      id: 'show-status',
      name: '显示 Git 同步状态',
      callback: () => {
        void this.showStatus();
      },
    });
    this.addCommand({
      id: 'show-conflict-details',
      name: '查看 Git 冲突详情',
      callback: () => {
        void this.openConflictDetails();
      },
    });
    this.addCommand({
      id: 'check-updates',
      name: '检查插件更新',
      callback: () => this.checkUpdatesManually(),
    });
    this.addCommand({
      id: 'apply-update',
      name: '检查并应用插件更新',
      callback: () => this.applyUpdateManually(),
    });

    this.registerVaultEvents();
    this.registerWorkspaceEvents();

    this.app.workspace.onLayoutReady(() => {
      if (!this.desktop || this.coordinator.disposed) {
        return;
      }
      this.triggers.start();
      void this.refreshConflictDetailsFromGit();
      void this.runUpdateFlow('startup');
    });
  }

  override onunload(): void {
    // Cancel pending timers and listeners only; an already started Git process is left running.
    this.triggers?.dispose();
    this.coordinator?.dispose();
  }

  async loadSettings(): Promise<void> {
    const data: unknown = await this.loadData();
    this.settings = sanitizeSettings(data);
    this.persistedLastSuccessAt = readPersistedLastSuccess(data);
    this.status.restoreLastSuccess(this.persistedLastSuccessAt);
  }

  /**
   * Serialize data.json writes so settings changes and persisted sync status cannot
   * overwrite each other when they happen close together.
   */
  private writePersistedData(): Promise<void> {
    const snapshot = {
      ...this.settings,
      lastSuccessAt: this.persistedLastSuccessAt,
    };
    const write = this.settingsWriteChain.then(() => this.saveData(snapshot));
    this.settingsWriteChain = write.then(
      () => undefined,
      () => undefined,
    );
    return write;
  }

  async updateSettings(patch: Partial<PluginSettings>): Promise<void> {
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    await this.writePersistedData();
    if (!this.desktop) {
      return;
    }
    this.service = this.createSyncService();
    this.triggers.refresh();
    this.renderStatusBar();
  }

  triggerManualSync(): void {
    if (!this.desktop) {
      return;
    }
    void this.coordinator.trigger('manual');
  }

  /** Read-only: restore merge-conflict commit IDs from Git after reload or before opening. */
  private async refreshConflictDetailsFromGit(): Promise<void> {
    try {
      const report = await this.service.getStatus();
      if (!report.ok && report.reason === 'git-operation' && report.operation === 'merge') {
        this.status.restoreConflictDetails(
          report.paths ?? [],
          report.localCommit ?? null,
          report.remoteCommit ?? null,
        );
        this.renderStatusBar();
      }
    } catch {
      // Best effort; opening the modal still shows the current snapshot.
    }
  }

  async openConflictDetails(): Promise<void> {
    await this.refreshConflictDetailsFromGit();
    new ConflictDetailModal(this.app, this.status.snapshot()).open();
  }

  checkUpdatesManually(): void {
    void this.runUpdateFlow('manual-check');
  }

  applyUpdateManually(): void {
    void this.runUpdateFlow('manual-apply');
  }

  private createSyncService(): GitSyncService {
    const runner = new NodeGitRunner(this.settings.gitPath || 'git');
    return new GitSyncService({
      runner,
      vaultPath: this.getVaultBasePath(),
      syncObsidianSettings: this.settings.syncObsidianSettings,
      configDir: this.app.vault.configDir,
    });
  }

  private getVaultBasePath(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    throw new Error('当前 Vault 不是本地文件系统目录；此插件仅支持桌面 Vault。');
  }

  private registerVaultEvents(): void {
    const isMarkdown = (file: unknown): boolean =>
      file instanceof TFile && file.extension.toLowerCase() === 'md';
    const notifyDiskFileChange = (filePath: string | undefined, oldPath?: string): void => {
      const configDir = this.app.vault.configDir;
      const relevant = (candidate: string | undefined): boolean =>
        !!candidate &&
        candidate !== configDir &&
        !candidate.startsWith(`${configDir}/`);
      if (relevant(filePath) || relevant(oldPath)) {
        this.triggers.notifyFileChange();
      }
    };

    // Obsidian writes the file before emitting vault events, including Ctrl+S / Cmd+S saves.
    // We never intercept keyboard shortcuts; debounce delays let the editor settle.
    this.registerEvent(
      this.app.vault.on('modify', (file) => {
        if (isMarkdown(file)) {
          this.triggers.notifySave(true);
        }
        if (file instanceof TFile) {
          notifyDiskFileChange(file.path);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('create', (file) => {
        if (isMarkdown(file)) {
          this.triggers.notifySave(true);
        }
        if (file instanceof TFile) {
          notifyDiskFileChange(file.path);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (isMarkdown(file)) {
          this.triggers.notifySave(true);
        }
        if (file instanceof TFile) {
          notifyDiskFileChange(file.path);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (isMarkdown(file) || oldPath.toLowerCase().endsWith('.md')) {
          this.triggers.notifySave(true);
        }
        if (file instanceof TFile) {
          notifyDiskFileChange(file.path, oldPath);
        }
      }),
    );

    // Observe trusted input and Ctrl/Cmd+S in the main and popout windows.
    this.registerWindowInteractions(window);
    this.registerEvent(
      this.app.workspace.on('window-open', (_workspaceWindow, openedWindow) => {
        this.registerWindowInteractions(openedWindow);
      }),
    );
  }

  private registerWindowInteractions(targetWindow: Window): void {
    // Ctrl/Cmd+S is observed at capture phase without preventing or altering Obsidian's save.
    this.registerDomEvent(
      targetWindow,
      'keydown',
      (event) => {
        this.handleSaveShortcut(event);
      },
      { capture: true },
    );
    const recordTrustedInput = (event: Event): void => {
      if (!event.isTrusted) {
        return;
      }
      this.triggers?.notifyUserActivity();
    };
    this.registerDomEvent(targetWindow, 'keydown', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'mousedown', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'pointerdown', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'wheel', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'touchstart', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'input', recordTrustedInput, {
      capture: true,
      passive: true,
    });
    this.registerDomEvent(targetWindow, 'compositionstart', recordTrustedInput, {
      capture: true,
      passive: true,
    });
  }

  private handleSaveShortcut(event: KeyboardEvent): void {
    if (!event.isTrusted) {
      return;
    }
    if (event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) {
      return;
    }
    if (event.key.toLowerCase() !== 's') {
      return;
    }
    if (!this.app.workspace.getActiveViewOfType(MarkdownView)) {
      return;
    }
    this.triggers.notifyUserActivity();
    this.triggers.notifySave(true);
  }

  private registerWorkspaceEvents(): void {
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', () => this.handleActiveViewChange()),
    );
    this.registerEvent(
      this.app.workspace.on('layout-change', () => this.handleActiveViewChange()),
    );
    this.registerEvent(
      this.app.workspace.on('file-open', () => this.handleActiveViewChange()),
    );
  }

  private handleActiveViewChange(): void {
    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    const currentFile = activeView?.file ?? null;
    const previousFile = this.lastActiveMarkdownFile;
    const previousPath = previousFile?.path ?? null;
    const currentPath = currentFile?.path ?? null;
    // Identify the active note by file, not view: same-pane switches reuse the view.
    if (previousPath === currentPath) {
      return;
    }
    this.lastActiveMarkdownFile = currentFile;
    this.triggers.notifyActiveLeafChange(previousPath !== null, currentPath !== null, false);
  }

  private async performSync(source: TriggerSource): Promise<SyncOutcome> {
    this.status.onAttemptStarted(new Date().toISOString());
    this.renderStatusBar();

    let outcome: SyncOutcome;
    try {
      outcome = await this.service.sync();
    } catch (error) {
      outcome = {
        kind: 'failed',
        reason: 'internal',
        message: error instanceof Error ? error.message : String(error),
      };
    }

    const finishedAt = new Date().toISOString();
    this.status.onFinished(outcome, finishedAt);
    this.renderStatusBar();
    this.notifyOutcome(source, outcome);
    if (outcome.kind === 'success') {
      this.persistedLastSuccessAt = finishedAt;
      try {
        await this.writePersistedData();
      } catch {
        // Best effort: a persistence failure does not invalidate the sync that succeeded.
      }
    }
    return outcome;
  }

  private notifyOutcome(source: TriggerSource, outcome: SyncOutcome): void {
    if (source === 'manual') {
      new Notice(this.describeOutcome(outcome), 8000);
      return;
    }
    if (outcome.kind === 'success') {
      this.lastNotifiedSignature = null;
      return;
    }
    const signature = outcomeSignature(outcome);
    if (signature !== this.lastNotifiedSignature) {
      this.lastNotifiedSignature = signature;
      new Notice(this.describeOutcome(outcome), 10000);
    }
  }

  private describeOutcome(outcome: SyncOutcome): string {
    if (outcome.kind === 'success') {
      return `Git 同步：${outcome.message}`;
    }
    if (outcome.kind === 'paused') {
      const conflictDetail =
        outcome.reason === 'conflict' ||
        (outcome.reason === 'git-operation' && outcome.operation === 'merge')
          ? '\n可通过命令“查看 Git 冲突详情”查看双方提交、冲突路径与只读步骤；不会自动解决冲突。'
          : '';
      return `Git 同步已暂停：${outcome.message}${conflictDetail}`;
    }
    return `Git 同步失败：${outcome.message}`;
  }

  private renderStatusBar(): void {
    if (!this.statusBarEl) {
      return;
    }
    this.statusBarEl.setText(formatStatusBar(this.status.snapshot()));
  }

  private async showStatus(): Promise<void> {
    const lines = formatStatusDetails(this.status.snapshot());
    try {
      const report = await this.service.getStatus();
      if (report.ok) {
        lines.push(`分支：${report.branch} → ${report.remote}/${report.syncBranch}`);
        lines.push(`HEAD：${report.head ? report.head.slice(0, 12) : '尚无提交'}`);
        lines.push(
          `暂存：${report.worktree.staged.length}，未暂存：${report.worktree.unstaged.length}，` +
            `未跟踪：${report.worktree.untracked.length}，冲突：${report.worktree.unmerged.length}`,
        );
      } else {
        lines.push(`当前检查：${report.message}`);
      }
    } catch (error) {
      lines.push(`当前检查失败：${error instanceof Error ? error.message : String(error)}`);
    }
    new Notice(lines.join('\n'), 15000);
  }

  private getPluginDirectory(): string | null {
    try {
      return path.join(
        this.getVaultBasePath(),
        this.app.vault.configDir,
        'plugins',
        this.manifest.id,
      );
    } catch {
      return null;
    }
  }

  private async recoverPendingUpdateOnStartup(): Promise<void> {
    const pluginDir = this.getPluginDirectory();
    if (!pluginDir) {
      return;
    }
    const recovery = await recoverPendingInstall(pluginDir, undefined, this.manifest.id);
    if (recovery.status === 'recovered') {
      new Notice(
        '检测到未完成的插件更新，已从持久备份恢复旧文件。请重启 Obsidian 以确保加载恢复后的版本。',
        12000,
      );
    } else if (recovery.status === 'failed') {
      new Notice(`无法恢复未完成的插件更新：${recovery.message}`, 15000);
    }
  }

  private createReleaseUpdater(): ReleaseUpdater | null {
    const repository = this.settings.updateRepository.trim();
    if (!repository || !this.desktop) {
      return null;
    }
    const pluginDir = this.getPluginDirectory();
    if (!pluginDir) {
      return null;
    }
    return new ReleaseUpdater({
      http: obsidianHttpClient,
      pluginDir,
      workRoot: path.join(os.tmpdir(), 'obsidian-git-sync-updates'),
      pluginId: this.manifest.id,
      currentVersion: this.manifest.version,
      obsidianVersion: apiVersion,
      repository,
      platform: Platform.isDesktopApp ? 'desktop' : 'mobile',
    });
  }

  private async runUpdateFlow(mode: UpdateFlowMode): Promise<void> {
    if (!this.desktop) {
      return;
    }
    const repository = this.settings.updateRepository.trim();
    if (!repository) {
      if (mode === 'startup') {
        if (!this.unconfiguredUpdateNoticeShown) {
          this.unconfiguredUpdateNoticeShown = true;
          new Notice(
            '插件更新尚未配置：请在设置中填写可信的 GitHub 发布仓库（owner/repo）；未配置时不会检查或下载更新。',
            8000,
          );
        }
      } else {
        new Notice('尚未配置更新仓库：请在插件设置中填写可信的 GitHub 发布仓库（owner/repo）。', 8000);
      }
      return;
    }
    if (mode === 'startup' && !this.settings.checkUpdatesOnStartup) {
      return;
    }
    if (this.updateBusy) {
      if (mode !== 'startup') {
        new Notice('更新检查正在进行，请稍候。', 4000);
      }
      return;
    }

    const updater = this.createReleaseUpdater();
    if (!updater) {
      if (mode !== 'startup') {
        new Notice('无法确定插件目录或平台，未执行更新。', 6000);
      }
      return;
    }

    this.updateBusy = true;
    try {
      const check = await updater.check();
      if (check.status === 'error') {
        new Notice(check.message, 10000);
        return;
      }
      if (check.status === 'up-to-date') {
        if (mode !== 'startup') {
          new Notice(check.message, 6000);
        }
        return;
      }

      const shouldApply = mode === 'manual-apply' || (mode === 'startup' && this.settings.autoUpdate);
      if (!shouldApply) {
        new Notice(
          `发现新版本 ${check.latestVersion}（当前 ${check.currentVersion}）。可在设置中开启“自动下载并应用更新”，或运行“检查并应用插件更新”命令。`,
          12000,
        );
        return;
      }

      const result = await updater.apply(check.files, check.latestVersion);
      if (result.status === 'applied') {
        new Notice(
          `插件已更新到 ${result.version}。请重启 Obsidian 使新版本生效；手动恢复备份：${result.backupDir}`,
          15000,
        );
      } else {
        new Notice(result.message, 15000);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`检查更新失败：${message}`, 10000);
    } finally {
      this.updateBusy = false;
    }
  }
}
