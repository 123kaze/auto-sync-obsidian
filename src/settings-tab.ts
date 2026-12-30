import { App, PluginSettingTab, Setting } from 'obsidian';
import { formatStatusDetails } from './core/sync-status';
import type GitSyncPlugin from './main';

export class GitSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: GitSyncPlugin,
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Obsidian Git Sync（桌面版）' });

    this.renderStatusSection(containerEl);
    containerEl.createEl('h3', { text: 'Git 同步' });

    new Setting(containerEl)
      .setName('Git 可执行文件路径')
      .setDesc(
        '留空使用 PATH 中的 git。桌面进程找不到 Git 时，填写系统 Git 的绝对路径（例如 macOS 的 /usr/bin/git 或 Windows 的 C:\\Program Files\\Git\\cmd\\git.exe）。',
      )
      .addText((text) =>
        text
          .setPlaceholder('git')
          .setValue(this.plugin.settings.gitPath)
          .onChange(async (value) => {
            await this.plugin.updateSettings({ gitPath: value });
          }),
      );

    new Setting(containerEl)
      .setName('启动时同步')
      .setDesc('Obsidian 工作区布局就绪后触发一次同步。')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnStartup).onChange(async (value) => {
          await this.plugin.updateSettings({ syncOnStartup: value });
        }),
      );

    new Setting(containerEl)
      .setName('定时间隔（分钟）')
      .setDesc('默认 10 分钟；填 0 关闭定时同步。定时触发会与运行中的同步合并，不会重叠执行。')
      .addText((text) =>
        text
          .setPlaceholder('10')
          .setValue(String(this.plugin.settings.syncIntervalMinutes))
          .onChange(async (value) => {
            const parsed = Number(value.trim());
            if (!Number.isFinite(parsed) || value.trim() === '') {
              return;
            }
            await this.plugin.updateSettings({ syncIntervalMinutes: parsed });
          }),
      );

    new Setting(containerEl)
      .setName('保存笔记后同步')
      .setDesc(
        '监听 Markdown 笔记写入磁盘（包括 Ctrl+S / Cmd+S 保存）并延迟约 1.5 秒合并触发。不拦截或改写 Obsidian 的保存快捷键。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnSave).onChange(async (value) => {
          await this.plugin.updateSettings({ syncOnSave: value });
        }),
      );

    new Setting(containerEl)
      .setName('文件变化后同步（默认开启）')
      .setDesc(
        '监听已落盘的笔记与附件改动，连续变化使用 5 秒尾部防抖；插件自身同步造成的文件事件会被抑制，同步期间的真实编辑不会丢失。保留其他显式触发设置。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnFileChange).onChange(async (value) => {
          await this.plugin.updateSettings({ syncOnFileChange: value });
        }),
      );

    new Setting(containerEl)
      .setName('闲置 60 秒后同步一次（默认开启）')
      .setDesc(
        'Obsidian 内最后一次可信输入后闲置满 60 秒触发一次；继续闲置不重复，新的输入才重新计时。不是系统级监控，不记录按键内容。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnInactivity).onChange(async (value) => {
          await this.plugin.updateSettings({ syncOnInactivity: value });
        }),
      );

    new Setting(containerEl)
      .setName('离开笔记时同步')
      .setDesc(
        '仅在切换或关闭 Markdown 视图时触发（批量切换会合并）。不保证应用退出时完成上传，请配合手动同步或定时同步。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncOnSwitch).onChange(async (value) => {
          await this.plugin.updateSettings({ syncOnSwitch: value });
        }),
      );

    new Setting(containerEl)
      .setName('同步 Obsidian 便携设置')
      .setDesc(
        '默认关闭。开启后仅同步根 .obsidian/ 下精确白名单的常规 JSON 文件（app、appearance、hotkeys、core-plugins、graph、bookmarks、templates、daily-notes、types）；绝不一步同步 workspace、plugins、themes、snippets、符号链接/gitlink 或大小写变体。请先备份并在另一台电脑也开启；自定义配置目录暂不支持并会暂停。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncObsidianSettings).onChange(async (value) => {
          await this.plugin.updateSettings({ syncObsidianSettings: value });
        }),
      );

    new Setting(containerEl)
      .setName('立即同步')
      .setDesc('排队执行一次手动同步；若同步正在运行，会在当前同步结束后再执行一次。')
      .addButton((button) =>
        button.setButtonText('立即同步').onClick(() => this.plugin.triggerManualSync()),
      )
      .addButton((button) =>
        button.setButtonText('查看状态').onClick(() => {
          this.display();
        }),
      );

    containerEl.createEl('h3', { text: '插件更新（独立于笔记仓库）' });
    containerEl.createEl('p', {
      text:
        '更新来源必须单独配置为可信的公开 GitHub 仓库（owner/repo），不要填私有笔记仓库，也不要使用默认样例仓库。' +
        '发布需为稳定 Release，附带固定文件名 manifest.json、main.js（以及可选的 styles.css），并提供 SHA-256 摘要。' +
        '自动下载并应用需显式开启；更新只写入这些插件文件，不会改动 data.json。',
    });

    new Setting(containerEl)
      .setName('可信发布仓库')
      .setDesc('格式：owner/repo。留空时不检查更新，只提示如何配置。')
      .addText((text) =>
        text
          .setPlaceholder('owner/repo')
          .setValue(this.plugin.settings.updateRepository)
          .onChange(async (value) => {
            await this.plugin.updateSettings({ updateRepository: value });
          }),
      );

    new Setting(containerEl)
      .setName('启动时检查更新')
      .setDesc('仅在已配置可信发布仓库时生效；发现新版本会提示，但不会在未开启自动更新时下载。')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.checkUpdatesOnStartup).onChange(async (value) => {
          await this.plugin.updateSettings({ checkUpdatesOnStartup: value });
        }),
      );

    new Setting(containerEl)
      .setName('自动下载并应用更新')
      .setDesc(
        '加入（opt-in）。开启后，启动检查发现更新时会先暂存并验证（版本、插件 ID、平台、最低 Obsidian 版本、尺寸、SHA-256），再写入插件文件；失败会回退。应用后需重启 Obsidian，生效前不会自动重载。',
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoUpdate).onChange(async (value) => {
          await this.plugin.updateSettings({ autoUpdate: value });
        }),
      );

    new Setting(containerEl)
      .setName('手动更新操作')
      .setDesc(
        '检查只读取发布信息与 manifest.json，不下载 main.js；“检查并应用”等同于显式同意下载并安装已通过验证的更新。',
      )
      .addButton((button) =>
        button.setButtonText('检查更新').onClick(() => this.plugin.checkUpdatesManually()),
      )
      .addButton((button) =>
        button.setButtonText('检查并应用').onClick(() => this.plugin.applyUpdateManually()),
      );
  }

  private renderStatusSection(containerEl: HTMLElement): void {
    containerEl.createEl('h3', { text: '同步状态' });
    const statusEl = containerEl.createEl('div', { cls: 'obsidian-git-sync-settings-status' });
    const snapshot = this.plugin.status.snapshot();
    for (const line of formatStatusDetails(snapshot)) {
      statusEl.createEl('div', { text: line });
    }
    if (
      snapshot.conflictPaths.length > 0 ||
      snapshot.conflictLocalCommit ||
      snapshot.conflictRemoteCommit ||
      snapshot.pause?.reason === 'conflict' ||
      (snapshot.pause?.reason === 'git-operation' && snapshot.pause.operation === 'merge')
    ) {
      new Setting(containerEl)
        .setName('合并冲突详情')
        .setDesc('查看本地与远端提交 ID、冲突路径及只读查看步骤；不会自动解决冲突。')
        .addButton((button) =>
          button.setButtonText('查看冲突详情').onClick(() => {
            void this.plugin.openConflictDetails();
          }),
        );
    }

    if (!this.plugin.service) {
      return;
    }

    void this.plugin.service
      .getStatus()
      .then((report) => {
        if (!statusEl.isConnected) {
          return;
        }
        if (report.ok) {
          statusEl.createEl('div', {
            text: `分支：${report.branch} → ${report.remote}/${report.syncBranch}`,
          });
          statusEl.createEl('div', {
            text: `HEAD：${report.head ? report.head.slice(0, 12) : '尚无提交'}`,
          });
          statusEl.createEl('div', {
            text:
              `暂存：${report.worktree.staged.length}，未暂存：${report.worktree.unstaged.length}，` +
              `未跟踪：${report.worktree.untracked.length}，冲突：${report.worktree.unmerged.length}`,
          });
        } else {
          statusEl.createEl('div', { text: `当前检查：${report.message}` });
        }
      })
      .catch((error: unknown) => {
        if (!statusEl.isConnected) {
          return;
        }
        statusEl.createEl('div', {
          text: `当前检查失败：${error instanceof Error ? error.message : String(error)}`,
        });
      });
  }
}
