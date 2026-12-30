# 开发指南

先读 [项目规则](../AGENTS.md)，随后查 [里程碑](plan.md)、[设计](design/overview.md) 和 [排障记录](troubleshooting.md)。

## 代码地图

- Git 核心（不依赖 Obsidian，可直接用于本地双工作副本测试）：
  - `src/git/runner.ts`：`GitRunner` 接口与 `NodeGitRunner`（`execFile`、`shell: false`、超时、`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`）。
  - `src/git/git-client.ts`：`ls-remote`、显式 `fetch`、固定提交 `merge --no-edit --no-autostash`、显式 `push`；`-z` 路径输出；仅使用明确参数。
  - `src/git/preflight.ts`：根目录/分支/上游/进行中操作/暂存区/冲突/本地 `.obsidian/` 跟踪与工作树文件类型检查。
  - `src/git/obsidian-policy.ts`：便携设置白名单、Git 文件模式及自定义配置目录策略。
  - `src/git/sync.ts`：`GitSyncService` 同步状态机与 `getStatus()`，检查远端提交树与全部待推送提交树。
  - `src/git/porcelain.ts`：解析 `git status --porcelain=v2 --branch -z`。
- 协调与触发（不依赖 Obsidian 运行时）：
  - `src/core/coordinator.ts`：`SyncCoordinator` 串行执行、运行中触发合并、卸载取消待处理。
  - `src/core/triggers.ts`：`TriggerManager` 启动、默认 10 分钟定时、保存防抖、离开 Markdown 视图触发、设置刷新。
  - `src/core/sync-status.ts`：`SyncStatusTracker` 与状态栏/详情文本；`src/core/settings.ts` 默认值与清洗；`src/core/outcome.ts` 结果类型。
- 桌面入口：`src/main.ts`、`src/settings-tab.ts`、`manifest.json`、`versions.json`。只使用公开 Obsidian API；保存触发监听 `vault` 事件而不拦截快捷键。
- 发布更新（不依赖 Obsidian，测试注入 HTTP 与文件系统）：`src/update/release-updater.ts`、`semver.ts`、`types.ts`、`node-fs.ts`；`obsidian-http.ts` 为桌面运行时 Node HTTPS 适配器（不自动跟随重定向，交由更新器逐跳审批）。
- 构建与测试：`package.json`、`tsconfig.json`、`esbuild.config.mjs`、`vitest.config.ts`、`tests/`。锁文件不手工编写；`npm install` 生成的真实锁文件（如果存在）可保留。

## 验证矩阵

以下命令均已运行；每轮具体退出码和通过数见 [验证台账](metrics.md)。桌面实机和更新模拟分别记录。

| 检查 | 命令 / 条件 | 验收信号 |
| --- | --- | --- |
| 依赖与类型 | `npm ci --ignore-scripts`，然后 `npm run typecheck` | 按锁文件安装成功；类型无错 |
| 离线快验 | `npm test`；触发器和更新单测不访问网络 | 协调器单飞/触发关闭、状态不误更新、更新验证/失败回退通过 |
| 双工作副本 | `npm test`；临时目录中的 bare 远端与 A/B 副本，隔离全局/系统 Git 配置，禁用终端凭据提示，无 GitHub 请求 | 五项必测通过，另核对用户暂存区、手动 Git 操作、`.obsidian/` 排除与保护、推送拒绝恢复、记录参数不含禁用命令 |
| 打包 | `npm run build` | 生成根目录 `main.js` 与匹配的 `manifest.json`；如有 `src/styles.css` 一并产出 |
| 实机 | 在两个测试 Vault 手动安装并打开 Obsidian 桌面 | 验证应用启动、命令入口、保存/切页事件、状态显示和更新重启/手动恢复；没有桌面验证就明写未跑 |

把实际命令、退出码和通过数记录到 [验证台账](metrics.md)，不要把 Git 集成通过当作桌面实机通过。

### 公开发布前核对

仅在获得发布授权后执行。先复跑类型检查、测试和构建，并确认 ZIP 内容逐字节对应本轮构建。插件仓库不得与真实 Vault 的远端相同；只纳入审查过的插件项目文件。Release 标签应指向产生这批构建文件的源码提交，不指向无关的默认分支。先创建草稿，上传 `manifest.json`、`main.js`（有样式时还需 `styles.css`）和安装 ZIP；核对上传文件名、大小和 GitHub 返回的 SHA-256 后再公开，最后从 `releases/latest` 验证稳定版本及下载文件。不要上传本机 `data.json`、Vault 数据、测试夹具产物或工具配置。

## 常见坑速查

| 现象 | 下一步 |
| --- | --- |
| `.gitignore` 已写，但 `.obsidian/` 仍被同步 | 先在测试库检查 `git ls-files -- .obsidian/`；忽略规则不排除已跟踪文件，插件会暂停并说明原因。 |
| Git 合并冲突后定时器反复触发 | 只允许更新提示，不能继续提交、合并或推送；在测试中检查冲突文件和暂存区均未变化。 |
| 桌面 App 找不到 Git，终端却正常 | 优先检查桌面进程 PATH；按 README 使用绝对 Git 可执行文件路径，不改系统凭据配置。 |
| 用户先 `git add` 了文件再同步 | 预检会以 `staged-changes` 暂停，保留暂存区；先在插件外提交或取消暂存。 |
| 构建报 `manifest.json` 版本不匹配 | 同步修改 `manifest.json`、`versions.json`、`package.json` 的版本号。 |
