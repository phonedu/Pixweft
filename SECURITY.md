# 安全策略

## 报告问题

- **安全漏洞/隐私问题**：请使用本仓库的 GitHub Security Advisories 私密报告；不要在公开 Issue 中粘贴利用细节、真实作品或令牌。
- 普通 bug：开 GitHub Issue，附版本（`BUILD`）、浏览器/壳/系统、复现步骤与错误信息。
- 不要用真实作品做复现材料；尽量用临时构造的样本。

## 威胁模型与边界

Pixweft 是**本地优先**应用：无账号、无后端、无遥测；工程默认只存在当前浏览器或桌面/Android 壳 WebView 的 IndexedDB，三者数据目录互不共享。跨设备/跨壳通过手动导出 `.pxproj` 或用户主动配置自己的私有仓库（桌面/Android 壳的 Gitee/GitHub，另可选 WebDAV 目录；官网测试入口不作为同步服务承诺）完成。

### 数据在哪里

| 数据 | 位置 | 说明 |
|---|---|---|
| 工程记录/元数据投影 | 当前浏览器或桌面/Android 壳各自 IndexedDB `pixeltool` → `projects` / `projectMeta` | 仅本机本壳；首页只读元数据投影；壳/浏览器间不共享 |
| 恢复快照 | IndexedDB `snapshots` | 最近 3 槽；>8 MiB 不存 |
| 退出草稿 | localStorage `pixeltool:draft` | 页面隐藏/关闭写入，≤1 MiB |
| 自定义主题/背景资源 | IndexedDB `themes` / `themeAssets` | 不进工程、不同步 |
| 偏好/作者档案/追踪台账 | localStorage | 只存本机；作者签名图只用于导出 |
| 本机诊断记录 | localStorage `pixeltool:diagnostics` / `pixeltool:diagnostics:enabled`；桌面壳应用日志目录 `diagnostics.log`（+ `diagnostics.log.1`） | 仅本机、不上传；固定白名单事件与字段，最多 200 条 / 64 KB；桌面日志经 Rust 白名单校验，单文件 2 MB、最多 2 份；不记工程名、路径、URL、凭据、设备标识、错误原文或用户消息；可随时关闭或二次确认清除；预览、复制与诊断包仅在用户主动操作时于本机生成，不自动上传或写入 URL |
| 同步凭据 | localStorage `pixeltool:sync:v2:secrets`（每后端一项，只允许 `token`/`username`/`password`/`accessKey`/`secretKey`/`passphrase` 等扁平字符串字段） | 只存当前壳/浏览器，**无加密**；与状态/基线分开存放，只对目标仓库/WebDAV 服务器授权，可随时撤销或按后端清除；设置页不回显已存 token 或 WebDAV 用户名/密码（留空保存沿用已存值），凭证只放请求鉴权头、不写入 URL/日志/错误/状态/基线 |
| 同步状态/基线 | localStorage `pixeltool:sync:v2:state` | 每后端的仓库配置、基线与上次结果；不含任何秘密 |
| 同步远端 | 用户的私有仓库（Gitee/GitHub）或桌面/Android 壳配置的 WebDAV 目录 `projects/<projectId>.pxproj` | 默认关闭；单工程 ≤2 MiB；桌面/Android 壳的 WebDAV 走 Rust 原生传输（不依赖 WebView CORS，不跟随重定向，保持 rustls 证书与主机名校验，自签证书不绕过）；桌面壳沿用系统信任库，Android 壳原生同步使用内置 Mozilla webpki 根证书（不读取系统额外安装的 CA） |
| 导出文件 | 浏览器下载目录；桌面为用户在原生保存对话框选定的路径；Android 为用户在系统文件选择器选定的文档 | 桌面经 `desktop_save_file` + 原子写盘；打开仅经原生对话框读普通文件（≤288 MiB）；Android 通过 content URI 读写用户选定文档 |
| Android 签名密钥 | 维护者仓库外离线 keystore + CI secrets | keystore 与口令不入库；APK 自签 v2 签名，仅 arm64 侧载 |
| 离线壳/桌面 IPC | 浏览器 Cache Storage；桌面/Android 内嵌资源 | 桌面/Android 不注册 Service Worker；只暴露 `desktop_open_file` / `desktop_open_folder` / `desktop_save_file` / `sync_http_request` / `open_external_url` / `append_diagnostic_log` / `clear_diagnostic_log` / `diagnostic_log_info` / `read_diagnostic_logs` 这组窄化命令（`open_external_url` 只接受 `https://github.com/phonedu/Pixweft` 与 `https://phonedu.github.io/Pixweft/` 前缀的官方链接，拒绝非 ASCII/可疑字符与 `..`，桌面调系统默认浏览器、Android 发 `ACTION_VIEW` Intent；`append_diagnostic_log` 只接收符合 `DiagnosticEntry` 的规范 JSON 行并再次校验事件码/字段/枚举/长度，日志目录固定为应用日志目录、不接收路径参数，桌面按 2 MB × 2 自动轮转、Android 为 no-op；`read_diagnostic_logs` 只读同一应用日志目录中两个固定文件名、跳过非普通文件/超限文件并逐行重新校验，只返回合法行文本与脱敏文件名，Android 返回空列表），无 `fs` 插件/任意路径能力，目录只来自原生目录选择器/SAF 目录树（递归 `.pxproj` 上限 512 个/单 288 MiB/总 512 MiB，不跟随符号链接），Rust 侧清洗文件名并拒绝静默覆盖候选；Android content URI 只来自系统选择器 |

浏览器清除站点数据，或桌面/Android 清除应用数据/卸载，会丢失该壳本机工程、快照、主题与同步凭据；唯一完整的跨设备/跨壳备份是导出的 `.pxproj`。

