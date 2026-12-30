# Obsidian Git Sync（桌面版）

桌面专用 Obsidian 插件：使用系统 Git，把 Vault 与一个私有 Git 仓库双向同步（默认分支 `main`，也可使用你已配置好的其他分支），并支持从**单独配置的可信公开 GitHub 发布仓库**检查、可选自动应用插件更新。

> 已通过本地双副本 Git 验收，并在 macOS Obsidian 的独立测试 Vault 验证主要触发方式。详见 [验证台账](docs/metrics.md)。尚未用实体 Windows、真实笔记仓库或正式插件 Release 做验证；首次上真实 Vault 前请备份。

## 功能边界

- 仅支持桌面版 Obsidian（`manifest.json` 中 `isDesktopOnly: true`，最低版本 1.6.0），不支持移动端。
- 只使用 Obsidian 公开 API（`Plugin`、`Notice`、`PluginSettingTab`、`Setting`、`Vault`、`Workspace`、`MarkdownView`、`Platform` 等），不调用私有 API；插件更新下载使用 Node HTTPS，以便显式限制响应大小、超时并逐跳审批重定向。
- 只使用系统中已有的 Git、分支、远端和认证；不写令牌，不修改远端或上游配置。
- 不执行 `git pull`、强推、`stash`、`reset`、`clean`，不会自动 `merge --abort` / `rebase --abort` 或自动挑选冲突一侧。
- 笔记远端与插件更新源完全独立：插件不会从笔记仓库推断更新源，也不会从 Vault 内容执行任意命令或发布源码。

## 环境要求

| 用途 | 要求 |
| --- | --- |
| 运行 | Obsidian 桌面版 ≥ 1.6.0；系统 Git（建议 2.30+） |
| 构建与测试 | Node.js ≥ 18（含 npm）；系统 Git |
| 两机同步 | 两台电脑都能用现有认证读写同一个私有仓库（SSH 或 HTTPS 凭据管理器） |

`package-lock.json` 由 npm 生成，`npm ci` 使用该锁文件安装一致的依赖版本。

## 构建（中文步骤）

