# 已知限制

本页列出当前公开版本的用户可见限制；实现边界详见 [FORMAT.md](FORMAT.md) 与 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 平台与交付

- 交付形态：正式产品为 **Windows x64 未签名 NSIS 安装包 + Linux x64 deb/AppImage（未签名）+ Android arm64 自签 APK + macOS 11+ Apple Silicon ad-hoc DMG（未公证，仅 arm64）**；官网只保留简化在线测试入口（`/app/`，非正式产品形态、不提供 PWA 正式服务）；无应用商店包、自动安装更新、文件关联、托盘或多窗口；无 Intel/x86_64 或 universal macOS 包；不提供 iOS/iPadOS 应用。
- 官网 `https://phonedu.github.io/Pixweft/` 与在线测试入口 `https://phonedu.github.io/Pixweft/app/` 部署在 GitHub Pages 默认域名，暂未绑定自定义域名；在线测试入口随 `main` 构建，可能领先于稳定版安装包或随时变更。测试入口的工程存在当前浏览器 origin 的 IndexedDB：清除站点数据、使用隐私模式或更换浏览器/域名会丢，且不承诺 PWA 安装、离线、同步或长期数据；正式使用请安装对应平台软件。
- 不再提供 PWA 正式服务：后续不为网页/PWA 新增功能，iPad/iPhone 不再有受支持平台；Web 壳代码保留给 Tauri 桌面/Android 壳复用，Service Worker/manifest 暂留测试用途、不再对外宣传，彻底清理另立任务（未排期）。
- Windows SmartScreen 可能警告、Windows 11 Smart App Control 可能拦截未签名安装包；Linux 需 `libwebkit2gtk-4.1-0`/GTK3，AppImage 需 `chmod +x`。
- macOS 包为 ad-hoc 签名、未做 Apple Developer ID 与公证，首次启动可能被 Gatekeeper 拦截（macOS 15+「系统设置 → 隐私与安全性 → 仍要打开」、旧版右键打开，必要时 `xattr -dr com.apple.quarantine /Applications/Pixweft.app`，每用户通常一次）；不提供 Intel/universal 包与自动更新。
- macOS DMG 由 GitHub Actions `macos-15`（arm64）构建并校验 arm64/ad-hoc 签名；尚未在实体 Apple Silicon 上人工验收首次启动、Gatekeeper 放行与绘制性能。
- 桌面壳、Android 壳与官网测试入口使用各自 origin/数据目录：本地工程库、主题/偏好和同步凭据互不共享，首次使用需用 `.pxproj` 迁移。
- Android APK 仅 arm64（aarch64），自签 keystore 签名（APK Signature Scheme v2，minSdk 24/Android 7.0+）：必须用同一 keystore 才能覆盖升级，不上架、无自动更新；卸载或清除应用数据会丢本机工程。
- 桌面壳与 Android 壳资源随安装包内置，不使用 Service Worker；官网测试入口仍可加载现有 Service Worker 作测试用途，但不再承诺离线安装/PWA 能力。
- Android 与桌面系统的下载目录与文件选择器由系统决定；Android 导出工程为 `.pxproj.zip` 兜底；桌面壳自动补扩展名时若候选已存在会拒绝覆盖。
- Android APK 保存到系统文件选择器（SAF content URI）是流式截断写入，不是 POSIX 原子替换：写入失败或中断可能留下部分/损坏的导出文件；本机自动保存不受影响，重要工程请保留上一份导出备份。
- 实体 Linux 桌面未单独验收；Linux 桌面壳仅在 WSL Ubuntu Xfce 做过启动/窗口检查，WSLg 软件合成不作为帧率依据。已实测平台为 Windows、中端 Android 真机与 WSL Ubuntu Chrome/Xfce；iPad/iOS 不再计划。

## 文档与资源上限

