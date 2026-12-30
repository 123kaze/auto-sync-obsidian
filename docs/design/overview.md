# 插件设计

状态：v0.3.0 已构建，通过本地 Git 与自动化验收。隔离 macOS Obsidian 和发布的实测范围见 [验证台账](../metrics.md)，后续工作见 [计划](../plan.md)。

## 设置同步开关（v0.2.0）

关闭：保留 v0.1 的笔记模式，不同步 `.obsidian/`。开启：两端使用同一配置，仅放行根目录精确小写 `.obsidian/` 下 9 个精确白名单常规 JSON 文件（Git `100644`）；策略在预检（本地索引）、暂存（父目录必须是真实目录、最终路径必须是常规文件）、远端提交树（顶层/递归模式/类型检查）及推送前固定提交/索引检查中一致执行。不迁移：设备布局 workspace、plugins/插件代码与数据、community-plugins、themes、snippets、缓存、符号链接、gitlink、混合大小写路径及列表外文件。自定义配置目录（`configDir !== '.obsidian'`）无论开关均暂停，避免被当作普通笔记。两端应先备份已有 `.obsidian/`、在 `.gitignore` 忽略整个配置目录并仅放行白名单后再开启；处理当前已跟踪文件需在插件外进行。从索引移除不会清除旧 Git 历史，也不会主动删本机文件，但其他克隆拉取删除提交时可能移除以前跟踪的文件。切换开关本身不改写历史、不清理索引、不上传整个目录。`src/git/obsidian-policy.ts` 是白名单定义；预检还会在已跟踪设置被替换成非普通或可执行文件时暂停，保留正常文件删除的同步。`git rev-list` 枚举固定远端提交尚未包含的本地待推历史，逐提交检查树；排除文件即使曾加入、后删除，也不能随未发布提交推送。首次推新分支时检查该分支全部历史；已在同步分支历史中的条目不追溯，不承诺从远端清除旧文件。

## Git 同步流程

1. 验证桌面 Vault 路径确为 Git 根、HEAD 是本地分支且配置了明确的远端与同步分支。检测暂存区，以及合并、变基、拣选、回滚等正在进行的 Git 操作；冲突时列出文件。无法确认安全时退出，不改现场。
2. 只将 Vault 内非忽略的工作树增删改加入本地同步提交（包含附件、重命名和删除）；默认排除根 `.obsidian/`，显式开启时仅放行上述白名单。保留 Git 忽略规则和用户暂存内容；若本地索引或即将合并的远端提交树跟踪当前策略不允许的路径，提示先处理，不擅自清理。分清未跟踪文件、已跟踪文件和 staged changes。
3. 获取明确的远端分支到固定的提交 ID，然后显式合并，允许快进。若双方各有提交，正常生成合并提交。不得强推、自动 stash/abort、自动挑选冲突一侧，或根据远端文本拼接 shell 命令。普通推送如果因竞态被拒绝，保留本地提交，下次重新获取再试。
4. 无法自动合并时保留 Git 冲突现场，报告冲突文件，提供手动解决、提交后重试的说明；本地和远端版本分别存在合并前提交和获取到的提交中。断网或推送失败保留本地提交；不更新成功时间。非冲突的 Git 错误应与暂停区分。

子进程用固定参数边界和无 shell 模式；可靠解析带空格、换行或 Unicode 的 Git 路径；关闭交互式终端询问并限制等待时间。尊重本机既有认证，不保存令牌。桌面 Git 路径缺失时优先提供可配置可执行文件路径和说明。仅支持用户信任的 Vault Git 仓库；不声称隔离外部 Git 或编辑器操作。

## Obsidian 触发器

启动布局就绪时同步；默认每 10 分钟同步（可改或关）。手动命令、可选保存和离开笔记均调用同一个协调器。保存触发保留 Obsidian 原键盘行为，支持 Ctrl+S / Cmd+S，给编辑器落盘时间；离开仅对实际的 Markdown 视图切换或关闭触发，不能把 App 退出时完成上传作为保证。节流合并短时重复事件；运行中可以合并待处理请求，但不能重叠执行。卸载取消尚未启动的定时器和监听器，不粗暴杀掉已开始的 Git 操作。设置和状态栏展示上次成功时间、最近错误/暂停、冲突路径。

### v0.3.0 自动触发与冲突详情

- 笔记或附件落盘的事件停歇约 5 秒后，`src/core/triggers.ts` 通过 `GitSyncService.hasPendingWorktreeChanges()` 检查仍待同步的本地文件。同一个路径策略用于只读探测与暂存，避免对忽略或 Git 合并刚写回的干净文件重新跑同步。同步中的事件推迟到结束后检查，不依赖是否检测到键鼠输入来判断改动来源；过期探测结果不会抢占更新的事件。
- Obsidian 窗口内最后一次可信输入后闲置满 60 秒触发一次；继续闲置不重复，恢复操作才重新计时。它不是系统级监控，不记录按键内容。关闭应用后不承诺继续上传。已有显式设置保留；旧版明确关闭保存触发且尚无文件变化配置时，升级不自动开启文件变化触发。
- 后台成功不弹通知。`src/conflict-modal.ts` 用公开 Obsidian Modal 显示路径、合并前 HEAD 和 MERGE_HEAD；重试或重启后依然可通过只读 Git 状态恢复冲突信息。它不自动挑选或覆盖任何一侧。

## 插件更新

