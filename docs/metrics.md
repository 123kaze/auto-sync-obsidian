# 验证台账

按倒序记录真实日期、环境、命令、退出码与通过/失败/跳过数；实机与模拟测试分开记录。

## 2026-12-30 v0.3.1 更新兼容性补丁验证

- `npm run typecheck && npm test && npm run build && node --check main.js`：退出码 0，4 个测试文件，89 通过、0 失败、0 跳过，新增对通用请求标识且不发送凭据的回归。`unzip -t dist/obsidian-git-sync-0.3.1.zip` 退出 0，两项内容与生产构建逐字节相同。
- [v0.3.1](https://github.com/123kaze/auto-sync-obsidian/releases/tag/v0.3.1) 已发布为最新稳定版；对应已验源码 `724d9a05fd48bb7073e75e603d0be6c4d5eaee64`。公开后使用 `gh release download` 和 `cmp` 对三项资产逐字节复核，均退出 0。
- 隔离 macOS Obsidian 1.16.2：用含修复的下载器和模拟旧版本的安装清单，连接真实发布源检查并应用 v0.3.1。更新器返回 `applied`，磁盘 `main.js` 与正式资产一致、`data.json` 未变，提示重启并保留备份。该测试不代表 v0.3.0 无需手动度过首次升级。

## 2026-12-30 v0.3.0 GitHub 发布验证

- 稳定版本 [v0.3.0](https://github.com/123kaze/auto-sync-obsidian/releases/tag/v0.3.0) 已发布，`gh api …/releases/latest` 返回 `draft=false`、`prerelease=false`。Git 标签与发布分支的已验源码提交 `19f3b2941ac4b6863f835ae804bbe65c74a4534e` 一致，未推送 `main`。
- 草稿阶段核对 GitHub 记录的三个资产大小及 SHA-256；公开后使用 `gh release download` 重新下载，用 `cmp` 分别对比 ZIP、`manifest.json` 和 `main.js`，全部退出 0，下载 ZIP 的 `unzip -t` 亦退出 0。
- 真实发布后的自动更新复验发现：隔离 Obsidian 内 v0.2.0 检查返回 HTTP 403，70 秒内未安装更新；文件保持 v0.2.0。单独用 Node HTTPS 对该发布元数据发请求，省略 `User-Agent` 时 HTTP 403，提供通用标识后 HTTP 200；参见 [排障记录](troubleshooting.md)。手动下载不受影响。

## 2026-12-30 v0.3.0 发布候选验证

- `npm run typecheck && npm test && npm run build && node --check main.js`：退出码 0，4 个测试文件，88 通过、0 失败、0 跳过（Git 46、更新 19、核心 19、前置检查 4）。
- 单独复跑原首版五项集成验收，筛选命令同 v0.2.0：退出码 0，5 通过、0 失败、83 因筛选未执行。
- `unzip -t dist/obsidian-git-sync-0.3.0.zip`：退出码 0，包内清单和脚本与已测试构建逐字节一致；版本号在清单、包配置、锁文件和兼容表一致。
- macOS / Obsidian 1.16.2、隔离 Vault 与两个 Git 副本：附件落盘 1.8 秒时远端仍未变化，约 5 秒防抖后收到完整字节；关闭文件变化等触发，只保留闲置同步，可信键盘操作后第 54 秒仍未推送，约第 60 秒收到附件。模拟两边编辑同一行后，命令面板打开原生冲突窗口，显示文件及两边完整提交 ID，直接读回两份内容；重试未修改冲突文件与 MERGE_HEAD。桌面驱动退出码 0。连续闲置只触发一次另由可控定时器覆盖。真实笔记库与 Windows 未参与。

## 2026-12-30 v0.3.0 第二轮审阅

- `npm run typecheck`：退出码 2，`src/core/triggers.ts` 的同步值/Promise 分支未正确收窄（TS2345）。测试、构建和脚本语法检查未运行；交实施者修正并复验。

## 2026-12-30 v0.3.0 第一轮审阅

- `npm run typecheck && npm test && npm run build && node --check main.js`：退出码 0，4 个测试文件，83 通过、0 失败、0 跳过；此轮未打包或实机验收。
- 审阅未放行：初版用同步期间是否有输入来猜测文件事件来源，会忽略无键鼠输入的外部附件或延迟落盘，且可能把同步完成后的远端写回误当新编辑。已要求改为用只读 Git 检查可同步工作区变更，并补充回归。冲突详情初版仅走临时通知，尚未提供独立可反复查看的入口。

## 2026-12-30 v0.2.0 便携设置验收

- `npm run typecheck && npm test && npm run build && node --check main.js`：退出码 0；4 个测试文件，80 通过、0 失败、0 跳过。Git 45（含 23 个便携设置相关用例）、更新 19、核心 12、前置检查 4。
- 独立复跑原始五项：`npm test -- -t 'syncs new Markdown|propagates renames|merges changes made to different notes|preserves a same-line conflict|keeps local work and the local commit'`，退出码 0，5 通过、0 失败、75 因筛选未执行。
- macOS / Obsidian 1.16.2、本地裸远端和两个隔离 Vault：A 的便携开关默认关闭，点击状态栏手动同步后远端没有 `.obsidian/` 条目；在真实设置窗口开启再同步后，远端逐字节匹配 `graph.json`，无其他配置文件。B 已启用便携设置，打开 Obsidian 后启动同步收到更新，未覆盖本机插件配置，且 B 的 HEAD 与测试远端一致。
- `unzip -t dist/obsidian-git-sync-0.2.0.zip`：退出码 0，两项内容与同一已测试构建逐字节一致，版本元数据一致。
- 实际部署仅复制 v0.2.0 插件文件并添加精确的仓库本地忽略规则；插件未启用，不属于实机同步验收。真实笔记仓库未迁移、提交或推送；未实测 Windows 或真实 Release。

## 2026-12-30 v0.2.0 便携设置初次复验

- `npm run typecheck`：退出码 0。`npm test`：退出码 1，70 通过、1 失败、0 跳过（4 个测试文件）。`workspace.json` 的远端拒绝用例在临时夹具写入时报 `ENOENT`，未执行到同步断言。串联命令中的 `npm run build` 和 `node --check main.js` 未运行。

## 2026-12-30 v0.1.0 最终交付验证

- `npm run typecheck && npm run build && npm test && node --check main.js`：退出码 0；4 个测试文件、57 通过、0 失败、0 跳过。5 个 Git 双副本场景全部通过；19 个更新相关测试通过，包括中途失败回滚、安装日志恢复和防降级。
- macOS / Obsidian 1.15.1：在合成 Vault 装入最终构建和模拟中断安装记录，通过桌面重载执行启动恢复。逐字节确认旧 `main.js` 恢复、新增的部分样式被移除、`data.json` 保持不变。
- 单独复跑原始五项 Git 验收：`npm test -- -t 'syncs new Markdown|propagates renames|merges changes made to different notes|preserves a same-line conflict|keeps local work and the local commit'` 退出码 0，5 项通过、0 失败、52 项因筛选未执行。
- 本地安装包 `dist/obsidian-git-sync-0.1.0.zip`：`unzip -t` 退出码 0，包内 `manifest.json` 和 `main.js` 分别与构建目录原文件字节一致。
- 第二个合成工作副本 B 也单独用 macOS Obsidian 1.16.2 打开并加载最终插件：启动同步后，B 的 HEAD 与本地裸远端分支一致，逐字节确认收到 A 经手动、定时和 Cmd+S 推送的附件；B 的插件设置文件记录了成功时间。
- 额外用 Electron 外的 Obsidian API 与 HTTPS 模拟器调用已打包 `main.js` 的启动入口，两个场景均通过：默认检查提示有新版本、不请求远端 `main.js`；同一模拟 Release 在显式开启自动更新后下载并安装新版本且保留 `data.json`。未发送任何真实网络请求。
- 未使用实体 Windows、用户笔记仓库或真实插件 Release；发布与真实 GitHub 认证不算已验收。

## 2026-12-30 第四轮验收（更新断电恢复待复验）

- `npm ci --ignore-scripts --no-audit --no-fund`：退出码 0，按现有锁文件重新安装。
- `npm run typecheck && npm run build`：退出码 0。
- `npm test`：退出码 0，54 通过、0 失败、0 跳过。新增忽略文件不被合并覆写、网络等待时手动暂存不会被插件提交、镜像推送暂停，以及仅检查不下载代码、限制重定向/大小/超时。
- 同一 macOS 测试 Vault：关闭启动同步、定时和离开笔记触发，未编辑 Markdown，只新建二进制文件，聚焦编辑器后按 Cmd+S；在本地裸远端核对内容，验证快捷键独立于自动保存也会同步。
- 插件更新安装中断后的启动恢复仍在返修，当前版本仅验证了可捕获安装失败时回退及持久手动备份；未接触真实插件 Release。

## 2026-12-30 第三轮验收（Git 五项全通过）

- `npm run typecheck && npm run build`：退出码 0。
- `npm test`：退出码 0，47 通过、0 失败、0 跳过。五项 Git 双工作副本验收全部通过；另验证远端配置存在多个抓取 URL 或不同推送 URL 时暂停，固定提交推送且不附带标签。
- macOS Obsidian 的同一测试 Vault：换上返修构建后，同标签页切换和关闭当前笔记，分别使本地裸远端收到专用附件；随后插件 `data.json` 中存在成功时间，关闭启动同步并重载后，状态栏仍显示此前的成功时间。
- macOS 定时：设置 1 分钟，关闭启动、保存和切页触发，不点手动；确认裸远端收到专门准备的定时附件。默认 10 分钟的配置值由单测覆盖。
- 新发现的合并保护风险：独立临时 Git 库中，默认快进合并会覆写远端新跟踪、但本地仍忽略的同名文件；传入 `--no-overwrite-ignore` 返回失败并保留本地字节。实现与回归待第四轮。

## 2026-12-30 第二轮返修与 macOS 桌面冒烟测试

- `npm run typecheck && npm run build`：退出码 0，生成 `main.js`。
- `npm test`：退出码 1，41 通过、1 失败、0 跳过。新增笔记/附件、重命名/删除、同一行冲突、远端断开再恢复通过；不同文件双向同步用例卡在快进状态的 `merged` 断言，尚未按完整用例验收。
- Obsidian 1.15.1 / macOS arm64：独立应用配置、两个合成 Vault 工作副本和本地裸远端。A 首次打开后实际收到了 B 预先推送的 `Incoming.md`；点击插件状态栏后，在裸远端直接校验了 A 新增附件的四个原始字节。观察到 Obsidian 窗口及运行中状态；未使用真实用户 Vault 或插件发布源。
- 同一桌面会话：在合成 Markdown 编辑器输入标记并按 Cmd+S，核对裸远端随后包含保存内容；由于 Obsidian 也会自动落盘，未声称这能区分快捷键与自动保存。另只新增一个附件（不会触发 Markdown 保存监听），在原标签页切换到另一篇笔记，7 秒内未收到附件；已交实施 agent 修复同一标签页切换。
- 尚未运行：实体 Windows 上的键盘与窗口验证、真实插件 Release、最终构建的桌面回归。

## 2026-12-30 第一轮返修复测（Git 核心仍未通过）

- 环境：macOS，Node.js 26.14.0，npm 11.21.3，Git 2.56.1。
- `npm run typecheck` 和 `npm run build`：退出码 0。
- `npm test`：退出码 1，30 通过、10 失败、0 跳过；协调器用例已通过，10 项失败均在 Git 集成组。
- 在项目临时双副本夹具中已直接确认：`git ls-tree` 不支持 `:(icase)`；命令退出 128，而且阶段归类把该本地错误误报为网络问题。已交实施 agent 定点修复。

## 2026-12-30 第一轮实现审阅（待修）

| 命令 | 退出码 | 结果 |
|---|---:|---|
| `npm install --ignore-scripts --no-audit --no-fund` | 0 | 安装依赖并生成 `package-lock.json` |
| `npm run typecheck` | 2 | 7 处错误：结果类型未收窄、未标注继承成员的 `override` |
| `npm test` | 1 | 31 通过、9 失败、0 跳过；Git 7 失败、协调器 2 失败 |
| `npm run build` | 0 | 生成 `main.js`（90,010 字节）；单独打包成功不代表五项验收通过 |
| Obsidian 桌面实机与真实 GitHub 发布 | 未运行 | 不以临时仓库和模拟 HTTP 替代 |

临时本地仓库复现：包含 `.obsidian/` 忽略规则时，带 `.obsidian` 排除路径规格的原始 `git add` 返回 1，但索引中已有部分笔记。字面 NUL 路径列表的替代命令在临时仓库返回 0，并保留空格、换行、冒号和方括号文件名。第一轮已交实施 agent 返修。

## 2026-12-30 实现交付（未运行）

- 环境：实现者所处环境无 shell，未执行任何 npm / Git 命令；无实机 Obsidian 操作。
- 状态：**未运行**（实现者 0 条实测记录，不声称任何退出码或通过数；如上级或后续实测补记，请按实际结果覆盖/追加）。
- 待运行命令：

  | 检查 | 命令 | 退出码 | 通过/失败/跳过 | 备注 |
  | --- | --- | --- | --- | --- |
  | 类型检查 | `npm run typecheck` | 未运行 | 未运行 | 需先 `npm install` |
  | 双工作副本与单测 | `npm test` | 未运行 | 未运行 | 仅临时目录、bare 远端与模拟 HTTP |
  | 打包 | `npm run build` | 未运行 | 未运行 | 预期产出 `main.js`，`manifest.json` 在根目录 |
  | 实机桌面 | 两台电脑手动安装并打开 Obsidian | 未运行 | 未运行 | 与模拟测试分开记录 |

- 已编写、待运行的测试文件与覆盖范围：
  - `tests/git-sync.test.ts`：A 新增 Markdown 与二进制 PNG、B 校验字节；重命名/删除；A/B 修改不同笔记；同一行冲突保留 `localCommit`/`remoteCommit` 且重试不改冲突现场；本地远端缺失模拟断网并恢复；用户暂存区不被修改；手动 merge/rebase/cherry-pick 进行中暂停；本地/远端/未忽略 `.obsidian/` 保护；推送被拒绝保留本地提交并重试；记录 Git 参数确认不含强推、stash、reset、abort、pull 等。
  - `tests/preflight.test.ts`：非仓库、非仓库根、缺少上游、分离 HEAD。
  - `tests/core.test.ts`：协调器串行/合并/卸载、启动/定时（默认 10 分钟）/保存防抖/离开笔记触发与关闭、失败或暂停不更新上次成功时间、设置清洗。
  - `tests/release-updater.test.ts`：模拟 HTTP 与临时文件检查版本/ID/平台/最低 Obsidian 版本/尺寸/摘要/URL/HTTP 错误；成功应用保留 `data.json` 与备份；中途失败回退替换与新增文件；拒绝写入 `data.json`。
- 实机验收仍需在 Windows 与 macOS 分别确认：桌面进程 PATH / 绝对 Git 路径、Ctrl+S / Cmd+S 保存触发与按键不被拦截、Markdown 视图切换/关闭事件、状态栏/设置状态显示、更新应用后重启与手动恢复。

## 验收清单（首次实测须覆盖）

集成用例必须使用临时目录中的裸远端和两个独立工作副本，断网用不可用的本地远端模拟；不得使用真实用户 Vault 或凭据。验收包含：

1. A 新增 Markdown 和二进制图片，B 校验文件内容和二进制字节。
2. A 重命名、再删除笔记，B 观察到新旧路径的预期状态。
3. A/B 从同一基线改不同笔记，交错同步后两边都包含两项修改。
4. A/B 改同一行，冲突路径可见；两份原内容可从两边提交恢复，后续触发不修改冲突现场。
5. 远端不可用时同步失败、本地内容或本地提交保留；同一远端恢复后重试成功。

附加防回归：暂存区不被修改、手动合并/变基暂停、`.obsidian/` 与已有忽略规则生效、并发触发不重叠、失败不更新上次成功时间、发布更新验证及失败可恢复。

每次实测倒序追加：日期、环境、命令、退出码、通过/失败/跳过数。实机 Obsidian 与模拟测试分别记录。