在项目根目录执行：

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
```

- `npm run typecheck`：运行 `tsc --noEmit`。
- `npm test`：运行 `vitest run`，全部使用临时目录、临时裸远端与模拟 HTTP，不访问真实 GitHub，也不使用真实 Vault。
- `npm run build`：用 esbuild 把 `src/main.ts` 打包为根目录的 `main.js`；并校验 `manifest.json` 与 `package.json` 版本一致、`isDesktopOnly: true`。如存在 `src/styles.css` 会复制为 `styles.css`（当前未提供样式文件）。
- `npm run dev`：监听源码并输出带 inline sourcemap 的 `main.js`。

构建产物为 `manifest.json`（仓库根目录）、`main.js` 以及可选的 `styles.css`。发布时请把这几个文件作为可信发布页或 Release 资产；不要发布 `data.json`、测试或源码中的开发配置。

## 两台电脑准备

下面以电脑 A、电脑 B 为例；终端命令以 bash/zsh 为例，PowerShell 请把 `VAULT_REMOTE` 换成 `$env:VAULT_REMOTE` 并相应调整变量语法。先在两台电脑安装 Git，并在终端确认现有认证能读取私有仓库；**不要把令牌写进远端 URL**。

```bash
# 在终端设置仓库克隆 URL（示例占位，不写入插件或笔记）
VAULT_REMOTE="git@github.com:your-account/your-private-vault.git"
```

两台电脑要使用**同一个同步分支**（下文以 `main` 为例），每台电脑的 Vault 都必须是 Git 工作树**根目录**，并且当前本地分支配置了明确的远端上游。

### 已有 Vault，GitHub 私有仓库为空

1. 备份 Vault。打开终端，进入电脑 A 的 Vault 根目录；若尚无仓库，执行 `git init -b main`。若已有仓库，保留当前分支和提交，检查 `git remote -v`，不要重复添加或覆盖现有远端。
2. 在 Vault 根目录的 `.gitignore` 追加 `/.obsidian/`，保留其他规则。用 `git status --short --untracked-files=all` 检查将要上传的内容，确认没有凭据或不想同步的文件；再显式暂存想上传的文件并提交。若 `git ls-files -- .obsidian/` 有输出，说明配置已被跟踪，新增忽略规则不会将它移出索引；先在插件外处理，再同步。
3. 若尚未设置远端，执行 `git remote add origin "$VAULT_REMOTE"`；核对目标确实是私有仓库，然后执行 `git push -u origin HEAD`。两台电脑将使用同一个同步分支。
4. 在电脑 B 的父目录执行 `git clone "$VAULT_REMOTE" vault`，然后在 Obsidian 里选择打开刚克隆的目录作为 Vault。不要克隆到已有笔记的非空目录。

### 私有仓库已有笔记或初始提交

在两台电脑分别克隆现有仓库，并用 Obsidian 打开克隆目录。若电脑 A 还有一份未入库的 Vault，先备份，再把确认要保留的笔记和附件复制进克隆目录，核对冲突和覆盖后提交；不要对已有远端强推，也不要把旧 Vault 的 `.git/` 或 `.obsidian/` 复制进克隆目录。

### 每台电脑检查 Git 前置条件

在 Vault 根目录分别执行：

```bash
git rev-parse --show-toplevel          # 必须等于 Vault 根目录
git symbolic-ref --short HEAD          # 必须是本地分支，例如 main
git rev-parse --abbrev-ref --symbolic-full-name @{u}   # 必须输出 remote/branch，例如 origin/main
git remote -v                          # 核对远端名称与地址，不包含令牌
git ls-files --stage -- .obsidian/     # 默认须无输出；开启便携设置后仅允许下文的白名单及文件模式
git status --short                     # 首次同步前不要有已暂存内容
```

若当前分支没有上游，先在终端设置（插件不会自动修改远端或上游）：

```bash
git branch --set-upstream-to=origin/main main
# 或者（本地分支尚未推到远端时）
git push -u origin main
```

若已有 `.obsidian/` 文件被跟踪，不要直接删除该目录。先在两台电脑上备份，再按[便携设置同步](#便携-obsidian-设置同步v020默认关闭)选择保留哪些配置；插件不会自动改变已有跟踪关系。

## 安装插件到两台电脑

插件目录不同步，需在 A、B 两台电脑分别安装：

1. 从[独立插件仓库的 Releases](https://github.com/123kaze/auto-sync-obsidian/releases)下载安装 ZIP；也可以用本地构建的 `dist/obsidian-git-sync-0.3.1.zip`，或执行上面的构建步骤得到 `manifest.json` 和 `main.js`（以及 `styles.css`，如存在）。
2. 在电脑 A 解压 ZIP 中的 `obsidian-git-sync` 目录到 `<Vault>/.obsidian/plugins/`；如果自行构建，则手动创建该目录并复制构建文件。最终路径应是 `<Vault>/.obsidian/plugins/obsidian-git-sync/manifest.json`，不要多套一层目录。
3. 打开 Obsidian → 设置 → 第三方插件，关闭安全模式（如需要），启用 “Obsidian Git Sync (Desktop)”。
4. 对电脑 B 重复 2–3 步。
5. 更新插件文件后需重启 Obsidian 或重新加载插件才能生效；Obsidian 没有公开的插件重载 API，插件不会自动远程执行脚本或自调用重载。

若遇 Obsidian 桌面进程找不到 Git（终端里却正常），在插件设置里填写 Git 可执行文件的**绝对路径**（例如 macOS 的 `/usr/bin/git`、Windows 的 `C:\Program Files\Git\cmd\git.exe`），不要改系统凭据配置。插件调用 Git 时使用固定参数数组、关闭 shell、关闭交互式终端询问并设置超时；它仍使用本机既有认证方式（SSH / 凭据管理器）。

## 触发方式与协调器

| 触发 | 默认 | 说明 |
| --- | --- | --- |
| 手动 | 可用 | 命令 “立即同步 Git”、点击状态栏或设置页 “立即同步” |
| 启动 | 开启 | Obsidian 工作区布局就绪后触发一次 |
| 定时 | 每 10 分钟 | 设置中可改为其他分钟数；填 `0` 关闭 |
| 文件变化 | 新安装开启 | 笔记或附件落盘变化停止约 5 秒后，若 Git 仍有符合策略的本地改动才启动同步。升级时，若旧版明确关闭了保存触发且未单独配置此功能，仍保持关闭。 |
| 闲置 | 开启 | 在 Obsidian 内没有操作满 60 秒时补同步一次；继续闲置不重复，有新操作才重新计时。 |
| 保存笔记 | 关闭（可选） | 监听 Markdown 落盘，并以非拦截方式观察 Ctrl+S / Cmd+S，合并到 1.5 秒防抖；不改写原快捷键。 |
| 离开笔记 | 关闭（可选） | 仅在真实的 Markdown 视图切换或关闭（离开 Markdown）时触发；短时切换合并，不把应用退出完成上传当作保证 |

所有触发都进入同一个 `SyncCoordinator`：同一时间最多一个同步在运行；运行期间到达的触发会合并成一个待处理请求，在当前同步结束后只再执行一次，不重叠、不粗暴终止已开始的 Git 操作。卸载插件时取消尚未启动的定时器、防抖和事件监听。

状态栏与设置页显示上次成功时间、上次尝试、最近失败/暂停原因和冲突路径；“显示 Git 同步状态”命令还会显示分支、上游、HEAD 与暂存/未暂存/未跟踪/冲突数量。失败或暂停不会更新“上次成功时间”。

## 同步流程与安全规则

1. **预检（只读）**：确认 Vault 是 Git 工作树根；HEAD 是本地分支且配置了明确上游 `<remote>/<branch>` 且该远端存在；核对 `git remote get-url --all` 与 `--push --all` 的有效 URL 唯一且一致，并拒绝启用 `remote.<name>.mirror` 的远端；检测进行中的 merge / rebase / cherry-pick / revert / bisect / am / sequencer；检测冲突、用户暂存区、本地已跟踪的 `.obsidian/`。任一不满足即暂停，不改现场。
2. **读取远端**：使用 `git ls-remote` 确认明确的远端分支；分支不存在时视为首次推送；存在时只用显式 refspec 获取到 `FETCH_HEAD` 并解析固定提交 ID（不更新工作区、不拉标签）。
3. **远端 `.obsidian/` 保护**：若远端提交树跟踪当前策略不允许的配置，在创建本地提交前暂停。
4. **本地状态复检与同步提交**：在联网等待后、真正暂存之前（在线与离线路径都如此），重新只读检查暂存区、未解决冲突、进行中的 Git 操作及固定的分支/HEAD；若期间用户暂存了文件或仓库状态变化，暂停且不改动用户暂存区。随后仅把非忽略的工作树增删改（含附件、重命名、删除）加入索引：设置同步关闭时排除全部根 `.obsidian/`，开启时按白名单策略只暂存父目录为真实目录且自身为常规文件的精确白名单 JSON；提交信息为 `obsidian-git-sync: <ISO 时间>`。无变更时不创建空提交。
5. **显式合并**：合并前再次只读核对固定分支/HEAD、暂存区与进行中的操作。若远端固定提交不在当前分支历史中，执行 `git merge --no-edit --no-autostash --no-overwrite-ignore <commit-id>`（允许快进，必要时生成合并提交，不使用 squash/pull/autostash；不会覆盖本地被忽略的文件）。快进时结果标记 `merged=false`，产生合并提交时才为 `merged=true`。
6. **普通推送**：先检查本地索引及远端同步分支尚未包含的每个待推提交。即使排除文件在最后一个待推提交中已删除，只要先前的待推提交包含它，也会暂停。然后使用 `git push --no-follow-tags --recurse-submodules=no -- <remote> <local-commit>:refs/heads/<sync-branch>`；只推送固定的提交到已配置的分支，不强推、不跟随标签、不递归推送子模块。
7. **结果**：只有推送成功才记为成功。网络/远端不可用或推送被拒绝时保留本地内容和本地提交，下次触发会重新获取、合并（如需要）再推送；最近一次成功时间会写入 `data.json` 并在重载后恢复。

预检/同步暂停原因包括：不是 Git 仓库、不是仓库根目录、裸仓库、分离 HEAD、分支/上游配置无效、远端 URL 不唯一或不一致、远端启用了镜像推送、同步期间仓库状态变化（暂存区、进行中操作、分支或 HEAD 改变）、进行中的 Git 操作、合并冲突、暂存区有未提交更改、本地或远端跟踪了 `.obsidian/`、本地尚无提交而远端已有提交等。非冲突的 Git 失败（网络、超时、Git 缺失、推送被拒绝、其他 Git 错误）与暂停状态分开显示。

### 便携 Obsidian 设置同步（v0.2.0，默认关闭）

设置项 “同步 Obsidian 便携设置” 默认关闭；关闭时保持原有行为，`.obsidian/` 不暂存、不提交、不推送。该功能是**显式 opt-in**，并且需要两台电脑都先备份、调整忽略规则后再开启。

开启后只允许同步根目录精确小写 `.obsidian/` 下的 9 个**常规 JSON 文件**（Git 模式 `100644`）：`app.json`、`appearance.json`、`hotkeys.json`、`core-plugins.json`、`graph.json`、`bookmarks.json`、`templates.json`、`daily-notes.json`、`types.json`。

**不会被迁移或同步的内容**：设备布局 `workspace.json`/`workspace-mobile.json`、`plugins/`（插件代码与插件数据）、`community-plugins.json`、`themes/`、`snippets/`、缓存、符号链接、gitlink、混合大小写路径（如 `.Obsidian/` 或 `App.json`）以及列表外的任何文件。预检、远端提交树、暂存和推送前/合并后的固定提交检查都会执行同一策略；本地或远端已跟踪不允许的路径时暂停，不自动改写历史或清理索引。自定义配置目录（`vault.configDir !== '.obsidian'`）无论开关是否开启都会暂停，避免把自定义配置目录当作普通笔记同步。

启用步骤（两台电脑都执行，先备份）：

1. 备份 Vault 和 `.obsidian/`（至少保留一份可手动恢复的副本）。
2. 在 Vault 根目录的 `.gitignore` 末尾追加以下规则，保留已有规则。第一行重新开放目录遍历，避免笔记模式的 `/.obsidian/` 旧规则让白名单失效；第二行再次排除目录内容，再逐个放行。还要核对更深层 `.gitignore` 是否另有规则。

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

3. 若 `git ls-files --stage -- .obsidian/` 显示已跟踪列表外文件，在两端关闭 Obsidian，先核对未提交更改及备份。在一端用 Git 手动将**逐项审查过的**名单外路径移出索引（`git rm --cached -- <已审查的文件>`，保留执行端的文件），将 `.gitignore` 和这些索引删除作为单独迁移提交，核对暂存差异后再手动推送。不要用整目录删除代替逐项审核。插件不会自动完成迁移。
4. 另一端先确认设置备份可恢复，再手动获取并合并迁移提交；Git 可能从工作树删除此前跟踪的名单外文件。随后从各自备份恢复需要的本机文件，并核对它们仍被忽略。**已有 Git 历史不会被改写或删除。** 若另一端已有白名单设置，先对照备份与远端版本决定保留哪一份，不覆盖自己尚未保存的配置。
5. 两台电脑都开启“同步 Obsidian 便携设置”后，再从各自的 Obsidian 主动执行一次“立即同步 Git”，检查结果。设置为关闭并不会解除已有跟踪：只要目标分支还跟踪白名单设置，关闭的一端就会暂停；要改回纯笔记模式，应先备份，并按相同迁移流程处理白名单路径。

### 冲突处理（手动）

不同文件或同一文件的不重叠改动通常由 Git 合并。Git 无法合并时，插件暂停并保留冲突现场，**不会**中止合并、重置或选择一侧。用命令面板或插件设置页的「查看 Git 冲突详情」可反复查看冲突路径、双方提交 ID 和处理步骤。双方修改分别保存在：

- 合并前本地提交：`localCommit`（同步结果与提示消息中给出）；
- 获取到的远端提交：`remoteCommit`（同步结果与提示消息中给出）。

可这样查看两份原内容。命令只读，不改变当前文件；请把示例中的提交 ID 和路径换成实际值，并保留引号以支持空格：

```bash
git show '<localCommit>:notes/your-note.md'
git show '<remoteCommit>:notes/your-note.md'
```

如果重启后提示里不再显示提交 ID，可在**合并仍未完成且未切换 HEAD**时运行 `git rev-parse HEAD MERGE_HEAD`，输出的第一行是合并前本地提交，第二行是正在合并的远端提交。对重命名或删除冲突，用 `git status` 确认两端路径，某个版本中可能不存在该文件。图片等二进制附件不要当文本合并：从两边分别导出到 Vault 之外的不同文件，再决定保留哪一份，或在 Vault 内用不同文件名保留两份。

解决步骤：

1. 在 Obsidian 或编辑器中编辑冲突文件，删除冲突标记并保留想要的内容。
2. 在 Vault 根目录执行：

   ```bash
   git status
   git add <已解决的文件>
   git commit
   ```

3. 回到 Obsidian 点击 “立即同步 Git” 或等待下一次触发。插件会继续获取、推送。
4. 在解决并提交之前，后续触发只会检测到进行中的合并/冲突并暂停，不会重复提交、合并、推送或改动冲突文件和暂存区。

### 离线与推送被拒绝

远端不可达（例如断网、远端路径暂不存在、认证临时失败）时：本次仍会把本地笔记改动提交到本地分支以便保留，返回“网络或远端不可用”，不更新上次成功时间；恢复后再次同步会把保留的本地提交推送。若推送因远端已有新提交或钩子而失败：本地提交保留，返回“推送被拒绝”，下次同步重新获取并合并后再试，绝不强推。

## 插件更新（可选，独立来源）

更新功能默认不指定任何仓库，也不会从笔记远端推断。启动时如果未配置更新仓库，只会提示如何配置，不访问样例仓库。若 v0.3.0 或更早版本检查 GitHub 更新时收到 HTTP 403，请先手动安装 v0.3.1；它使用通用 `User-Agent`，不发送用户凭据。要启用：

1. 本插件的独立发布源为 `123kaze/auto-sync-obsidian`。官方构建可在设置中手动填写这个值；如果你自行维护构建，请配置自己信任的公开发布仓库。不要填写私有笔记仓库。
2. 每次发布使用稳定的 GitHub Release（非草稿、非预发布），`tag_name` 为 `vX.Y.Z` 或 `X.Y.Z`，并上传固定文件名的资产：
   - `manifest.json`（必需）
   - `main.js`（必需）
   - `styles.css`（可选）
3. 资产需由 GitHub 提供 `digest`（`sha256:<64 位十六进制>`）；缺失、格式错误或与下载内容不符会拒绝。GitHub 会对每个 Release 资产计算摘要，本插件不依赖额外的校验清单文件。
4. 在插件设置 “可信发布仓库” 填写 `owner/repo`（或 `https://github.com/owner/repo` 会被规范化为 `owner/repo`）。不要填写样例或未信任仓库。