更新目标与私有笔记仓库分离。每次启动检查已配置的可信 GitHub 发布仓库；未配置时提示如何指定，不使用样例仓库，不从笔记远端推测。从稳定 Release 读取固定名字的发布文件，比较版本、校验插件 ID、平台/最低 Obsidian 版本、资产尺寸和发布完整性。自动下载/应用由用户选择加入；只写明确的插件文件，不覆盖 `data.json`，不自动远程执行脚本，不使用未公开的插件重载 API。先暂存并验证；安装失败时回退，并说明重启生效及手动恢复方法。不要宣称同一发布中的校验清单能抵抗该发布源本身失陷。验证用模拟 HTTP 客户端与临时目录，不发布真实 Release。

| 否决的方案 | 原因 | 替代原则 |
|---|---|---|
| 使用默认 `git pull` 或强推 | 用户 Git 配置可能重写本地提交或抹掉远端提交 | 明确获取、合并与普通推送 |
| 笔记远端同时分发插件 | 同步内容可被误当作可执行更新 | 独立可信发布源，自动应用需显式开启 |
| 应用退出时强制上传 | Electron 关闭时进程可能被结束，且会妨碍退出 | 实时保存/切页触发、定时重试、手动同步看结果 |

## 源码落地约定

- Git 核心：`src/git/runner.ts`（参数数组、`shell: false`、超时、禁交互终端提示）、`src/git/git-client.ts`、`src/git/preflight.ts`、`src/git/sync.ts`。路径解析使用 `-z`；服务只接受 Vault 为工作树根且当前分支有明确上游。
- 暂存区冲突的取舍：用户暂存区非空时预检暂停（`staged-changes`），不提交、不重置用户暂存，满足“遇到用户暂存区暂停并保留现场”。
- 顺序：预检（只读，含 `git remote get-url --all` / `--push --all` 唯一一致 URL 与 `remote.<name>.mirror` 拒绝）→ `ls-remote` + 显式 `fetch` 到 `FETCH_HEAD` 固定提交 → 检查远端提交树是否跟踪 `.obsidian/` → 暂存前再次只读复检用户暂存区、冲突、进行中操作及固定分支/HEAD（在线与离线路径均是）→ 本地同步提交（关闭设置同步时排除全部根 `.obsidian/`；开启时只按白名单策略暂存精确常规 JSON，提交前后再检查树/索引）→ 合并前再次复检 → 对固定提交 `merge --no-edit --no-autostash --no-overwrite-ignore` → 普通显式 `push --no-follow-tags --recurse-submodules=no -- <remote> <local-commit>:refs/heads/<branch>`。获取失败时仍先复检并创建本地提交以保留离线改动，再报告网络失败；远端不可达时不进入合并或推送。任何复检失败都暂停且不重置、清理或改写用户暂存区。
- 触发器：`src/core/triggers.ts` 与 `src/core/coordinator.ts`。保存触发保留 `vault` 的 `modify/create/delete/rename` 事件（Markdown），并在窗口捕获阶段注册非拦截 Ctrl/Cmd+S 监听（不 `preventDefault`/`stopPropagation`），两者共用 1.5 秒防抖；离开笔记使用 `file-open`/`active-leaf-change`/`layout-change` 与 `getActiveViewOfType(MarkdownView)`，按活动笔记文件路径身份比较同窗格切页，0.6 秒合并，只在离开 Markdown 笔记时触发。启动定时同步在工作区布局就绪后开始。
- 状态：`src/core/sync-status.ts` 只在 `success` 结果更新上次成功时间；失败与暂停分别记录。最近成功时间随 `data.json` 持久化并在重载后恢复，`saveData` 写入串行化，避免设置更改与状态写入互相覆盖。
- 更新：`src/update/release-updater.ts` 使用 `/releases/latest`（并再次校验 `draft === false`、`prerelease === false`），要求每个固定资产带 `sha256:` 摘要并校验尺寸；`manifest.id/version/minAppVersion/isDesktopOnly` 全部校验；资产 URL 限 `https://github.com/<configured-owner>/<configured-repo>/releases/download/...`。仅检查时只下载发布 JSON 与 `manifest.json`，从不下载 `main.js`/`styles.css`；响应有大小与超时上限，重定向逐跳按批准主机检查，HTTP 使用 Node HTTPS 以保证限制生效。应用时先暂存并回读校验，校验暂存 `manifest.json` 的 ID/目标版本/最低 Obsidian 版本/`isDesktopOnly`，并把旧插件文件备份到插件目录内 `.obsidian-git-sync-backup/<version>-<id>/`（持久且回读比对）；第一次替换前写入并校验固定名称的 `pending-install.json` 待安装日志，只替换 `manifest.json`、`main.js` 和可选 `styles.css`，不触碰或备份 `data.json`。启动、检查与新的安装前会校验日志并以固定文件名和备份 SHA-256 恢复被中断的安装（不改动 `data.json`）；`apply` 拒绝重复应用或降级到不高于磁盘当前 manifest 的版本。成功后提示重启并保留备份目录供手动恢复。已知限制：应用阶段才能校验 `main.js`/`styles.css` 实际字节，批准重定向主机列表固定，HTTP 直连不走 `requestUrl` 代理，备份不自动清理，摘要仍来自同一发布源，不声称能抵御发布源失陷。
- 插件入口：`src/main.ts`、`src/settings-tab.ts`，仅用公开 Obsidian API（插件更新下载使用 Node HTTPS）；清单声明 `isDesktopOnly: true`。
