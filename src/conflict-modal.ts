import { App, Modal, Setting } from 'obsidian';
import type { SyncStatusSnapshot } from './core/sync-status';

/**
 * Read-only conflict detail modal. Shows both commit IDs, conflicted paths and explicit
 * manual recovery steps; never resolves, resets or picks a side automatically.
 */
export class ConflictDetailModal extends Modal {
  constructor(
    app: App,
    private readonly snapshot: SyncStatusSnapshot,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl('h2', { text: 'Git 同步冲突详情' });

    const paths = this.snapshot.conflictPaths;
    const localCommit = this.snapshot.conflictLocalCommit;
    const remoteCommit = this.snapshot.conflictRemoteCommit;
    if (paths.length === 0 && !localCommit && !remoteCommit) {
      contentEl.createEl('p', {
        text: '当前没有可显示的合并冲突记录。可先运行一次同步或“显示 Git 同步状态”后再查看。',
      });
      new Setting(contentEl).addButton((button) =>
        button.setButtonText('关闭').onClick(() => this.close()),
      );
      return;
    }

    contentEl.createEl('p', {
      text: '插件不会自动解决冲突、中止合并、重置或选择任何一侧；以下均为只读信息。',
    });

    contentEl.createEl('h3', { text: '提交 ID' });
    const commitList = contentEl.createEl('ul');
    commitList.createEl('li', {
      text: `本地合并前提交（localCommit）：${localCommit ?? '未知（尚未读取到）'}`,
    });
    commitList.createEl('li', {
      text: `远端冲突提交（remoteCommit）：${remoteCommit ?? '未知（尚未读取到）'}`,
    });

    contentEl.createEl('h3', { text: '冲突文件' });
    if (paths.length === 0) {
      contentEl.createEl('p', { text: '暂未列出冲突路径；请在 Vault 目录运行 git status 查看。' });
    } else {
      const pathList = contentEl.createEl('ul');
      for (const filePath of paths) {
        pathList.createEl('li', { text: filePath });
      }
    }

    contentEl.createEl('h3', { text: '只读查看步骤' });
    const steps = contentEl.createEl('ol');
    steps.createEl('li', {
      text: '在 Vault 根目录运行 git status 查看合并现场与未解决文件。',
    });
    const localCommand = localCommit
      ? `git show ${localCommit}:<path>`
      : 'git show <localCommit>:<path>';
    const remoteCommand = remoteCommit
      ? `git show ${remoteCommit}:<path>`
      : 'git show <remoteCommit>:<path>';
    const showBoth = steps.createEl('li');
    showBoth.createEl('div', { text: '只读查看本地版本与远端版本（将 <path> 替换为上面的冲突文件路径）：' });
    showBoth.createEl('pre', { text: localCommand });
    showBoth.createEl('pre', { text: remoteCommand });

    const manual = steps.createEl('li');
    manual.createEl('div', {
      text: '在编辑器中手动解决冲突，删除冲突标记并保留所需内容，然后由用户在插件外执行 git add <path> 与 git commit。',
    });
    steps.createEl('li', {
      text: '完成提交后，再点击“立即同步 Git”或等待下次触发重试；冲突未提交前重试只会继续暂停。',
    });

    contentEl.createEl('p', {
      text: '冲突双方的提交历史都会保留；插件不会运行 git merge --abort、rebase --abort、reset、clean 或 stash。',
    });

    new Setting(contentEl).addButton((button) =>
      button.setButtonText('关闭').onClick(() => this.close()),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