- 画布 1..=1024×1024（两边），最多 64 图层、64 帧、32 色，组父链最多 8 层。
- `.pxproj` 读取上限：8192 条目、单条目 8 MiB、manifest 1 MiB、palette 64 KiB、容器/总解压/解码像素各 288 MiB；拒绝 ZIP64。
- PNG 输入：≤1024×1024、≤1,048,576 像素、≤8 MiB；16-bit 降为 8-bit，不保留色彩配置。
- 大工程全帧合成（如 1024²×64 层）约 0.4–1.1 s，只用于首次/结构变化/切帧；交互绘制/平移/缩放走脏区显示链路。

## 功能边界

- 索引色模式、图层样式/剪贴蒙版、组合并、组复制、图层多选、Alt 独显不支持。
- 形状只有空心直线/矩形/椭圆；无实心、旋转、约束或 Ctrl+Shift 角度吸附。
- 参考图仅当前工程、本次会话有效（不跨工程），不能移动/缩放/旋转/持久化；像素网格仅 ≥400% 显示；对称轴可移动/旋转但为纯视图辅助（不写入工程/导出，画布尺寸变化后越界坐标会夹回画布）。
- 系统剪贴板/跨文档系统粘贴不支持；剪贴板只在应用内，新建/打开即清空。
- 选区是会话状态，刷新/重开即消失；缩放/平移不持久化。
- 无自动云备份、回收站、历史版本浏览、从 PNG 还原图层/帧结构。
- 无 PSD/Tiled/`.resprite` 支持；`.aseprite` 为**只读导入**（设置 → 导入与存储 →「导入…」选择文件），不支持写回 `.aseprite`；导入为新工程/新标签，不覆盖当前工程或已有记录。
- `.aseprite` 导入按支持范围转换并展示 loss report：索引色/灰度转 RGBA8；调色板只保留前 32 色；不支持的混合模式映射为 Normal；tilemap 图层/参考图层丢弃（若没有可用图层则报错拒绝）；颜色配置（ICC）、切片、蒙版、User Data、外部文件、Cel Extra、未知 chunk 等忽略或跳过；上限为输入 ≤288 MiB、画布/单 Cel ≤1024×1024、≤64 帧、≤64 层、组深 ≤8、解码像素与解压总量 ≤288 MiB，超限整文件拒绝。
- `.aseprite` 自动验收覆盖 28 个自生成样本（像素探针/结构/loss/重复导入/`.pxproj` 往返）+ 11 个公开许可真实样本；本地私有参考样本另做补充验收但不随公库分发。**未与 Aseprite 应用做跨软件逐像素渲染/导出对照**（无 Aseprite 依赖/环境），真实样本的正确性以 manifest 结构/loss 与既有语义断言为准。
- 无头 CLI（`pixel-cli`）当前只从源码构建，**不随安装包分发**；提供 `inspect`/`export`/`qa`/`batch`/`schema`/`verify-watermark`/`version`。`batch` 仅导出 PNG 帧与精灵表 PNG+JSON（通用 / Aseprite Hash / Aseprite Array），不做工程编辑、GIF/APNG、交付档案 ZIP、作者元数据、可见署名或追踪 ID；`schema` 从 `Edit`/`COMMAND_VERSIONS` 生成命令信封 JSON Schema（Draft 2020-12），可 `--command <id>` 过滤；不提供脚本宿主。详细契约见 [CLI.md](CLI.md)。
- 本地 MCP（`pixel-ai`）同样只从源码构建、**不随安装包分发**，仅由用户手动启动并只监听 `127.0.0.1`；提供 JSON-RPC 2.0 / Streamable HTTP `POST /mcp` 与 26 个内存文档工具（文档创建/检查/预览/diff/QA/导出 base64、命令 schema 查询、事务、撤销/重做、选区与 15 个命令直通；支持 summary/sections/metadataOnly 裁剪输出），不写文件、不发起外部网络请求、无内置模型/账号/遥测；不做 SSE/GET 长连接、多会话并发、`resources`/`prompts` 能力或工程持久化，退出进程即丢内存状态。需 token、Host/Origin 校验、`X-Pixweft-Confirm` 首连确认与覆盖/大批量操作二次确认；请求体默认上限 1 MiB，保留最近 16 个快照（约 128 MiB 估算预算，至少两个）用于 diff。详细契约见 [MCP.md](MCP.md)。
- 项目笔记为开发中能力，不对外承诺「笔记可用」：当前包含 NoteDoc v2 契约（`runs` 行内格式、常用块、快照/工程/资产引用，v1→v2 迁移与只读未来版本）与规范化金样、首页「笔记」分段与网格库、覆盖式编辑器（行内格式与常用块、桌面格式栏/移动格式条、链接弹层、输入规则、撤销/重做）、新建草稿与默认标题规则（新建先进本地草稿槽，不进列表/同步/备份；离开时按当前文档有效内容提交或丢弃，标题不计有效内容；工程入口可预填当前工程名快照，其他入口空标题；刷新/崩溃后首页草稿区可恢复）、快照引用与八态（可跳转工程/刷新/缺失占位）、图片资产（插入/粘贴 PNG/JPEG/WebP/GIF，单张 ≤1 MiB、按 sha256 内容寻址去重，存本机 `noteAssets`；超限/不支持格式/配额不足提示且不写入损坏块；缺图显示占位；不做自动压缩/裁剪/转码、拖拽插入或远程图片下载；图片资产暂只在本机，未进入同步/备份与 Markdown 导出）、自动保存/多标签冲突守卫、单篇/全部笔记 JSON 导出、笔记随私有仓库同步与全量备份 v2（含 `notes/*.json`）；M2 可用版仍缺全文搜索/按工程筛选/置顶/回收站视图、Markdown 导出与导入、右栏「笔记」页签与项目信息反查、同步含资产/冲突差异摘要/墓碑恢复、全量备份含资产与多端质量门禁。笔记不写入 `.pxproj`、不影响工程哈希/撤销/导出，单工程导出/分享不含笔记；笔记存本机 IndexedDB `pixeltool` v8（`notes`/`noteSnapshots`/`noteTombstones`/`noteDrafts`/`noteAssets`，并预留 `noteIndex`），仅正文随全量备份 ZIP 与仓库同步走（快照缩略图为派生缓存不同步；图片资产、草稿槽与派生索引只在本机，不进同步/备份/墓碑），不做实时协作/账号/托管云。
- 无账号、云后端、实时协作、插件/脚本宿主、内置生成式模型、遥测。
- 应用内主题仓库只读官方 <https://github.com/phonedu/Pixweft-themes>（`raw.githubusercontent.com`），在打开「设置 → 外观」时默认拉取并显示列表（不设单独浏览按钮）；拉取失败/离线只显示「主题仓库拉取失败」与重试，不缓存离线列表；不支持第三方仓库 URL 或镜像源，也不后台自动更新主题。安装/更新仍可手动导入 JSON 兜底；主题元数据只做本地展示与校验，不参与同步或云列表。
- 网络出口：打开「设置 → 外观」会向 `https://raw.githubusercontent.com` 请求公开主题仓库的 `index.json` 与预览图，点击安装/更新时请求对应 `theme.json`；同步仅在用户配置后访问所选 Gitee/GitHub 或用户自己的 WebDAV 地址。不发送工程内容、账号或凭据到分析/遥测服务，也不从其它主机加载脚本或样式；离线时仅显示拉取失败，不影响本机功能。
- 删除高对比主题后不提供恢复入口；状态记在 `pixeltool:themeHcDeleted`，清除站点/应用数据或重新导入同名主题文件前都会保持已删除。

