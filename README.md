<h1><img src="docs/images/workdaddy-app-icon-rounded.svg" alt="" width="40" height="40" align="absmiddle">  WorkDaddy</h1>

**语言：** [简体中文](README.md) · [English](README_en.md) · [日本語](README_ja.md)

> **WorkDaddy 是 WorkBuddy 国内版（Windows）的桌面端增强助手：多账号独立备份与一键切换、会话迁移、模型管理、主题外观、自动化任务，以及固定主账号的个性化与长期记忆同步。账号与配置全部留在本机。**
> 本机回环 CDP 注入 · 不修改官方安装包。

WorkDaddy 通过 **Chrome DevTools Protocol (CDP)** 连接运行中的 [WorkBuddy](https://www.workbuddy.cn/) 国内版桌面端（profile：`workbuddy-cn`，Windows 10/11），注入本地面板并在本机提供 HTTP 服务；不修改官方安装包、二进制或签名。

![License](https://img.shields.io/badge/license-AGPL--3.0-blueviolet)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-lightgrey)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-green)

> [!NOTE]
> **项目来源**：WorkDaddy 最初由 [babygoton/WorkDaddy](https://github.com/babygoton/WorkDaddy) 创建，后续由社区分支 [Ghost64847/WorkDaddy](https://github.com/Ghost64847/WorkDaddy) 延续维护；本仓库是独立维护版本（当前 1.6.7），遵循 AGPL-3.0-or-later 许可。

> [!IMPORTANT]
> **维护范围**：本仓库仅开发与维护 **WorkDaddy（WorkBuddy 国内版 `workbuddy-cn`，Windows）**；不开发或发布其他产品。运行环境为 Windows 10/11 + WorkBuddy 国内版。

---

## 当前版本（1.6.7）

- **本地模型 API（模型网关）**：在「模型」页新增「本地模型 API」卡片与弹窗，可一键开启并复制地址与本地 API Key。开启后在本机 `127.0.0.1` 提供 OpenAI 兼容 `/v1/chat/completions`、Anthropic 兼容 `/v1/messages`、OpenAI Responses `/v1/responses` 与 `/v1/models`，供 Claude Code、Codex、CC Switch、DeepSeek Harness 等客户端接入；请求使用当前 WorkDaddy 账号的登录态与积分转发到 WorkBuddy 官方云端，鉴权、限流、计费与风控仍由官方完成。默认模型为 `deepseek-v4.1-flash`，Claude / Codex 的模型名会自动映射到默认模型；切换账号后新请求自动跟随新账号，无需更换 Key。仅本机可访问，日志不记录提示词与密钥。客户端传入的思考强度（OpenAI `reasoning_effort`、Codex `reasoning.effort`、Claude Code `thinking.budget_tokens`）会映射为上游 `reasoning_effort`（low / high / max）；未指定或为 none 时按不思考发送。网关弹窗会显示当前账号的剩余积分与今日消耗，请求记录标注上游实际模型与免费通道；每次请求完成后后台会合并刷新当前账号积分与今日用量。
- **限时免费模型各账号额度**：在账号页把鼠标移到（或点击固定、键盘聚焦）「限时免费」整条，会一次性弹出全部限时免费模型 × 全部账号的剩余免费额度（每个模型一段，列出所有账号，如「剩余 100% · 约 22 小时后重置」「剩余 0% · 暂时用完」「消耗积分中」；用完、登录过期或查询失败的条目也照常列出，不隐藏），额度由各账号自己的登录态向官方额度接口查询；鼠标移出或按 Esc 关闭。
- **同步个性化（固定主账号）**：在「账号设置 → 同步个性化」中，所有账号共用主账号的个性化设置与长期记忆档案（User Memory Profile，`~/.workbuddy/memory/<uid>_memory.md`）。仅主账号的修改会同步到其他账号；切换账号、更换主账号或保存设置时，其他账号副本会被主账号内容覆盖并自动备份。
- **主账号始终可选、回显与更换**：「主账号（个性化设置来源）」选择器始终显示并回显当前主账号；在「各账号独立」模式下直接选择主账号会自动切换为「所有账号共享」。主账号档案不可用时回退到共享基准副本，不阻断切换。
- **长期记忆档案同步**：目标账号的 `RAW_JSON` 中 `uid` 改写为目标账号，主账号自身档案不改写；备份保存在 `%APPDATA%\WorkDaddy\persona\backups\<uid>-memory\`，共享基准快照为 `persona\shared-memory.md`。
- **修复与适配**：修复已完成个性化设置的账号被误判为「未设置」（兼容新版保留 `BOOTSTRAP.md` 且无 `onboardingCompletedAt` 的账号目录）；修复当前对话消耗的积分未实时显示；适配 WorkBuddy 5.12+/5.13+ 版本化主程序识别。
- **兼容 WorkBuddy 5.14.2+**：官方 5.14.2 起会在启动时移除 `--remote-debugging-port` 等调试开关。WorkDaddy 启动该版本时自动以开发调试环境运行以保留 CDP 注入，并把开发版登录文件（`workbuddy-desktop-dev.info`）与常规登录文件双向同步，账号备份、切换与退出登录继续生效。
- **自动会话同步耗时预估**：切换账号后的自动同步会在开始时先根据计划同步的会话数据量预估总耗时，并在会话页同步进度条和右下角同步提示中显示「预计约需 …」；后续同步使用历史实测吞吐校准预估，样本不足时显示「剩余时间计算中」。
- **免费限时模型提示**：账号页账号列表顶部新增一条提示，读取 WorkBuddy 本地产品配置缓存，列出当前处于免费有效期内的限时免费模型名称（如 Hy4.1 flash、GLM-5.3-Flash）；并在每个模型后显示当前账号的剩余免费额度百分比与距额度重置的倒计时（如「剩余 85% · 约 2 小时后重置」，用完显示「暂时用完」，消耗积分时显示「消耗积分中」），数据由当前账号凭据向官方额度进度接口查询；无可用免费模型时自动隐藏。
- **切号前体检**：点击切换账号时先弹出目标账号体检弹窗，汇总登录凭据有效期、缓存积分、模型限制、当前免费模型额度、会话同步范围与同步个性化模式，确认后才执行切换。
- **账号分组标签**：账号设置（固定顺序列表）中可为每个账号填写不超过 24 字的分组/标签，显示在账号卡片上；保存为空即清除。
- **完整迁移导出**：导出账号时可勾选「同时包含个性化与本地设置（完整迁移）」，加密导出文件除账号备份外，同步包含账号备注/分组/排序、同步个性化文件与共享记忆基准、各账号长期记忆档案，以及当前主题、遮罩、休眠与背景模糊等本地设置；导入时自动恢复。

---

## 它能做什么

- **方便切换账号**：每个账号独立备份，点一下就切，再也不用每次扫码。
- **无感登录新账号**：「登录新账号」支持免退出 OAuth 授权——不退出 WorkBuddy，在浏览器完成扫码后新账号自动加入列表；也可选传统的「假退出」方式回登录页扫码。
- **账号导入导出**：把全部账号备份加密导出，在另一台电脑安装 WorkDaddy 后一键导入，方便电脑之间迁移账号。
- **成长计划与活跃状态**：查询成长任务进度、当日签到和活跃状态、连续活跃天数，以及 Buddy 解锁和旅行状态。
- **Token 和积分用量统计**：按天查看 Token 与积分消耗，支持按账号筛选，并显示模型和账号用量排行。
- **积分不足时的账号切换建议**：当前账号积分不足时提示可用账号，方便继续工作。
- **模型频率限制与预计解封时间**：检测到模型限流后，在账号页展示受限模型及预计解封时间。
- **逐账号自动保活**：内置任务默认不自动运行；打开任务行的「自动运行」开关后，每天 09:00（错过的当天会在客户端加载或打开面板时补跑）逐个检查账号今日活跃状态，只对未活跃账号切换并发送一条消息；会话自动选用菜单里第一个免费模型，并统一收进侧栏「每日签到」分组，结束后恢复原账号。
- **自动化任务**：从 GitHub / Gitee 公开仓库发现并导入任务，或用自然语言让 WorkBuddy 创建任务；支持编辑、手动、事件和定时触发，以及运行日志、停止任务和 JSON / ZIP 导出。
- **权限弹窗免打扰**：真正的零决策弹窗弹出，可以放心开启任务后睡觉。
- **暂存提示词**：输入框边上一键把草稿「暂存」到待发送队列——图片 / 文件 / 引用原样保留，择机发送。
- **切换精美主题**：接管主题提供跟随系统、浅色、深色、护眼绿、赛博紫、毛玻璃六种外观；「跟随系统」随系统深浅色自动切换，毛玻璃支持预设壁纸、自定义图片壁纸和视频壁纸（MP4 / WebM，静音循环、窗口切后台自动暂停），关闭接管后恢复客户端原生主题。
- **账号间会话迁移**：自动或手动跨账号复制会话，跨账号继续接龙。
- **会话分支**：在「增强」页开启后，任意一条回复都能从此处开始新会话——复制到该条回复为止的聊天内容，原会话保持不变。
- **模型切换更便捷**：解决 WorkBuddy 不支持添加多个同名模型的问题。
- **防止电脑休眠**：睡前任务未完成，开启休眠模式，任务结束后自动切换成允许休眠。
- **异常中断会话自动继续**：AI 回复因网络波动、超时等原因中断时，自动让任务继续执行。
- **快捷短语**：常用语存进面板，输入框操作栏一键点发。
- **同步个性化（固定主账号）**：所有账号共用主账号的同一份个性化设置与长期记忆档案；仅主账号的修改会同步到其他账号，其他账号的修改不作为来源，切换时被覆盖并自动备份。

---

## 演示

<img src="docs/images/accounts-light.jpg" width="600">
<img src="docs/images/accounts-dark.jpg" width="600">

<img src="docs/images/grow-plan.png" width="700">

![用量统计图](docs/images/usage.png)

![界面预览图](docs/images/pannel-enhance.png)
![界面预览图](docs/images/pannel-robot.png)
![界面预览图](docs/images/pannel-theme.png)

---

## 安装（Windows）

先安装并登录 WorkBuddy 国内版，再下载 WorkDaddy：

1. 在 [Releases](../../releases) 下载 `WorkDaddy-Setup-x.y.z.exe`
2. 双击安装器，按向导完成安装；默认安装到当前用户的 `%LOCALAPPDATA%\Programs\WorkDaddy`，无需管理员权限
3. 双击桌面快捷方式 `WorkDaddy` 启动，右下角出现机器人按钮即就绪

> 安装包未做代码签名，Windows SmartScreen 可能提示「未知发布者」，选择「更多信息 → 仍要运行」即可。账号备份与运行数据保存在 `%APPDATA%\WorkDaddy`，覆盖安装或升级不会清除。

### Windows 便携版 ZIP

不想安装时，可使用 `WorkDaddy-Portable-x.y.z.zip`：

1. 先安装并登录 WorkBuddy 国内版。
2. 将 ZIP 解压到一个有写入权限的目录，不要直接在压缩包内运行。
3. 双击解压目录顶层的 `Start-WorkDaddy.cmd`；也可以直接运行 `WorkDaddyLauncher.exe`。
4. 需要停止后台服务时，运行同目录的 `Stop-WorkDaddy.cmd`。

便携包不会创建桌面快捷方式或卸载项；账号备份和运行数据仍保存在当前用户的 `%APPDATA%\WorkDaddy`，不会随 ZIP 搬走。安装版与便携版不能同时运行，也不能同时运行两份便携版。便携版不使用面板中的自动更新，升级时先运行 `Stop-WorkDaddy.cmd`，确认旧进程停止后再解压新版 ZIP。需要常驻安装和桌面快捷方式时，请下载 Setup.exe。

### 企业专享版 / VPC 客户端

安装程序会先自动识别本机的 WorkBuddy 国内版客户端，并在安装向导中显示路径和版本；企业版用户点击「浏览」改选自己的 `.exe` 主程序即可，不需要修改配置文件或设置系统环境变量。

选择结果保存在 WorkDaddy 的个人数据目录中。更新安装默认保留上次选择，也可以在安装向导中修改；需要改回官方客户端时，重新运行安装程序并选择自动识别出的官方 `.exe`。WorkDaddy 会锁定所选客户端版本，客户端升级或移动后同样通过安装程序重新确认。

### 会话工作目录恢复

默认不会自动重建已删除的会话工作目录。旧会话需要原目录时，请手动恢复目录；如需启用自动恢复，可在启动 WorkDaddy 前设置环境变量 `WORKDADDY_REPAIR_MISSING_SESSION_WORKSPACES=1`。启用后，缺失目录会被定期重建。

### 从源码构建（开发者）

需要 Node.js ≥ 22.13、Python、Go 与 Inno Setup 6：

```bash
git clone https://github.com/ncbsz/WorkDaddy-xixi.git
cd WorkDaddy-xixi

# 生成 Windows staging ZIP（含内置 Node.js 运行时与 Go 编译的启动器）
WORKDADDY_BUILD_PROFILE=workbuddy-cn WORKDADDY_BUILD_VERSION=1.6.7 \
  WORKDADDY_GO=/path/to/go.exe WORKDADDY_PYTHON=/path/to/python.exe \
  bash scripts/build-win-zip.sh

# 编译 Setup.exe 与 Portable ZIP
powershell -ExecutionPolicy Bypass -File scripts/build-win-installer.ps1 \
  -Profile workbuddy-cn -Version 1.6.7 -IsccPath "C:\path\to\ISCC.exe"
```

产物输出到 `release/windows/`：`WorkDaddy-Setup-x.y.z.exe` 与 `WorkDaddy-Portable-x.y.z.zip`。`*-win64.zip` 仅为安装器构建的临时输入，不作发布包。

---

## 原理

**CDP 注入 · 不改官方安装包**

```
┌─────────────┐  --remote-debugging-port=9222  ┌──────────────┐
│  WorkBuddy  │ <───────────────────────────> │  WorkDaddy   │
│  (Electron) │       Chrome DevTools          │   daemon.js  │
│             │        Protocol (CDP)          │              │
│  渲染进程    │  ←── Runtime.evaluate ────     │  HTTP :47832 │
│  右下角     │      注入 inject.js            │  本地 API    │
└─────────────┘                                └──────────────┘
```

1. **不修改 WorkBuddy 二进制**：用 launcher 启动 WorkBuddy 时多带一个 `--remote-debugging-port=9222` 参数，二进制与签名原封不动。
2. **守护进程通过 CDP 连接 WorkBuddy**：监听登录/认证网络事件 + 文件监听兜底，每次登录/刷新令牌都把当前登录信息按 `account.uid` 备份到稳定目录。
3. **注入界面组件**：`Runtime.evaluate` 把 `inject.js` 推到渲染进程执行，在右下角渲染机器人按钮和多标签页面板（账号 / 主题 / 会话 / 模型 / 增强 / 自动化 / 电脑 / 关于）。
4. **本地 HTTP API**：daemon 在 `127.0.0.1:47832` 起服务，组件通过 fetch 调用（账号切换、主题应用、成长进度查询、权限弹窗开关、休眠控制等）。
5. **数据边界清晰**：账号备份和本地配置保存在本机；按功能访问 WorkBuddy 官方 API（登录、积分）和 GitHub Releases（更新检查，配置 `WBSWITCH_GITEE_REPO` 镜像时同时检查 Gitee Releases），显式执行模型连通测试时会向你配置的模型服务发送请求及对应 API Key。

> 为什么用 CDP 而不是官方插件机制：直接面向运行中的应用实例，事件级感知登录变化，主动注入界面与样式补丁，**官方升级 WorkBuddy 后只要界面没大改就照常工作**。

---

## 使用

### 面板

点击 WorkBuddy 窗口右下角的机器人按钮 → 弹出面板 → 选择操作：

| Tab     | 能做什么                                                                            |
| ------- | ------------------------------------------------------------------------------- |
| **账号**  | 查看账号数、积分、模型频率限制与预计解封时间、当日签到状态、连续活跃天数、成长任务进度及 Buddy 旅行状态；切换、删除或登录新账号；加密导入导出账号备份；在「账号设置」中管理同步个性化与主账号 |
| **主题**  | 接管主题并选择六种外观（含跟随系统），管理壁纸、头像和背景；跟随系统随系统深浅色自动切换                 |
| **会话**  | 按账号和时间筛选会话，批量复制或删除，并设置会话 / 工作空间在切换账号时自动复制                                    |
| **模型**  | 管理当前模型和备选模型，支持备份、复制、编辑、启用、连通测试及批量删除                                             |
| **增强**  | 配置权限免打扰、异常中断自动续接、会话分支、暂存提示词和快捷短语                                                |
| **自动化** | 从 GitHub / Gitee 发现并导入任务、让 WorkBuddy 创建任务，管理触发方式与运行日志，以及 JSON / ZIP 导出          |
| **电脑**  | 允许或持续禁止休眠，也可在所有 AI 任务结束后自动恢复休眠                                                  |
| **关于**  | 查看版本和项目说明、检查并安装更新，以及选择中文或英语                                                                    |

**输入框插件**：在「增强」页分别开启「暂存提示词」和「快捷短语」后，输入框操作栏会显示对应按钮。暂存提示词可把当前草稿（文字、图片、文件、引用等**完整原样**）加入 WorkBuddy 自带的待发送队列，并暂停自动发送；入队后输入框自动清空，内容按会话独立保存，可随时发送、编辑或删除。快捷短语可在增强页新增、编辑和批量管理，并从输入框操作栏一键发送，发送后不会自动删除。

**同步个性化**：打开「账号设置 → 同步个性化」：

1. 选择「所有账号共享主账号」并指定主账号（「各账号独立」模式下可直接选择主账号，会自动切换为共享并勾选）。
2. 保存后，主账号的个性化设置（`IDENTITY.md` / `USER.md` / `SOUL.md` / `MEMORY.md` / 工作区状态）与长期记忆档案（User Memory Profile）会套用到当前账号，并在之后通过 WorkDaddy 切号时同步到目标账号。
3. 仅主账号的修改会作为来源；其他账号的修改会在下次同步时被主账号内容覆盖，覆盖前自动备份到 `%APPDATA%\WorkDaddy\persona\backups\`。
4. 主账号可随时更换；主账号档案不可用时会回退到 `persona\shared-memory.md` 基准副本。

### 自动化

把重复操作保存成任务，例如查询账号积分、按条件显示提醒，或在指定会话发送消息并等待回复。

1. 打开「自动化」页，通过「发现任务」浏览公开仓库中的任务，或使用「让 WorkBuddy 帮我创建」描述需求。WorkBuddy 会在新会话中生成任务，完成后自动加入列表；「查看接口说明」提供当前支持的操作说明。
2. 设置触发方式：手动运行，或在客户端加载、打开面板、页面就绪、账号切换等事件发生时执行；也支持按间隔、每日、每周、每月或指定时间调度。
3. 在列表中启用、停用、编辑或复制任务。手动任务可立即运行，事件和定时任务按配置触发；执行过程中可停止，并通过「运行日志」查看结果和失败步骤。

**任务导入导出**：通过「发现任务」从 GitHub / Gitee 公开仓库导入，导入后保持停用，不覆盖相同 ID 的已有任务；不兼容任务会提示原因。通过批量操作选择任务导出，单个保存为 JSON，多个保存为 ZIP。

#### 提交公开任务

「发现任务」收录 GitHub 和 Gitee 公开仓库中的任务，示例任务 JSON 见 [`examples/automation-packages`](examples/automation-packages)：

1. 新建一个公开仓库，准备好 `tasks/` 目录；
2. 参考示例任务格式，把自己的自动化任务 JSON 放进 `tasks/` 目录（单个文件不超过 1 MiB，每个仓库最多收录 200 个）；
3. 提交改动并推送到 GitHub 或 Gitee；
4. 在仓库描述（简介）里加入关键词 `WorkDaddyAutomationRepository`。

符合约定的仓库会在下一次刷新后出现在「发现任务」列表中（搜索结果有 10 分钟缓存）。导入只读取文件并做兼容性检查，不会执行任务；导入后保持停用，相同 ID 的已有任务不会被覆盖。

任务定义保存在本机，由 WorkDaddy 本地服务执行；定时和事件触发需要服务保持运行，涉及页面交互的步骤还需要 WorkBuddy 客户端可用。任务导出不包含账号备份或运行日志；自动化页不提供本地 JSON / ZIP 文件导入。

### 账号迁移到其他电脑

在账号页右上角使用「导出」和「导入」按钮即可迁移全部账号：

1. 在旧电脑打开 WorkDaddy 账号页，点击「导出」，保存生成的 `WorkDaddy-账号导出-YYYY-MM-DD.json` 文件。
2. 用安全方式把导出文件传到新电脑，并在新电脑安装、启动 WorkDaddy。
3. 打开账号页点击「导入」，选择导出文件；导入完成后即可在账号列表中切换恢复的账号。

新版导出会使用你输入的密码、每次导出随机 salt 和 AES-256-GCM 加密；密码不会写入导出文件。文件中仍包含可恢复登录状态的 token，请像保护密码一样安全保存和传输，迁移完成后及时删除不再需要的副本。旧版 v1 导出仍可兼容导入。

---

## 安全与隐私

- **本地数据优先**：账号备份、主题和本地配置不会在后台上传；登录、积分等功能会访问 WorkBuddy 官方 API，自动更新会访问 GitHub Releases（配置 Gitee 镜像时同时访问 Gitee Releases）；显式执行模型连通测试时，会向你配置的第三方模型地址发送请求及对应 API Key。
- **不收集遥测**：WorkDaddy 不上传安装统计、活跃统计、错误报告或使用日志。
- 独立的 `SECURITY.md` 可补充完整威胁模型；未提供时，本节即为安全与隐私说明。

---

## 贡献

- 分支用途：本仓库以 **`main` 为唯一长期分支**；功能、修复与文档改动直接提交到 `main`，推送后由 GitHub Actions 运行语法检查与全量测试。
- 欢迎提交 Issue 反馈问题；代码 PR 请以 `main` 为 base 分支。
- 提交 PR 前请先在本地运行 `node --check scripts/*.js` 与 `node --test test/*.test.js`。

---

## 许可与声明

本项目采用 **[GNU Affero General Public License v3.0](LICENSE)** 开源（`SPDX-License-Identifier: AGPL-3.0-or-later`）。

- 本项目面向本机运行的 WorkBuddy 国内版桌面端做界面与体验增强，**与 WorkBuddy 官方无隶属关系**。
- WorkBuddy 及其商标、官方资源归其权利人所有；本项目未获得其官方授权或认可。
- 第三方主题、壁纸、背景图等素材仅作演示，商用前请自行确认权利。
