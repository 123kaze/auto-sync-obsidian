<h1 align="center">Obsidian Git Sync</h1>

<p align="center"><strong>编辑完，让 Git 在后台同步。</strong></p>

<p align="center">
  用系统 Git 把 Obsidian 笔记和附件同步到自己的 GitHub 私有仓库。<br>
  复用现有 Git 认证，不必在插件里填写令牌。
</p>

<p align="center">
  <a href="https://github.com/123kaze/auto-sync-obsidian/releases/download/v0.3.1/obsidian-git-sync-0.3.1.zip"><strong>下载 v0.3.1 安装包</strong></a>
  · <a href="https://github.com/123kaze/auto-sync-obsidian/releases/latest">最新发布</a>
  · <a href="https://github.com/123kaze/auto-sync-obsidian/tree/v0.3.1">发布版源码</a>
</p>

<p align="center"><sub>Obsidian 桌面版 ≥ 1.6.0 · 需安装 Git（建议 ≥ 2.30）· 不支持移动端</sub></p>

---

[安装](#安装插件到两台电脑) · [准备私有仓库](#准备私有仓库) · [同步设置](#同步设置) · [冲突处理](#冲突处理) · [插件更新](#插件更新) · [构建与验证](#构建与验证)

| 编辑后约 **5 秒** | 闲置满 **1 分钟** | 冲突时保留 **双方版本** |
| :-- | :-- | :-- |
| 笔记或附件落盘后，等改动停下来再同步。连续编辑不会反复推送。 | Obsidian 内没有操作时补同步一次。继续闲置不重复触发。 | Git 合不了就暂停，可查看冲突文件和双方提交，不自动选边。 |

## 安装插件到两台电脑

只用一台也可以。需要跨设备同步时，在每台电脑分别安装插件，并让 Vault 使用同一私有仓库、同一同步分支。

1. **先准备 Git。** 按[下文](#准备私有仓库)确认 Vault 根目录、私有远端、跟踪范围和认证。建议先备份，因为插件启用后默认会在启动时同步。
2. **解压 ZIP。** 把解压出的 `obsidian-git-sync` 文件夹放到 `<Vault>/.obsidian/plugins/`，不要再套一层目录：

   ```text
   <Vault>/
   └── .obsidian/plugins/obsidian-git-sync/
       ├── manifest.json
       └── main.js
   ```

3. **启用并检查。** 在 Obsidian 的「设置 → 第三方插件」中启用 **Obsidian Git Sync (Desktop)**。需要时先重新打开 Obsidian 以发现插件。运行命令「立即同步 Git」，在状态栏查看结果。

> [!NOTE]
> 从 **v0.3.0 或更早版本**升级，请先手动换一次 `manifest.json` 和 `main.js`，保留 `data.json`，再重启 Obsidian。v0.3.1 修复了旧版检查更新时可能遇到的 HTTP 403。

## 准备私有仓库

**公开插件仓库只用于分发插件，不是你的笔记远端。** 笔记使用你自己的 GitHub 私有仓库。两端应先在终端确认现有 SSH 或 HTTPS 凭据可用；不要把令牌写进 URL。

### 已有私有仓库和笔记

把仓库克隆到一个新目录，再在 Obsidian 里选择「打开文件夹作为仓库」：

```bash
git clone git@github.com:your-account/your-private-vault.git my-vault
```

把示例地址换成自己的。已有本地笔记没有入库时，先备份，在克隆目录里逐项合并需要的笔记和附件；不要用 `.git/` 或 `.obsidian/` 覆盖新克隆。已有本地工作副本且上游正确时，无需再克隆。

<details>
<summary><strong>已有本地 Vault，但 GitHub 私有仓库是空的</strong></summary>

1. 备份 Vault，在 Vault 根目录打开终端。**仅当还未初始化 Git 时**运行 `git init -b main`。
2. 在根目录 `.gitignore` 追加 `/.obsidian/`，保留原有规则。用 `git status --short --untracked-files=all` 审查要上传的内容，只暂存确认可上传的文件，再提交。插件会同步 Git 未忽略的 Vault 文件，不限于 Markdown。
3. 仅在还没有配置远端时，运行 `git remote add origin git@github.com:your-account/your-private-vault.git`（换成实际地址）。确认这是私有仓库后，用 `git push -u origin HEAD` 建立远端分支及上游。若远端不是 `origin`，请用已有的远端名，不要覆盖现有配置。
4. 其他设备按上方步骤克隆这份仓库即可。

</details>

<details>
<summary><strong>首次启用前：核对 Git 的目录、分支和跟踪范围</strong></summary>

在每个 Vault 根目录运行：

```bash
git rev-parse --show-toplevel                         # 应等于 Vault 根目录
git symbolic-ref --short HEAD                        # 应位于本地分支，例如 main
git rev-parse --abbrev-ref --symbolic-full-name '@{u}' # 应输出上游，例如 origin/main
git remote -v                                        # 确认是你自己的私有仓库
git ls-files --stage -- ':(icase).obsidian'            # 笔记模式下应无输出
git status --short                                    # 检查暂存、冲突和不想上传的文件
```

本地分支未设置上游但对应远端分支已经存在时，可使用 `git branch --set-upstream-to=origin/main`（按实际远端和分支替换）。如果 `.obsidian/` 已经被跟踪，后来添加忽略规则也不会取消跟踪。先按[设置迁移](#便携-obsidian-设置同步v020默认关闭)处理，不要直接删除目录。

</details>

## 同步设置

| 触发方式 | 默认行为 |
| :-- | :-- |
| **文件变化** | 新安装开启。落盘改动停止约 5 秒、且 Git 仍有符合策略的本地改动时触发。 |
| **闲置** | 开启。Obsidian 内连续 60 秒无操作后补同步一次，恢复操作才重新计时。 |
| **启动 / 定时** | 启动同步开启；默认每 10 分钟再同步一次，间隔设为 `0` 可关闭定时。 |
| **保存 / 离开笔记** | 可选，默认关闭。保存触发支持 `Ctrl+S` / `Cmd+S`；离开触发覆盖切换或关闭当前笔记。 |
| **立即同步** | 随时可用：打开命令面板、点击插件状态栏，或用插件设置页的按钮。 |

旧版明确关闭过保存同步、且没有单独配置文件变化同步时，升级后不会替你开启文件变化同步。所有触发共用同一个队列，不并行执行 Git。后台成功只更新状态栏；失败或暂停不会刷新「上次成功」时间。关闭 Obsidian 前若要确认上传完成，请手动同步并查看结果。

### 便携 Obsidian 设置同步（v0.2.0，默认关闭）

默认不提交根目录 `.obsidian/`。开启「同步 Obsidian 便携设置」后，只允许下列 9 个白名单文件，且必须是 `.obsidian/` 直属的非可执行普通文件（Git 模式 `100644`）：

| | | |
| :-- | :-- | :-- |
| `app.json` | `appearance.json` | `hotkeys.json` |
| `core-plugins.json` | `graph.json` | `bookmarks.json` |
| `templates.json` | `daily-notes.json` | `types.json` |

插件及其数据、主题文件、CSS 片段和窗口布局不参加同步；符号链接、大小写变体或自定义配置目录也不受支持。所有参与同步的设备应使用相同的设置策略。

<details>
<summary><strong>启用便携设置，或迁移已跟踪的 .obsidian 文件</strong></summary>

1. 关闭参与迁移的设备上的 Obsidian，先在 Vault 外备份各自的 `.obsidian/`。只有一台电脑时，只需备份本机。
2. 保留根目录 `.gitignore` 的现有规则；要启用便携设置时，在末尾追加以下规则。第一行让 Git 能遍历此前被 `/.obsidian/` 整体忽略的目录，再逐项放行确实要共享的文件：

   ```gitignore
   !/.obsidian/
   /.obsidian/*
   !/.obsidian/app.json
   !/.obsidian/appearance.json
   !/.obsidian/hotkeys.json
   !/.obsidian/core-plugins.json
   !/.obsidian/graph.json
   !/.obsidian/bookmarks.json
   !/.obsidian/templates.json
   !/.obsidian/daily-notes.json
   !/.obsidian/types.json
   ```

3. 用 `git ls-files --stage -- ':(icase).obsidian'` 审查跟踪项。对不应继续同步的文件，逐项执行 `git rm --cached -- '实际文件路径'`，保留执行端的文件。单独暂存 `.gitignore`，核对迁移差异后手动提交和推送。不要整目录删除；插件也不会代你取消跟踪。
4. 其他克隆合并迁移提交时，Git 可能删除它们之前跟踪的文件。确认备份可恢复后再合并，从各自备份恢复需要的本机配置，并检查它们仍被忽略。旧 Git 历史不会被清除。
5. 在参与同步的设备上按同样的策略设置开关，再手动同步验证。仅关掉开关**不会**移除已跟踪的设置；切回笔记模式前，按上面的方式处理剩余的跟踪项。

</details>

## 冲突处理

改了不同文件、或改动没有重叠时，Git 通常可以合并。**如果无法合并，插件暂停并保留两个版本，不强推、不自动解决冲突，也不重置用户暂存区。**

1. 打开命令面板或插件设置页的 **「查看 Git 冲突详情」**，看冲突文件和本地、远端的完整提交 ID。
2. 在编辑器里处理文本冲突：保留所需内容，移除冲突标记。图片等二进制附件不要按文本合并；可以在 Vault 外分别导出两份，再决定留哪份，或用不同文件名都保留。重命名或删除冲突先看 `git status`，某个版本里可能没有原路径。
3. 在终端用 `git status` 检查结果，逐个用 `git add -- '已解决的文件路径'` 标记已解决，核对暂存内容后用 `git commit` 完成合并。
4. 回到 Obsidian 运行 **「立即同步 Git」**。合并没有完成前，自动触发仍只会暂停，不会改动冲突现场。

<details>
<summary><strong>在终端只读查看两份原内容</strong></summary>

把示例中的提交 ID 和路径换成冲突详情里的实际值，保留引号：

```bash
git show '<localCommit>:notes/your-note.md'
git show '<remoteCommit>:notes/your-note.md'
```

合并仍未完成且未切换 HEAD 时，也可以运行 `git rev-parse HEAD MERGE_HEAD`；第一行是本地合并前提交，第二行是正在合并的远端提交。

</details>

### 常见暂停或失败

| 状态 | 怎么处理 |
| :-- | :-- |
| **网络不可用 / 推送被拒绝** | 本地改动或已创建的提交保留；恢复网络或认证后重试。插件不会强推。 |
| **已有暂存 / Git 操作进行中** | 先在终端完成手动操作、提交或处理暂存区，再回来同步。 |
| **配置文件被跟踪** | 检查[便携设置白名单和迁移步骤](#便携-obsidian-设置同步v020默认关闭)。新加 `.gitignore` 不会移除已跟踪文件。 |
| **找不到 Git** | 在插件设置填写 Git 的绝对路径，例如 macOS 的 `/usr/bin/git` 或 Windows 的 `C:\Program Files\Git\cmd\git.exe`。 |
| **缺少上游 / 远端不一致** | 在终端检查当前分支及有效的获取、推送地址。插件不擅自修改远端或上游。 |

## 插件更新

在插件设置的 **「可信发布仓库」** 填入 `123kaze/auto-sync-obsidian`，不要填你的私有笔记仓库。配置来源后，「启动时检查更新」会查看最新稳定版。默认只检查、不安装；要自动安装，另行开启「自动下载并应用更新」，也可以通过命令手动检查并应用。

更新时会校验插件身份、版本、兼容性及资产摘要，先备份再替换插件文件，**不覆盖 `data.json`**。更新成功后重启 Obsidian 才会载入新版本。需要手动恢复时，从更新提示提供的 `.obsidian-git-sync-backup/` 备份目录复制旧插件文件，或从可信发布页重新下载旧版。摘要和资产来自同一发布源，请只使用你信任的仓库。

## 构建与验证

<details>
<summary><strong>从源码构建</strong></summary>

需要 Node.js 18+、npm 和 Git。在项目根目录运行：

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
```

构建生成根目录的 `main.js`，与 `manifest.json` 一起安装。`npm run dev` 可监听源码改动。

</details>

**v0.3.1：89 项测试通过。** 本地双副本覆盖笔记与附件、重命名与删除、并行修改、冲突保留和离线重试。隔离 macOS Obsidian 验证了落盘触发、闲置同步、冲突窗口和真实 Release 下载更新；未在 Windows 实机或真实私有笔记库跑同步验收。

[验证台账](docs/metrics.md) · [验收报告](docs/acceptance.md) · [同步与更新设计](docs/design/overview.md) · [开发指南](docs/dev-guide.md) · [排障记录](docs/troubleshooting.md)