启动时若已配置且开启 “启动时检查更新”，会请求该仓库最新稳定 Release，并检查：

- 版本严格为 `x.y.z`；仅当发布版本 **高于** 当前插件版本才视为可用更新（同版本或更旧不降级）。
- 发布 `manifest.json` 的 `id` 必须等于 `obsidian-git-sync`，`version` 必须等于发布标签版本，`name` 非空。
- 平台：`isDesktopOnly` 必须为 `true`；更新器只在桌面平台运行。
- 最低 Obsidian 版本：`minAppVersion` 必须 ≤ 当前 Obsidian API 版本（否则拒绝并提示所需版本）。
- 资产 URL 必须为 `https://github.com/<owner>/<repo>/releases/download/...` 且文件名匹配。
- 尺寸：`manifest.json` ≤ 64 KiB，`main.js` ≤ 5 MiB，`styles.css` ≤ 1 MiB；声明尺寸必须与实际下载字节数一致。
- 完整性：每个资产的 SHA-256 必须与发布资产摘要一致。
- 检查阶段（仅检查）只下载发布 JSON 与 `manifest.json` 以验证版本/插件 ID/平台/最低 Obsidian 版本，**从不下载 `main.js` 或 `styles.css`**；这两个资产只在显式应用更新（或已开启自动应用）时才下载并校验实际字节。
- 更新请求有响应大小上限和超时；重定向逐跳检查，仅批准 GitHub 发布下载所需的 `github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`（发布 API 仅允许 `api.github.com`），拒绝其他主机、明文降级、认证信息、非 443 端口及过多/循环重定向。