### 已有缓解

- **恶意 `.pxproj`**：拒绝 ZIP64、路径穿越/绝对路径/反斜杠/冒号/控制字符、重复 JSON 键与重复 ID；限制条目数、单条目大小、manifest/palette 大小、总解压/解码像素与容器大小（详见 [docs/FORMAT.md](docs/FORMAT.md)）。保存前同样执行读取预算检查。
- **恶意 PNG**：魔数识别；限制尺寸/像素/输入大小；16-bit 降为 8-bit；畸形输入拒绝且不改当前文档。
- **导出/署名/追踪 ID**：署名与元数据只作用于导出缓冲/文件，不改文档；追踪 ID 仅透明背景 PNG/APNG/精灵表，明确不承诺抵抗缩放/重编码/裁剪/调色板量化。
- **名称/文本**：工程名、图层名、标签名等通过 `textContent` 进入 DOM，不拼 `innerHTML`。
- **多标签/同步竞态**：后写方另存冲突副本，不静默覆盖；拉取遇绘制/保存/未保存改动会取消并提示。
- **无遥测、无崩溃上报、无第三方分析脚本**；私有仓库同步仅在用户配置后发生。
- **本机诊断记录**：只写独立键 `pixeltool:diagnostics` / `pixeltool:diagnostics:enabled` 与桌面壳应用日志目录，不进入 `.pxproj`、IndexedDB 工程库或同步数据、不自动上传；每条记录按固定事件目录重建，未知事件、非白名单字段、非法枚举、任意文本与消息原文全部丢弃；异常栈只保留同源/同目录应用 `.js` 文件名与行列（`file:line:col`），不保留主机、路径或错误文本；桌面壳写日志前再由 Rust 校验事件码/字段/长度/ASCII 与规范单行，超 2 MB 轮转且最多保留 2 份；界面显示日志目录时将用户主目录替换为 `~`；关闭开关只停止新增记录，清除需二次确认并同时清理壳日志。**诊断预览与导出**：Markdown 报告每次由已清洗条目与固定环境字段重新生成，日志目录只显示 `~` 相对路径（不符合格式的路径一律显示为已屏蔽），不包含作品/工程名、URL、凭据或设备标识；预览可编辑，复制仅在用户点击时调用剪贴板，导出 ZIP 在用户点击时本机生成，`diagnostics-recent.json` 与桌面壳日志会再次按同一白名单逐行清洗，只接受固定文件名与合法行；不上传、不写 URL、不写回工程库或同步数据。
- **同步凭据**：provider 只把令牌或 WebDAV 用户名/密码放进请求鉴权头（WebDAV 为 HTTP Basic），不写进 URL；错误文本与状态统一脱敏（移除已存凭据、URL 凭据与查询参数秘密）；设置页不把已存 token 或 WebDAV 账号密码回显到输入框，保存后即清空输入；保存留空仅对同一后端沿用已存值，新后端留空直接拒绝。系统安全存储评估结论：Web/PWA 与 Android/Android WebView 没有可用的系统级秘密存储，桌面 Tauri 壳接入 Windows Credential Manager / macOS Keychain / Linux Secret Service 需要新增原生命令与跨平台测试，暂不引入，当前以“localStorage 明文 + 不导出/不日志 + 可清除/撤销”为边界（后续单独排期）。
- **离线壳**：浏览器 Service Worker 使用 network-first 与版本号；桌面/Android 壳不注册 Service Worker，内嵌资源离线可用。
- **桌面壳/Android 加固**：CSP `script-src 'self' 'wasm-unsafe-eval'`（无 `unsafe-inline`，首屏脚本外置）、`object-src 'none'`、`connect-src` 允许 Tauri IPC、Gitee/GitHub 与官方主题仓库，并为用户自配置的 WebDAV 地址允许 `http:`/`https:` 源（仅用于用户填写的同步服务器，未放宽脚本/样式/对象源）；桌面/Android 壳的 WebDAV 请求经窄化的 Rust `sync_http_request` 命令发送：只允许 GET/HEAD/PUT/DELETE/PROPFIND/MKCOL、仅 http(s) 且拒绝 URL 内账号密码/查询参数/锚点、请求头白名单（Authorization 仅 Basic）、请求体 ≤2 MiB、响应 ≤4 MiB、15s 默认超时（上限 60s）、不跟随重定向、保持 rustls 证书与主机名校验（桌面壳沿用系统信任库，Android 壳原生同步使用内置 Mozilla webpki 根证书、不读取系统额外安装的 CA），错误不回显 URL/请求头/内容；自签证书不会被绕过；capability 只含 `core:default` + 窗口标题权限 + `core:app:allow-exit`（仅用于 Android 系统返回退出应用）；Android 壳只接受系统文件选择器返回的 content URI，不暴露任意路径参数；原生 JNI 文件读写运行在后台线程，16 KiB 分块、大小上限 288 MiB、传播 close/flush 错误，公开边界见 [docs/LIMITS.md](docs/LIMITS.md) 与 [docs/DATA-AND-SYNC.md](docs/DATA-AND-SYNC.md)。
- **安装包完整性**：发布附 `SHA256SUMS` 与三段安装说明；Windows/Linux 安装包未签名，Android 使用自签 keystore；校验和本身无签名，需从发布页核对。

### 明确不承诺

- 不做静态加密、账号/权限、端到端加密或恶意文件病毒扫描；设备/浏览器扩展被攻破不在保护范围。
- 局域网 `serve:web` 仅用于开发/真机验收，**无认证**，用完应立即关闭。
- 第三方平台可能剥离导出文件的元数据；追踪 ID 对缩放、裁剪、有损重编码不保证可读。
- 当前不提供公开漏洞赏金或一对一支持；响应尽力而为。
