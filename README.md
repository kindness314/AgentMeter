# omp_see

[oh-my-pi（omp）](https://github.com/can1357/oh-my-pi) 的本地用量面板。多个 omp 会话共用一个桌面浮窗和一套统计，可以看今日用量、费用估算和会话状态，也可以逐个查看会话明细。Windows 支持透明置顶和桌面液态玻璃效果。

## Windows 独立只读监控

解压 Windows x64 安装包后双击 `Install.cmd`，从桌面的“本地用量监控”启动。安装到当前用户的 `%LOCALAPPDATA%\Programs\OmpSeeMonitor`，不需要安装 omp、Bun 或 Node.js。升级前从托盘退出，再运行新包的安装脚本。本版会把历史库升级至 v4，记录被后续用量替换的事件标识，防止旧归档重放时重复计入。旧版无法打开升级后的库。如需回退，请在退出后先备份历史目录。初版未签名，使用前请核对压缩包随附的 SHA-256。

独立版会扫描当前用户下的已知来源，按本地自然日统计。首次导入大量日志时，主面板显示当前来源的文件进度和已入库用量，扫描结束后自动显示完整明细。关闭窗口后进程留在托盘，单击图标恢复，右键选择“退出”停止采集。在“设置”中可添加会话目录、移除自定义目录、重扫索引、启用桌面浮窗和托盘速览。速览的占比以今日已知 Token 为分母，不代表剩余额度。

Windows 独立浮窗使用原生液态玻璃，在 GPU 上实时处理桌面画面以生成折射效果，不保存截图。隐藏浮窗时释放折射面板。原生模块不支持当前系统时沿用系统材质。

在“统计”里组合筛选工具、模型、供应商、项目和来源，点分组进入会话，点时间查看原事件标识。用量覆盖仅计有用量记录的事件，未知显示为 `—`。“确认新开的主会话”需要明确的开始记录。历史状态依据最后一条可识别的状态事件，不能据此断定进程仍在线。报告支持复制和保存 Markdown、CSV、JSON，请选择新的文件名。

| 工具 | 默认读取位置（相对用户目录） | 已知限制 |
|---|---|---|
| omp、Pi | `.omp/agent/sessions`、`.omp/profiles/*/agent/sessions`、`.pi/agent/sessions` | omp 优先使用日志，从统计库补录缺失会话和早于已知请求的记录。子会话创建前的补录如与父会话的请求 ID、模型、供应商和用量明细吻合，只计入父会话。费用按估算标记 |
| Codex | `.codex/sessions`、`.codex/archived_sessions` | 支持 JSONL 和已封存的 gzip，缓存读取不重复相加 |
| Claude Code | `.claude/projects`、`.claude/transcripts` | 同一响应的分段保留首条已知总量，较早的空记录可补齐 |
| OpenCode | `.local/share/opencode` | 识别 SQLite 和旧版消息 JSON |
| Gemini CLI | `.gemini/tmp` 下的 `chats` | 使用源文件报告的总量 |
| Cursor | `.cursor/projects` 下的 `agent-transcripts` | 仅提取文件名、项目和修改时间线索，无用量或费用 |
| Antigravity | `.gemini/antigravity*/conversations` 和 CLI 的 `cache` | 支持部分 SQLite 步骤元数据及会话索引。生成记录缺时间时，可从关联的模型步骤核对响应标识和用量明细后取时间。仍无法确定时间的记录跳过，其他请求照常统计。不解密 `.pb` |
| dsh | `.dsh/sessions` | 支持原始及 Zstandard JSONL、部分 SQLite 分段库。v0、v1 按 `seedLength` 跳过继承记录，缺省为 0。同次请求尝试的流式用量与最终结算只计一次 |

上述格式按合成样本验证，真实版本兼容性仍待逐工具核对。含活跃 WAL 的数据库使用内存快照。omp 统计库的镜像与 WAL 合计上限为 512 MiB，其他来源为 256 MiB。omp 支持带标题行的会话日志，优先按日志完整路径关联统计库，忽略 `changes.jsonl` 变更记录。对话日志仅在本机解析，历史库保留统计字段、标识、项目路径和采集位置。移除目录或清理源文件不会删除历史。数据库位于 `%APPDATA%\omp-see-monitor\history\history.db`。独立版不提供旧面板的模型、配置和会话控制接口。

从源码开发时，在项目目录运行 `bun install`、`bun run build:monitor-worker` 和 `bun run monitor`。采集代码更新后需重新构建。用 PowerShell 执行 `scripts/monitor-release.ps1` 生成 `.tmp/release/` 中的安装包和校验文件。

## omp 插件快速开始

需要 Git、[Bun 1.4.4 或更新版本](https://bun.sh/)、可在命令行运行的 `omp`。Windows 是主要验证平台，其他系统的透明效果取决于系统合成器。

```bash
git clone https://github.com/kindness314/omp_see.git
cd omp_see
bun install
omp plugin link .
```

首次安装会下载 Electron。已打开的 omp 会话可运行 `/reload-plugins`，或重启 omp。之后在任意会话中运行 `/dashboard`，即可打开或唤回浮窗。默认不会随会话自动弹出。

完整面板可从浮窗打开，也可访问 `http://127.0.0.1:7317/`。关闭浮窗后，本地聚合服务继续运行。再次打开仍使用同一个共享实例。

## 浮窗与完整面板

| 界面 | 能做什么 |
| --- | --- |
| 简洁浮窗 | 查看已打开会话、异常、待处理、进行中、本轮完成和今日总用量。点击非零的异常或待处理数量可筛选会话。 |
| 标准浮窗 | 查看费用估算、请求和任务数。展开后可查看会话用量、模型和工具明细，编辑任务设置和模型角色，或复制连接地址。 |
| 完整面板 | 查看今日模型分布和近 60 分钟曲线，搜索模型目录，管理供应商和模型覆盖，或切换项目查看 Agent 定义及设置。 |

从标题栏的空白处拖动浮窗。使用收起按钮可将窗口停靠为屏幕边缘的 OMP 标签，点击标签或执行 `/dashboard` 恢复。停靠期间暂停浮窗的数据轮询和备用玻璃采集。

Windows 优先使用 [`electron-liquid-glass`](https://github.com/hicccc77/electron-liquid-glass) 的原生桌面折射，必要时切换到 WebGL 采集。采集画面在本机处理。浮窗跨屏时使用一个主显示器作为折射源，截图和录屏中的玻璃效果取决于捕获方式。

## 如何读懂用量

- **今日用量**按本地自然日统计，由 `stats.db` 和最近 30 分钟有更新的会话日志合并。合并时按会话路径和事件标识去重，数据库通常每分钟同步一次。历史总量和近 60 分钟曲线来自数据库。
- **Token 总量**包含输入、输出、缓存读取和缓存写入，可能与只统计输入、输出的视图不同。
- **费用**是会话记录中的模型价格估算。`*` 表示估算不完整，`—` 表示无法估算。零费用记录可能来自免费请求或缺少报价，实际结算以供应商账单为准。
- **打开会话状态**依据 omp 的会话占用信息和日志里的最近一轮。尚未写入日志的新会话暂时无法识别。近期更新的会话也可能已退出。
- **独立汇总模式**可以看跨会话用量。模型切换需在对应 omp 会话里操作，其他进程的子智能体实时名单不可用。

## 模型与设置

- **刷新模型目录**会通知使用同一模型配置且已连接的 omp 会话。刷新失败时保留上一份可用目录，页面会报告失败。刷新不会改动会话当前选择的模型。
- **任务设置与角色**写入当前全局配置文件，优先使用 `config.yml`，也支持 `config.yaml`。批量保存先校验所提交的字段，然后一次写入。配置变更对后续启动的子智能体生效。
- **供应商和覆盖项**写入 `models.yml`，保留注释并自动备份。设置与模型文件使用与 omp 兼容的锁。供应商表单的 API key 留空时保留已有值。
- **项目 Agent**默认来自当前会话的项目，也可选择一个近期会话查看其项目定义。清除全局模型覆盖后会恢复继承值。

服务只监听回环地址，适合本机使用。面板不会展示明文 API key。

## 故障排查

| 现象 | 检查方式 |
| --- | --- |
| `/dashboard` 命令不存在 | 在插件目录执行 `omp plugin link .`，再运行 `/reload-plugins` 或重启 omp。 |
| 没有浮窗 | 检查 `OMP_HUD` 和 `node_modules/electron/dist`。Electron 缺失时重新执行 `bun install`。 |
| 已连接，但用量空白或延迟 | 打开 `http://127.0.0.1:7317/api/health`。`ready: false` 表示用量尚未就绪，`collection` 提供最后成功时间、快照年龄和错误。采集线程停滞时服务会尝试恢复，并保留上次可用数据。 |
| 两个 profile 显示了同一份数据 | 同一端口使用最早启动服务的 profile。需要分别查看时，为各 profile 设置不同的 `OMP_DASHBOARD_PORT`。 |

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `OMP_DASHBOARD_AUTOSTART=1` | omp 会话启动时自动打开浮窗。 |
| `OMP_HUD=0` | 仅启动本地服务，使用浏览器查看完整面板。 |
| `OMP_DASHBOARD_PORT=7317` | 设置插件使用的共享端口。该端口被其他服务占用时会报错。 |
| `OMP_DASHBOARD_STATS_DB` | 指定统计数据库路径。 |
| `OMP_DASHBOARD_CONFIG_FILE` | 指定设置文件路径。 |
| `OMP_DASHBOARD_MODELS_FILE` | 指定模型文件路径，模型目录直接读取该文件和覆盖项。 |
| `OMP_HUD_DEBUG_PORT` | 为 Electron 启用本机调试端口。 |

## 开发与测试

```bash
bun run src/standalone.ts --port 7400 --strict-port
bun test
bun web/dashboard.browser-test.cjs
```

第一条命令单独运行本地服务，可访问 `http://127.0.0.1:7400/` 或 `/hud.html`。浏览器回归脚本使用已安装的 Electron 和隔离数据。聚合与 HTTP 服务位于 `src/`，桌面窗口位于 `desktop/`，界面位于 `web/`。