**自动应用是显式加入（opt-in）**：默认关闭。开启 “自动下载并应用更新” 后，启动检查发现已通过验证的新版本会自动应用；关闭时仅提示，不下载 `main.js`/`styles.css`。设置页和命令 “检查并应用插件更新” 可手动显式应用（即使未开启自动更新）。

应用过程：先下载并在临时暂存目录写入、回读校验；把当前 `manifest.json`、`main.js`、`styles.css`（如存在）复制到插件目录内的持久备份目录 `<Vault>/.obsidian/plugins/obsidian-git-sync/.obsidian-git-sync-backup/<version>-<id>/` 并回读比对；在第一次替换任何插件文件之前，先写入并回读校验固定名称的待安装日志 `<Vault>/.obsidian/plugins/obsidian-git-sync/.obsidian-git-sync-backup/pending-install.json`。只写入这三个固定文件（`manifest.json` 最后替换），绝不触碰 `data.json` 或其他文件；每个文件写完后再次校验。任何一步失败都会从备份回退已替换文件并删除本次新增的插件文件，返回失败信息；备份目录与日志按需保留在插件目录内。若进程在替换期间被终止，下次启动（以及新的检查/安装前）会校验该日志、固定文件名、持久备份目录和备份 SHA-256，只恢复固定的插件文件并清理临时文件，结束后删除日志；`data.json` 始终不会被读取、恢复或删除。即使直接调用 `apply`，也会校验暂存 `manifest.json` 的插件 ID、目标版本、最低 Obsidian 版本与 `isDesktopOnly`，并拒绝重复应用或降级到不高于当前磁盘版本的版本。