## 存储与同步

- 本机数据在当前浏览器或桌面/Android 壳的 IndexedDB（工程库 + 项目笔记 `notes`/`noteSnapshots`/`noteTombstones`/`noteDrafts`），三者互不共享；清站点数据、清除应用数据、卸载或换设备会丢，完整备份是导出的 `.pxproj` 或全部工程备份 ZIP（全量备份 v2 同时包含 `notes/*.json`，不含草稿槽/派生缓存，当前也不含 `noteAssets` 图片字节）。
- 备份 ZIP 直接导入仅支持 Pixweft 自身导出的未压缩存储 ZIP（`backup.json` + `.pxproj`；单文件/总解压 ≤288 MiB、≤1024 条目、≤512 工程）；不支持重新压缩/deflate、加密或 ZIP64，v0.1.11 及更早版本仍需先解压逐个导入 `.pxproj`。
- 选择文件夹批量导入只递归读取 `.pxproj`（跳过 `._*`/`__MACOSX`/符号链接；最多 512 个、单文件 ≤288 MiB、总量 ≤512 MiB）；不导入 PNG/`.aseprite`/ZIP，导入后只保留本机复制件。
- 恢复快照最近 3 槽、>8 MiB 不存；自动保存约 1s 窗口，硬杀/断电可能丢最后一次手势。
- 本机诊断记录固定在独立 localStorage 键（最多 200 条 / 64 KB；桌面壳另有应用日志目录 `diagnostics.log` 与 `diagnostics.log.1`，单文件 2 MB、最多 2 份），只存当前壳/浏览器、不上传、不进入工程/同步/备份；只记录白名单事件码、有限数值/开关/短枚举与同源应用位置，不含作品或工程名、文件路径、URL、凭据、设备标识、错误原文或用户消息，因此不能用来还原完整错误文本或操作现场；清除需在设置里二次确认，会同时清空本机环形记录与桌面壳诊断日志。设置里可预览并直接编辑本机生成的 Markdown 报告，复制 Markdown 或导出诊断包 ZIP（`report.md`、可选 `diagnostics-recent.json`、可选桌面壳 `diagnostics.log` / `diagnostics.log.1`、`manifest.json`）；预览与导出都只含已清洗条目、固定环境摘要和 `~` 相对日志位置，不含作品/工程名、完整路径、URL、凭据、设备标识或错误原文，但报告是通用诊断摘要，不能替代问题现场或完整错误复现；导出包也不会自动上传，需用户自行检查后附到反馈渠道。Android/网页壳没有桌面壳轮转日志可附带，仅导出本机环形记录（最多 200 条 / 64 KB）；编辑后的预览文本会原样进入 `report.md`，发送前需自行确认已删去敏感内容。不提供自动反馈提交、崩溃上传或 Issue 自动创建。
- 工程库的分类标签与归档状态存当前壳/浏览器 localStorage，与 `projectId` 关联；不写入 `.pxproj`、不进入导出/备份；同步时与远端 `projects/library.json` 合并（分类按 id 合并，工程的分类/归档按记录修改时间逐项合并，不整份覆盖；损坏的远端元数据不会被覆盖），换壳/换设备后执行同步即可恢复整理结果；未配置同步或同步前仍只在本机。排序偏好只保留本机。宽高/帧数为 IndexedDB `projectMeta` 派生值，旧记录首次打开工程库时从本机字节补齐。
- 最多同时打开 6 个文档标签，每标签常驻 Session/撤销栈；后台标签不自动保存/同步：切换离开或关闭标签时才保存（关闭有未保存改动的后台标签前先保存，保存失败取消关闭）；库同步对还在后台标签打开的工程不覆盖本机记录、不推进基线（关闭该标签后再同步可拉取），后台标签工程不自动刷新为云端版本。
- 历史撤销默认 100 步 / 64 MB；超限丢弃最旧。部分大范围操作（全画布、多帧整平/画布变换）的逆操作可能占较多历史内存。
- 正式同步功能在桌面/Android 壳：Gitee、GitHub Contents API 与 WebDAV（桌面/Android 壳可选；官网测试入口不作为同步服务承诺，现有浏览器同步配置仅保留测试且不新增功能）；无 S3/局域网后端（已评估，当前不实施；局域网未来若实现仅限桌面/Android 壳在同一局域网同时打开并配对，Web/PWA 不支持）。GitHub 侧已在真实私有仓库 + PC/手机双端验收（2026-12-25，含真机复验同步导入后首页列表原地刷新与推送冲突「未上云」提示）；Gitee 目前只有本地 fake server 模拟测试。WebDAV 已用真实坚果云完成原生协议层探测（列出/新建/条件更新/412 冲突/条件删除均通过；兼容无引号 ETag 与 PUT/HEAD 无 ETag），桌面壳与 Android 真机壳内均已完成真实坚果云端到端验证（首同步预览确认、上传与拉取、编辑自动推送、重开保留凭据、重复同步不重复上传）；Android 原生同步使用内置 Mozilla webpki 根证书校验，不读取系统额外安装的 CA；自签证书不会被绕过。单工程 ≤2 MiB、仅应用打开时运行、后台不自动同步；凭据存 localStorage 无加密；冲突不自动合并；单工程自动推送若输掉条件写，本次改动不会上云并会提示，需到设置「同步全部工程」处理冲突副本。
- `.pxproj` 公开格式冻结在 v10（0.1.0 基线）：读取只接受 v10，旧开发版 v1–v9 明确拒绝；未来升版必须提供迁移与旧工程打开测试。当前版本内导出→导入无损且字节确定。