- 更新在当前 Obsidian 会话中**不会立即生效**，提示会说明需重启 Obsidian；插件不使用未公开的重载 API。
- 手动恢复方法：按提示中的备份目录（位于 `<Vault>/.obsidian/plugins/obsidian-git-sync/.obsidian-git-sync-backup/...`）把旧的 `manifest.json`、`main.js`、`styles.css` 复制回 `<Vault>/.obsidian/plugins/obsidian-git-sync/`，或从可信发布页重新下载对应版本文件，然后重启 Obsidian。设置保存在 `data.json`，全程不会被更新覆盖，也不会被复制进备份目录。
- 信任边界：资产摘要和 `manifest.json` 都来自同一个已配置的发布源；这能发现传输损坏、尺寸不符和与发布元数据不一致的内容，但**不能**抵御该发布仓库/发布账号本身失陷。请只配置你信任的发布仓库并保护其账号与发布流程。
- 已知限制：`main.js`/`styles.css` 的内容校验只能在应用阶段下载后完成；检查通过不代表后续下载一定成功。重定向批准主机列表是固定的，若 GitHub 更改发布下载域名需更新插件版本。更新使用 Node HTTPS 直连（不走 Obsidian `requestUrl` 的代理/会话设置），在需要代理的网络中可能无法检查/下载。插件目录内的备份会随每次应用累积，不会自动清理，旧版本文件不会加密。同步侧在联网等待期间若外部进程持续修改仓库，复检只能降低而非完全消除竞态；插件从不重置或清理用户暂存区。

## 测试与验证范围

测试位于 `tests/`，使用真实 Git 和临时目录（每个用例独立的 bare 远端与 A/B 两个克隆），Git 配置与全局/系统配置隔离，不访问网络、不使用真实 Vault 或凭据：

- `tests/git-sync.test.ts`：A 新增 Markdown 与二进制 PNG 附件、B 校验内容与二进制字节；重命名/删除；A/B 修改不同笔记交错合并（区分快进与合并提交并核对双方与远端同一 tip）；同一行冲突保留双方提交与冲突现场且重试不改动；本地远端缺失模拟断网保留本地提交并恢复；用户暂存区不被修改；手动 merge/rebase/cherry-pick 进行中暂停；本地/远端/未忽略及混合大小写 `.obsidian/` 排除、暂停与远端树回归；推送被拒绝保留本地提交并重试；远端多 URL、fetch/push URL 不一致、镜像配置、合并时不覆盖本地忽略文件、标签不随推送、暂存竞争（含离线路径）与记录 Git 参数确认不调用 `pull`、`stash`、`reset`、`clean`、`rebase`、`--abort`、`--force` 等。
- `tests/preflight.test.ts`：非 Git 目录、非仓库根目录、缺少上游、分离 HEAD 暂停。
- `tests/core.test.ts`：协调器串行、运行中触发合并、卸载取消待处理、错误转换；启动/定时/保存防抖/离开笔记触发与关闭；状态跟踪与“失败/暂停不更新上次成功时间”；设置清洗（包括默认关闭的便携设置同步开关）。
- `tests/release-updater.test.ts`：模拟 HTTP 与临时文件验证版本/插件 ID/平台/最低 Obsidian 版本/尺寸/摘要、URL 与拒绝条件；仅检查不下载 `main.js`/`styles.css`；响应大小上限、超时、批准/拒绝重定向；成功应用保留 `data.json` 并在插件目录内留下持久备份；中途失败回退替换和新增文件；拒绝写入 `data.json` 或非固定插件文件；中断后由待安装日志从持久备份启动恢复且不改动 `data.json`；直接调用 `apply` 校验暂存 manifest 并拒绝重复应用或降级磁盘上已有版本。