## 导出与溯源

- PNG/GIF/APNG/精灵表不保留图层/帧结构；GIF 只有 1-bit 透明与 256 色，半透明/多色会降级。
- 精灵表只导出 PNG+JSON（通用 / Godot Aseprite JSON Hash / Unity Aseprite JSON Array），不生成 `.tres`、`.meta`、`.prefab` 或引擎插件，不写引擎过滤设置；最近邻过滤由引擎侧设置，外扩必须不大于内边距。`aseprite-hash`/`aseprite-array` 仅覆盖 Godot/Unity 常用的帧、帧标签与图片引用字段，不含切片、九宫格边距或四方向展开。Godot 4.7.2 无内置 Aseprite JSON→SpriteFrames 自动导入（只自动导入 PNG），需自写脚本或第三方插件消费 JSON；只验证过自写 GDScript 的运行时加载，未做 Godot 编辑器界面导入验收；Unity 只有 Array JSON 字段/结构校验，未在 Unity 编辑器实测。
- 元数据可能被第三方平台剥离；追踪 ID 仅透明背景 PNG/APNG/精灵表，且对缩放/裁剪/有损重编码/调色板量化不保证可读。
- 社交平台「发布预处理（ZIP）」的平台容器尺寸/体积/透明规则为 `src/web/publish.js` 中的配置化基线（小红书 1242×1660、公众号头图 900×383 + 中央 383×383 安全区、次条 500×500、朋友圈 1:1、B 站最小边 ≥421、小黑盒 1:1 等），平台可能更新规则，正式发布前需以官方最新说明或实测校准；首版不做平台登录/直连上传、缩时视频/GIF/APNG 适配、九宫格边距/切缝设置、安全区叠加画布预览（只在预设说明与报告中提示），JPEG 不写入作者元数据或 alt text（报告中提示手动填写），透明底在 JPEG 或强制不透明平台会被主色/白色填充并在报告中记录；PNG 文本块可能被第三方平台剥离；按 sRGB 像素导出但不嵌入 ICC；可见署名在超大目标（>2048×2048）时跳过。
- 可见署名只合成在导出缓冲，不改文档；超大图或缺少合适位置时可能跳过。
- 作者档案、签名图、追踪台账只存本机，不同步。
- 交付档案 ZIP 为本工具生成的未压缩 stored ZIP，不支持重新压缩后再直接恢复/导入、加密、ZIP64 或分包；它是交付物而非备份，应用不会把它识别为全部工程备份，需解压后导入 `.pxproj`。包内 `README.md`/`LICENSE.txt` 为按作者档案自动生成的中文文本（未声明许可时回退为保留所有权利），不替代双方另行签署的授权协议；不含签名图原件、同步凭据、本机路径或追踪接收方备注；不生成 C2PA 或第三方版权登记证明，不自动上传/同步。