v0.3.0 类型检查、打包和全部 88 项测试均通过。v0.2.0 全部 80 项测试通过。隔离的两个 macOS Obsidian Vault 验证了设置开关的默认行为、开启后手动推送白名单文件和另一端启动同步接收设置。v0.1.0 另实测手动、启动、定时、Cmd+S、切换和关闭笔记、成功时间持久化，以及启动恢复部分更新。未在 Windows、真实 GitHub 私有笔记仓库或正式 Release 上运行同步或更新验收。命令与证据见 [验证台账](docs/metrics.md)。

## 排障速查

| 现象 | 处理 |
| --- | --- |
| 状态显示“找不到 Git” | 在设置填写 Git 绝对路径；确认终端 `git --version` 正常 |
| 暂停：“暂存区已有更改” | 在插件外 `git status` / `git commit` 或取消暂存后重试；插件不会改写用户暂存区 |
| 通知/状态提到 `.obsidian` 被跟踪 | 在插件外处理跟踪关系并提交；检查 `git ls-files -- .obsidian/` |
| 暂停：“Git 操作进行中” | 在终端完成或处理当前 merge/rebase/cherry-pick 等操作后重试；插件不会自动中止 |
| 暂停：“缺少上游分支” | 在终端设置当前分支上游；插件不会改远端或分支配置 |
| 合并冲突 | 手动解决并 `git add` / `git commit` 后再同步；两份原内容可按上文从 `localCommit` / `remoteCommit` 查看 |
| 同步失败“网络或远端不可用” | 本地改动已保留为本地提交；恢复网络/认证后再次同步 |
| 同步失败“推送被拒绝” | 本地提交已保留；下次同步会重新获取、合并再推，不会强推 |
| 启动提示未配置更新仓库 | 在设置中填写单独的可信公开仓库 `owner/repo`；不需要更新可留空 |
| 更新拒绝 | 查看通知中的原因（版本、插件 ID、平台、最低 Obsidian 版本、尺寸、摘要、URL）；不会破坏当前安装 |
| 更新应用后未生效 | 重启 Obsidian；设置 `data.json` 不会被覆盖，失败时按提示备份目录手动恢复 |

## 相关文档

- [设计概览](docs/design/overview.md)
- [开发指南](docs/dev-guide.md)
- [验证台账](docs/metrics.md)
- [项目计划](docs/plan.md)
- [排障记录](docs/troubleshooting.md)
- 项目根目录的开发规范文件
