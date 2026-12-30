# Folia 架构文档

## 技术栈

| 层 | 技术 | 版本 |
|---|---|---|
| 桌面框架 | Tauri v2 | 2.11.1 |
| 前端框架 | React + TypeScript | React 19, TS 6 |
| 构建工具 | Vite | 8.1.x（安全修复最低 8.1.7） |
| Markdown 编辑/渲染 | Vditor IR + Vditor.preview() | 3.11.2（Lute 引擎） |
| 源码编辑器 | CodeMirror 6 | @uiw/react-codemirror 4.25 |
| 文件操作 | Tauri plugin-dialog / plugin-fs | |
| 自动更新 | Tauri plugin-updater / plugin-process | 检查更新、安装后重启 |
| 官方网站 | Astro | 独立静态站（personal-site 仓内），GitHub Pages 发布 |

## 工程配置

根目录只保留包管理文件、前端入口和桌面工程入口；ESLint、Playwright、Vite 与 TypeScript 配置集中放在 `config/`。日常开发统一通过 npm scripts 间接调用这些配置，避免开发者记忆具体配置路径。

官方网站（产品详情页）由 [cat-xierluo/personal-site](https://github.com/cat-xierluo/personal-site) 仓统一管理，使用 Astro 静态构建并部署到 GitHub Pages（Folio 部分位于 `https://cat-xierluo.github.io/folia/`）。Folia 仓不再自建官网子目录；保持桌面应用代码仓库的单一职责。

## 系统架构

```
┌──────────────────────────────────────────────┐
│  Tauri v2 (Rust)                             │
│  ┌────────────────────────────────────────┐  │
│  │  WebView (React App)                   │  │
│  │  ┌──────────────────────────────────┐   │  │
│  │  │ Toolbar: 文件 / 源码 / Word 预览  │   │  │
│  │  ├──────────────────────┬───────────┤   │  │
│  │  │ WYSIWYG / HTML Read  │ Word      │   │  │
│  │  │ Vditor or Preview    │ Preview   │   │  │
│  │  │ Source fallback(CM6) │ on demand │   │  │
│  │  ├──────────────────────┴───────────┤   │  │
│  │  │ StatusBar                        │   │  │
│  │  └──────────────────────────────────┘   │  │
│  └────────────────────────────────────────┘  │
│  Tauri Plugins: dialog / fs / opener / updater│
└──────────────────────────────────────────────┘
```

## 数据流

```
用户打开文件
  ↓
通过对话框、快捷键、系统文件关联、启动参数或 Tauri 原生文件拖放事件取得路径
  ↓
按需加载 fileService；桌面端通过 Rust 命令受控读取文档字节，浏览器预览回退到 Tauri plugin-fs mock
  ↓
写入 React state (OpenedFile.content)
  ↓
documentViewMode 检测文件类型与原生 HTML table
  ↓
┌─ WysiwygEditorPane: 默认懒加载 Vditor IR 即时渲染模式（DEC-085 起成为唯一默认），普通 Markdown 段落 + 简单表格（无 rowspan/colspan）直接编辑；input(value) 更新 state
│    ├─ 挂载 / setValue 后：lockComplexTables() 找含合并属性的 <table>，打 contenteditable=false + data-folia-locked="table" + data-folia-locked-index
│    ├─ input(value) 回调：用 classifyHtmlTableBlocks 对比原复杂表，若被改动则 replaceHtmlTableBlock 恢复并 setValue
│    └─ mouseover / mouseout：动态注入 .folia-html-table-viewer-trigger（Eye 图标），点击回调 onViewComplexTable → AppLayout.setHtmlTableViewer
│
├─ EditorPane: 用户点击 Toolbar "源码模式" 后才懒加载 CodeMirror，onChange 更新 state
│
├─ HtmlTableViewerOverlay: 渲染 createHtmlReadingPreviewHtml(block.html)（DOMPurify 清洗）的忠实 HTML，ESC / 关闭按钮 / 点击遮罩三种关闭路径
│
└─ WordPaperPreviewPane:
     用户点击“Word 预览”后才懒加载
     ↓
     读取 settings.exportPresetId + customExportPresets + disabledExportPresetIds，得到已启用导出预设
     ↓
     探测代码块类型，普通代码块才启用 highlight.js
     ↓
     动态加载 Vditor 预览配置（中文文案、关闭 icon 脚本、跳过 content-theme）
     ↓
     Vditor.preview(measureEl, source, options)
     ↓
     Lute 引擎解析 Markdown + HTML
     ↓
     内置 XSS 过滤（sanitize: true）
     ↓
     按 Word 导出 PresetConfig 映射真实 A4、页边距、标题、正文、表格和图片宽度
     ↓
     依 A4 内容高度分页，表格按跨行单元格连接的行组拆页并重复 thead
     ↓
     保留 A4 CSS 尺寸并按右侧面板宽度整体缩放；导出按钮和预设选择器仅在面板内显示

└─ WechatPreviewPane / HTML 预览:
     用户点击“HTML 预览”后才懒加载
     ↓
     读取 settings.htmlExportPresetId + customHtmlExportPresets + disabledHtmlExportPresetIds
     ↓
     Vditor.preview() 渲染当前 Markdown，再由 wechatPreviewService 进入 HTML 导出安全管线
     ↓
     预设 CSS 和自定义 CSS 归一化到 .folia-html-article，过滤全局 selector、复杂组合器、at-rule、URL/变量/转义等危险写法
     ↓
     生成同一份 previewHtml、clipboardHtml、plainText 和 warnings；复制到公众号编辑器与导出 HTML 共用当前预设的 inline-styled article

└─ HtmlPresentationPane / HTML 演示模式:
     `.html/.htm` 默认仍先进入安全 HTML 阅读预览
     ↓
     用户点击“演示模式”后才懒加载
     ↓
     htmlPresentationService 为当前 HTML 构造 iframe 文档，内联同目录脚本 / 样式 / 图片资源，并注入本地 base href 和轻量 postMessage 翻页 bridge
     ↓
     sandbox iframe 运行用户 HTML，不启用 allow-same-origin；上一页 / 下一页按钮向 iframe 发送命令并转成常见键盘事件

Word 导出:
Markdown 源码
  ↓
htmlTableBlockService.ts 先切分完整 HTML table block，忽略 fenced code
  ↓
word/parser.ts 解析非表格 Markdown 片段，并把 HTML table block 交给表格转换链路
  ↓
htmlTableModel.ts 按所属行组解析合并单元格。rowspan=0 延伸至本组末行，过长跨度截到组末，列跨度使用 DOM 已规范化的 colSpan
  ↓
word/table-handler.ts 输出 docx Table；Markdown 管道表格使用专用 parser 处理分隔行和转义管道
```

## 核心模块

### services/

| 文件 | 职责 |
|------|------|
| `fileService.ts` | 封装打开、保存和另存为。桌面文本严格按默认编码解码，非法字节停止装载并显示编码指引；不使用替换字符掩盖非法字节。取得目标路径后，在本窗口按路径串行准备图片和写入正文。取消选择或准备阶段失效时返回原文件对象 |
| `sessionStore.ts` | 保存和读取各窗口的 v1 快照，按可恢复性控制大小。存储失败返回 false，由 `useSession` 通知状态栏 |
| `fileWatchService.ts` | 订阅 Rust `watch_path` 监听层 emit 的 `watch:changed` / `watch:error` 事件，懒加载 Tauri event listener、解析载荷并分发给前端监听器；非 Tauri 运行时（浏览器 / 测试）自动 no-op（ISS-162） |
| `tabWindowService.ts` | 多窗口 tear-off / merge-back 的 IPC 封装：`create_tab_window` / `update_tab_window_tabs` / `close_tab_window` invoke + `tab:tear-off` / `tab:merge-back` / `tab:drop-requested` / `session:full-sync` / `window:closed` 事件订阅；懒监听 + 幂等 + payload 校验 + 非 Tauri 短路（ISS-164 / DEC-102） |
| `fileDrop.ts` | 过滤可拖入打开的 Markdown / HTML / Word 文件路径 |
| `documentViewMode.ts` | 内部判断文档是否默认应使用稳定 HTML 阅读预览，避免复杂 HTML table 被 WYSIWYG 压窄或破坏；用户手动退出由 AppLayout 的当前文档状态处理（ISS-155 落地后该判断仅在保留的 `htmlPresentationVisible` 路径下消费，默认渲染已统一为 WYSIWYG） |
| `htmlTableModel.ts` | 将单个原生 HTML table 解析为共享结构模型，保留行列坐标、合并单元格、section、单元格 HTML/文本与属性 |
| `htmlTableBlockService.ts` | 从 Markdown / HTML 源码中定位和替换单个 `<table>...</table>` 区块，忽略 fenced code 中的表格文本；暴露 `classifyHtmlTableBlocks()` 把表格按是否含 rowspan/colspan 拆分为 `{ simple, complex }` 两桶（ISS-155） |
| `htmlReadingPreviewService.ts` | `.html/.htm` / 复杂表格"查看原貌"共享后端：提取 `<body>` 内容，DOMPurify 清洗后仅保留受控的对齐、垂直对齐和空白样式 |
| `titlebarDrag.ts` | 自定义 overlay Toolbar 的拖动 fallback，过滤按钮后调用 Tauri `startDragging()` / `toggleMaximize()` |
| `markdownFeatureDetector.ts` | 轻量扫描 Markdown fenced code 类型，为 Vditor 预览提供内部资源触发判断 |
| `vditorPreviewConfig.ts` | 按需提供 Vditor.preview 所需中文文案，避免纯预览链路额外请求 i18n 脚本 |
| `word/presetImport.ts` | 解析和校验用户导入的 JSON 导出预设，基于内置预设做深合并并生成自定义预设 ID |
| `htmlExportPresets.ts` | HTML 导出预设模型、少量通用内置主题、隐藏 legacy base 兼容项、自定义预设 ID/registry 归一化 |
| `htmlPresentationService.ts` | HTML 演示模式服务：生成带本地 base href 的 iframe 文档，内联同目录脚本 / 样式 / 图片资源，注入翻页 message bridge，并向演示 iframe 发送上一页 / 下一页命令 |
| `localImageResolver.ts` | 通过受控 Rust 媒体读取解析本地图片、CSS 和 srcset；同路径 in-flight 去重、最多四路原生读取，成功缓存最多 500 条及 128 MiB 保守字符串体积预算（最近访问逐出）；过时容器或属性结果不回写 |
| `wechatPreviewService.ts` | HTML 导出兼容服务：清洗 Vditor 渲染结果，按当前 HTML 预设生成预览、剪贴板 HTML、纯文本、导出文件和 JSON 预设导入 / 导出 |
| `wordPreviewStyle.ts` | 将 Word 导出 `PresetConfig` 映射为 A4 纸张预览 CSS 变量 |
| `updateService.ts` | 封装 Tauri updater 检查、下载、安装和重启；浏览器预览下返回 unsupported |
| `settingsService.ts` | 管理 localStorage 设置、旧配置迁移、Word / HTML 导出预设启用停用、自定义预设、语言设置、设置变更广播、上次打开文件路径 |
| `feedbackService.ts` | 组装完整反馈 Markdown 与 GitHub 预填链接；诊断日志由独立反馈页在用户点击时采集快照，预填超限整段省略日志并返回状态，完整文件导出不截断；不直接提交或自动上传 |
| `i18n.ts` | 轻量多语言字典，提供中文、英文、日文，第一阶段覆盖设置导航、关于页、顶部栏和 Word 预览核心文案 |
| `licenseService.ts` | 额外槽位授权抽象层：本地内测码验证、本地授权缓存、未来在线激活、在线校验、撤销/停用均通过该层封装 |
| `sanitizeService.ts` | 使用独立 DOMPurify 实例检查动画目标和值。动画目标通过文档内引用检查后，仅在缺少 `href` 时从 `xlink:href` 补全，以便公众号预览、复制和导出保留目标。主 IR 与 Word 预览中的 `mpath` 仅接受文档内片段引用，公众号 HTML 白名单不含该元素。DOCX 阅读预览使用基础 HTML 白名单 |
| `docxPreviewService.ts` | 按需加载 mammoth，将 docx 转换为已清洗 HTML |
| `wordPreviewArtifactService.ts` | 按需加载 Vditor，将当前 Markdown 渲染为 Word 纸张预览使用的快速 HTML（DEC-119 / DEC-120 之后已迁移到 RenderCoordinator，本文件保留其作为对外稳定 API，内部实现走 coordinator） |
| `renderCoordinator.ts` | DEC-120 富媒体统一渲染协调器：`createRenderCoordinator()` 工厂 + `renderMarkdownArtifact(source, options)` 契约；generation 单调递增，旧 generation 完成被丢弃；AbortSignal 让当前 generation resolve 为 aborted artifact；MutationObserver 等待 `.language-mermaid` SVG / `.language-math` KaTeX 终态而非依赖 `after()` / `data-render="1"`；5s 软超时返回 timeout diagnostics。统一接管 `wordPreviewArtifactService` / `WechatPreviewPane` / `WordPaperPreviewPane` 的静态 HTML 链路。Phase 0 / 1 红测试 4 vitest + 3 Playwright 全部转绿 |
| `imageAssetService.ts`、`imageAssetPersistenceService.ts` | 按内容在窗口内复用图片字节，按文档记录实际文件名。保存时通过 Rust 写入资源并替换临时链接 |
| `tocService.ts` | ISS-186 / DEC-128 统一标题模型：按行解析 Markdown ATX 标题并排除 fenced code；为源码模式提供字符位置；把 TOC 顺序绑定到 Vditor 的真实 Markdown 标题 DOM，排除 HTML / 图表 preview heading；按距离选择即时或短平滑滚动 |
| `wordExportService.ts` | 按需加载 Word 导出转换链路并写入 .docx 文件 |

### components/

| 文件 | 职责 |
|------|------|
| `EditorPane.tsx` | CodeMirror 6 编辑器，Markdown 语言模式；接收 TOC 标题跳转请求并滚动到对应源码标题行 |
| `WysiwygEditorPane.tsx` | Vditor IR 即时渲染编辑器，所有 Markdown / HTML 文档的默认主编辑体验（ISS-155 落地后成为唯一默认）；当前块显示 Markdown 标记，非当前块保持预览观感；含 `rowspan/colspan` 的复杂表格自动打 `contenteditable=false` + `data-folia-locked="table"`，hover 注入"查看原貌"按钮触发 AppLayout viewer 状态，输入回调对比 `classifyHtmlTableBlocks` 自动恢复被改动的复杂表 |
| `HtmlTableViewerOverlay.tsx` | 复杂表格"查看原貌"独立 overlay：渲染 `createHtmlReadingPreviewHtml(block.html)` 的忠实 HTML，ESC / 关闭按钮 / 点击遮罩三种关闭路径（ISS-155 新增） |
| `HtmlPresentationPane.tsx` | HTML 演示模式主视图：用 sandbox iframe 运行 `.html/.htm` 文件内容，提供上一页、下一页和返回阅读预览操作；ISS-155 落地后入口收紧为只对 `.html/.htm` 触发 |
| `WordPaperPreviewPane.tsx` | 按需加载 Word 预览，管理导出预设、A4 分页、表格行组和纸张缩放 |
| `WechatPreviewPane.tsx` | 按需打开的 HTML 预览面板，保留旧文件名作为兼容层；负责 Vditor 渲染、当前 HTML 预设预览、复制到公众号编辑器和导出 HTML |
| `Toolbar.tsx` | 工具栏：打开 / 保存 / 另存为 / 源码模式 / Word 预览 / HTML 预览 / 下载完成后的重启更新 / 设置 |
| `FloatingToc.tsx` | 默认浮动大纲：标题层级刻度、横条 hover / click / focus 展开、面板内固定 / 取消固定 / 关闭、固定态“总是固定大纲”偏好、点击跳转和当前标题高亮 |
| `LicenseSection.tsx` | Settings / 授权页面：输入内测码、显示授权状态和可用自定义预设槽位数 |
| `StatusBar.tsx` | 展示路径、修改和恢复状态，提供复制完整路径、另存及处理外部修改的入口 |

### app/

| 文件 | 职责 |
|------|------|
| `AppLayout.tsx` | 主布局，管理文件状态、系统文件打开事件、调用 `tocService` 维护统一 TOC / DOM 锚点与浮动大纲临时 / 持久固定状态、源码模式 TOC 跳转请求、拖拽打开、快捷键、WYSIWYG/稳定 HTML 预览/源码切换、Markdown 文档手动退出或返回 HTML 阅读预览、Word 预览面板和后台更新下载状态 |
| `App.tsx` | 入口组件 |

## 启动性能策略

- `AppLayout` 对编辑器、右侧预览、DOCX、HTML 演示及表格弹窗分别设置 `PaneBoundary`。错误只卸载对应子树，编辑模式或标签变化后重新尝试，正文和标签仍由会话管理。边界覆盖 React 渲染及异步模块加载错误，事件回调和编辑器内部异步操作仍由各自的错误处理负责。所见即所得编辑器被卸载时，待上报的输入先同步写入会话，Vditor 销毁时的 blur 回调不再重复提交。
- `lazyPane` 共享正在加载或已成功的模块。导入失败后，下一次挂载使用新的 `React.lazy` 实例和带重试序号的本地模块地址。生产构建仅在这种重试时读取 Vite 的 `build-manifest.json`，校验分包名，补载清单中的样式并逐个探测静态依赖。静态依赖失败会被浏览器的模块映射记住，此时抛出 `PaneReloadRequired`，由边界提供「重新载入窗口」；会话在页面离开前保存，未保存草稿随之恢复。
- 首屏只加载应用 shell、Toolbar、StatusBar、WYSIWYG 外壳和少量设置逻辑。
- Tauri 文件服务从主入口移出，打开、保存、自动保存时才动态加载 dialog/fs 相关代码。
- CodeMirror 编辑器通过 `React.lazy()` 拆分，仅在用户点击“源码模式”时加载。
- 源码模式布局要求 CodeMirror wrapper 被主内容区高度约束，滚动只发生在 `.cm-scroller`，避免长文档把编辑器撑高后被外层裁剪。
- 稳定 HTML 阅读预览通过 `React.lazy()` 拆分，仅在检测到原生 HTML table、`.html` 文件或后续明确需要阅读预览时加载。
- Word 纸张预览组件通过 `React.lazy()` 按需加载。输入后防抖更新预览，按真实 A4 CSS 尺寸分页，再整体缩放到右侧面板。
- 自定义导出预设、内置预设停用状态和语言设置只保存在 localStorage 中；Settings / Word 导出通过空槽位导入 JSON，并仅在预设库中显示可放大的单页纸预览；Settings / HTML 导出通过空槽位导入 CSS / JSON 预设文件，应用启动仅读取轻量设置对象，不加载 Word 导出转换链路。
- 额外槽位授权状态按轻量本地缓存读取；启动时不得同步阻塞网络校验。内测码只用于开启本机额外自定义槽位；未来在线授权只在用户主动激活、手动刷新授权或后台空闲校验时触发。
- Word 预览前通过 `markdownFeatureDetector` 做内部特征探测：当文档只包含 Mermaid、math、Graphviz、Markmap 等由 Vditor 自渲染的 fenced code 时，禁用普通代码高亮脚本加载；检测到普通代码块时仍启用 highlight.js。
- Vditor preview 使用内联中文文案并禁用 icon 脚本加载；内容主题由 Folia 样式接管，跳过 `content-theme/light.css` 请求。
- Settings 页面、Word 导出链路、HTML 预览面板、docx 预览组件与转换链路均按需加载。
- “重新打开上次文件”延迟到启动后的空闲时段执行，避免大文件读取/转换阻塞冷启动。
- 自动更新检查默认开启，并在用户保留开关启用时延迟到启动后约 2.6 秒执行；手动检查入口放在 Settings / 关于，不影响首屏加载。

## 自动更新

- 运行时：`AppLayout` 在 Tauri 桌面端根据 `autoUpdateCheck` 设置延迟调用 `updateService.checkForAppUpdate()`；延迟调度由 `autoUpdateScheduler.ts` 管理，只有检查真正开始时才标记为已启动，避免用户在延迟期关闭再开启后漏检。自动检查默认开启，可在 Settings / 关于关闭。发现更新后直接调用 `update.download()` 后台下载；下载完成后 Toolbar 显示“重启更新”，用户点击后执行 `update.install()` 并通过 process 插件 `relaunch()`。
- 更新源：`src-tauri/tauri.conf.json` 配置单一 endpoint——GitHub Releases `https://github.com/cat-xierluo/Folia/releases/latest/download/latest.json`（DEC-148，2026-10-19 起收敛）。历史上的 Gitee 兜底端点已移除：其镜像同步自 v0.6.4 后实际失效（上传超时 + `latest` 标签 manifest 追加上传，服务端始终返回最早一份），且 tauri-plugin-updater「首个 2xx + 合法 JSON 即采用」的端点语义会让陈旧兜底把 GitHub 瞬时失败伪装成「已是最新」（ISS-227）。GitHub 端点失败时自动检查会如实进入 error 路径并静默重试一次（`autoUpdateScheduler.ts`），结果以枚举形式记入本地诊断日志（`update-check` 事件），错误 UI 由设置页手动检查路径承载。
- 权限：默认 capabilities 需要同时包含 `updater:default`、`process:allow-restart` 和标题栏使用的 `core:window:allow-start-dragging` / `core:window:allow-toggle-maximize` / `core:window:allow-set-title`，否则更新重启或自定义标题栏窗口操作会被 Tauri ACL 拦截。
- 签名：公钥写入 Tauri updater 配置；私钥位于本机 `~/.tauri/folia.key`，不得提交到仓库。
- 本地完整打包：`npm run tauri build` 会生成 updater artifact，需要设置 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。
- 发布更新：推送 `v*` tag 后由 GitHub Actions 构建 macOS ARM / Intel（`.dmg`）与 Windows（NSIS `.exe`）产物，生成统一 `latest.json` 并发布 Release。`bundle.targets` 已收窄为 `["dmg", "nsis"]`，不再生成 Windows MSI（DEC-093）；`fileAssociations.description` 保留 ASCII 文本作为历史兼容约束（NSIS 安装包不读取该字段，仅在未来恢复 MSI 时才生效）。
- Manifest 生成：`npm run updater:manifest` 会扫描签名文件生成 `latest.json`；CI 中要求 `darwin-aarch64`、`darwin-x86_64`、`windows-x86_64` 都存在，否则发布失败。Gitee 变体 `latest-gitee.json` 的生成已随 DEC-148 移除。

### 静态资源

| 路径 | 职责 |
|------|------|
| `public/vditor/dist/` | Vditor 本地 CDN 运行时资源（Lute、Mermaid、KaTeX、highlight.js 等）；已移除运行时不引用的 TS/type 声明和未压缩构建文件 |

## 官方网站发布

- 官网已迁出到 [cat-xierluo/personal-site](https://github.com/cat-xierluo/personal-site) 仓统一管理（`personal-site/src/pages/folia.astro` + `personal-site/src/assets/folia-icon.png`）
- 默认地址：`https://cat-xierluo.github.io/folia/`
- 本仓不再维护官网子目录；Astro 配置文件已删除，npm scripts 中 `website:*` 已移除（保留 `npm run build` / `npm run preview` 用于桌面应用 Vite 构建）
- 跨仓协调：Folio 仓 README §"官方网站" 指向 personal-site；personal-site 仓 Folia 详情页数据来源同步（`products.folia` 元数据与 Folia 仓 README §"功能" 对齐）

## 测试策略

- `npm test`：Vitest 单元测试，覆盖设置迁移、HTML 清洗、Markdown 渲染特征探测。
- `npm run test:e2e`：Playwright 端到端回归测试，启动 Vite 后验证冷启动、编辑切换、稳定 HTML 阅读预览、Word 预览和 HTML 表格渲染。
- E2E 重点覆盖：普通 Markdown 默认显示即时渲染编辑器、源码编辑器按需加载且长文档可滚动、源码模式 TOC 点击跳转、长文 fenced code / HTML heading 不污染 TOC 且远距离定位准确、原生 HTML table 自动进入稳定阅读预览、Markdown table 文档可手动退出并返回 HTML 阅读预览、结构化编辑器只替换目标 table block、Word 预览按需加载、右侧面板拖拽、Settings 固定尺寸、Floating TOC hover/固定/滚动高亮和复杂 HTML table 不横向溢出。

## Tauri 配置

- 窗口：980×680，可调整大小
- 文件关联：打包配置注册 `.md` / `.markdown` / `.html` / `.htm` / `.docx`。启动时 Rust 侧从命令行参数收集可打开文件，macOS 运行中通过 Tauri `Opened` 事件接收 Finder 再次打开的文件，并通过 `pending_opened_paths` / `opened-paths` 传给前端；前端优先处理系统传入文件，再恢复上次打开文件。系统传入路径、Tauri 原生拖放路径和重新打开上次文件的内容读取由 Rust `read_opened_document` 完成，避免前端 fs 插件缺少对该路径的授权；已有 Markdown / HTML 路径保存由 `write_opened_document` 写回。
- 原生文档及本地媒体读取先检查路径和 metadata，再在实际打开的文件上核对类型、大小，读取最多既有限额加一个探测字节（文档 10 MiB、媒体及演示资源 20 MiB）；超限拒绝而非返回被截断的数据。并非对所有文件系统竞态或总内存的封顶保证。
- macOS 标题栏：`titleBarStyle: Overlay` + `hiddenTitle: true`，系统红黄绿按钮覆盖在 WebView 顶部，前端 Toolbar 预留左侧空间；中间空白和居中文件标题使用 `data-tauri-drag-region`，整条 Toolbar 提供 JS `startDragging()` fallback；双击空白区域调用 `toggleMaximize()`；不使用 Electron 风格 `-webkit-app-region`
- 旧内部 asset URL 兼容候选仅识别 Tauri 已知 host 的编码绝对路径，经既有路径检查与原生读取命令处理；禁用广域 asset 协议。小音视频沿用演示资源的类型白名单及 20 MiB 上限，普通阅读的音视频及演示旧媒体读取使用 `mediaOnly` 收窄原路径与实际目标的媒体类型；Word 纸张预览在当前渲染代次的媒体解析结束后分页；清洗后以惰性展示属性交接旧地址，失败提示不写入正文。演示内联音视频需要 `media-src data:`，不放宽脚本/连接权限。旧大媒体不兼容，待原生验收。
- CSP：`default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-eval' 'unsafe-inline'; img-src 'self' data: file:; font-src 'self' file:; connect-src 'self'; media-src 'self' file:; frame-src 'self' data: blob:`。HTML 演示模式的同目录 JS / CSS / 图片优先内联到 iframe 文档；`file:` 仅作为图片、字体和媒体资源兜底，外部网络连接仍由 `connect-src 'self'` 默认阻断。
- 插件权限：dialog:allow-open, dialog:allow-save, fs:allow-read-text-file, fs:allow-read-file, fs:allow-write-text-file, fs:allow-write-file, updater:default, process:allow-restart, core:window:allow-set-title, core:window:allow-start-dragging, core:window:allow-toggle-maximize, core:window:allow-close, core:webview:allow-create-webview-window, core:webview:allow-webview-close, core:event:default（ISS-164 多窗口：`windows` 含 `tab-window-*` glob）

## 文件监听层（ISS-162）

- **职责**：检测所有已打开标签对应的文件 / 目录在外部被修改 / 删除，向前端 emit 事件，提示用户「文件已外部修改」并复用 ISS-043 `pathInvalid` 概念决定是否走「重新加载 / 另存为」流程。
- **后端（`src-tauri/src/lib.rs`）**：
  - 新增 `watch_path(path)` / `unwatch_path(path)` Tauri command。监听句柄存 `AppState`（`tauri::State<Mutex<HashMap<PathBuf, WatchEntry>>>`），同一实际注册路径共享句柄，按发起 IPC 的窗口登记所有权；最后一个窗口取消监听或销毁后释放。
  - **安全防御**（借鉴 horseMD `src/main/index.js` 系统级 chokidar 配置）：`validate_watch_path` 拒绝相对路径、命中系统根黑名单（`/` `/dev` `/etc` `/system` `/system/volumes` `C:\Windows` `C:\$Recycle.Bin`，大小写不敏感、跨平台分隔符统一）、不存在路径。`is_absolute_path` 在 macOS / Linux 上额外接受 Windows 盘符 `C:\…` 形式，便于跨平台单测。
  - **事件载荷**：`watch:changed` emit `{ path, kind: "modify" | "create" | "remove" }`；监听错误统一通过 `watch:error` 上抛，不 panic。
  - **不泄漏**：`unwatch_path` 幂等（已取消 / 黑名单 / 不存在路径都返回 Ok）；同窗口重复监听幂等，另一个窗口监听同路径增加所有权而非替换句柄；已删除文件仍可按原路径取消登记；`WatchEntry::last_event` 为后续 atomic-replace 轮询补 `notify` 漏事件预留去重点。
- **前端（`src/services/fileWatchService.ts`）**：
  - 暴露 `watchFile(path)` / `unwatchFile(path)` / `onWatchChanged(listener)` / `onWatchError(listener)`；事件 listener 懒加载 + 幂等；监听器抛错不打断后续分发。
  - 非 Tauri 运行时（浏览器 / 测试）下 `watchFile` / `unwatchFile` 直接 no-op，方便单测与浏览器模式降级。
  - `AppLayout` 按路径注册监听。启用外部自动刷新时，修改事件覆盖所有同路径标签。未保存的标签立即记录冲突，暂停自动保存，包括已进入准备阶段、尚未发起的文档写入。没有未决冲突的干净标签共用防抖后的读盘结果，逐个按标签 ID 和文件快照回填。重读期间出现的新编辑受同样的写回保护。
- **依赖**：`notify = "6"`（实际解析到 6.1.1）。当前 v6 的 `Config` 不暴露 `follow_symlinks` 字段（v7 才加入），软链环卡死由各平台后端默认安全处理（macOS FSEvents / Linux inotify 自身不跟随）；黑名单 + 平台默认行为 + 跨平台单测共同构成防御链。

## 文档保存与会话恢复

- `newDraft` 为未命名草稿记录 `originTabId`，从欢迎页创建时继承该页来源。关闭活动草稿时按 ID 查找仍在本窗口的标签，找不到时沿用末个标签回退规则。来源仅记录 ID，首次保存取得路径后清除。关闭后台草稿不改变当前选择。

- **原生文件路径边界：** 文档读取、写入及二进制导出在表层路径校验后重新核对实际目标及文件类型；新文件校验实际父目录，悬空链接不作为普通新文件处理。媒体及演示资源读取复核实际目标的类型与现有路径约束；监听只用实际路径作安全复核，仍使用原路径作为登记键。前端绝对资源路径的词法归一化只用于安全比较，不替代原生文件系统解析。此机制延续现有边界，不宣称为完整的文件权限隔离或消除所有并发路径竞争。
- `Tab.autoSaveGuard` 随标签移交、回收和持久化。`conflict` 暂停自动保存并提示用户，`dismissed` 仅收起提示，重新接管标签时再次提示。`verify` 表示接管文本快照（包括干净标签）后或外部重读尚未生效时，自动保存须在同路径写入队列内先核对磁盘与保存基线。读取失败、缺失旧基线或内容不符时保留本地编辑并提示用户处理。成功采用保存或重读结果后解除保护。撤销至保存基线不会自动解除已知冲突，关闭启动恢复、批量关闭或超出标签上限时也保留这些内容。
- 按路径记录每次修改通知，包括其他窗口移交或回收时带来的已知冲突。手动保存先保留各监听路径当时的版本，再按实际写入目标判断，覆盖另存为、排队和图片准备。新通知使旧重载结果和仍在准备的同路径保存失效。
- 若原生写入已经发出，回执到达前又收到通知，须重新读取磁盘。仅当字节与本次写入完全一致且核对期间未再变化时才接受回执。核对被同路径的窗口回收通知打断后，活动标签重新调度自动保存并核对最新版本。
- 文本文件的 `diskBaseline` 记录如何核对原始字节。打开时能从 `lastSavedContent` 还原的 UTF-8 文件和应用写出的文件标为 `utf8`。若转码、BOM 处理或图片地址归一化改变了表示，则记录原件的 SHA-256 摘要。摘要不可用或旧会话缺少此字段时，接管后不自动写入，待用户手动保存或重载建立新基线。
- Vditor 的 `input` 回调有延迟。编辑器跟踪未上报的用户输入，失焦、保存、切换模式、关闭和页面离开前同步读取正文。程序性回填仍受写入代次和文档 ID 保护。
- 两种编辑器均按标签 ID 挂载，旧文档的撤销栈和延迟回填不能进入另一标签。源码编辑器卸载时把历史暂存于当前窗口，切回时仅在标签、路径和正文都匹配时复用。关闭标签后释放，不写入会话。滚动位置按标签缓存在本窗口，恢复时等待连续两帧稳定，以覆盖 CodeMirror 实测行高后的滚动调整。
- `AppLayout` 为手动保存、另存为、自动保存和关闭确认传入目标标签的文件快照。选择路径后，`fileService` 为相同路径串行执行准备和写入，其他路径可以并行。自动保存发现外部冲突会在提交前退出。写入返回时先接收其间的输入，仅在标签和编辑快照都匹配时替换正文。先前写入只改变保存基准时，排队中的下一次保存沿该次变更继续，用户编辑或外部重读会中断该关联。若原路径已经写入且期间仅正文变化，则保留最新编辑，以实际写入内容更新保存基准和修改标记。Word 导出也在读取正文前同步输入。
- `sessionStore` 的单标签阈值为 262,144 个 UTF-16 码元，单份快照的 JSON 上限为 2,097,152 个码元。仅已保存、路径有效且没有未决冲突的文本标签可以省略正文。超出总量时优先缩减大标签，按各标签实际序列化长度差计算，无需逐个重写全部 JSON。浏览器配额不足时再尝试只保留可重读文件的路径与元数据。
- 无路径、未保存或路径无效的草稿优先保留。若这些数据仍超出总量，尽量复用同标签同路径的旧副本，同时更新其余标签并报告失败。状态栏提示出现时，最新草稿可能只在内存中。
- DOCX 转换结果不写入快照，恢复时重新转换。被省略正文的标签以 `draftPersisted=false` 标记，重读前不能将空占位写回。重读失败标记路径无效，本次不循环重试。具有有效正文但原路径已失效的文档可另存。

- 普通无 guard 的 dirty 标签现在也在同路径写入队列执行实际基线核对（不依赖 watcher 通知）。在图片落盘前拒绝不匹配或不可读取的基线；不做闲置轮询，也不是原子 CAS。

## 多窗口架构（ISS-164 / DEC-102）

- `useSession` 管理各窗口的标签。主窗口沿用 `folia.session.v1`，独立窗口使用 `folia.session.v1.window.<label>`。每个窗口只修改自己的快照，正常编辑防抖 800 ms，页面离开时同步保存。
- `TabBar` 有至少两个标签时可拖出非占位标签。创建独立窗口前先按目标 label 备份待移交标签，再调用 `create_tab_window`。无可用快照则保留原标签。发送期间暂时移除原编辑入口，失败时只还原这一个标签。接收窗口由 URL 取得 label 和 tabIds，旧版交接回退时仅选取指定 ID。
- 向已有窗口拖放时，目标通过 `tab:drop-requested` 通知源窗口，源窗口通过 `tab:merge-back` 携带完整标签、交接编号和有效期。接收方在锁内先把交接标记由 `pending` 改为 `claim`，再把交接编号放入 `transferReceipts`，与完整快照一次写入。普通备份和重载保留各笔尚未确认的回执。源窗口从存储通知或超时后的快照核对回执再完成移交，清理标记失败不撤销已接收的正文。接收与超时恢复通过同一把 Web Lock 串行处理，按交接编号核对有效期和暂存标记。确认未接收时先撤销标记或等凭据失效，再恢复原标签。若独立接收窗口先关闭，主窗口清理其快照前会把仍待确认的回执转存为 `ok`，转存失败则保留快照。
- 原稿在移交期间只写入源会话的 `transferBackups`。文本备份完整保留当时的正文，即使磁盘上有同名文件也不省略。备份超出预算时停止移交，原标签留在源窗口。只读 DOCX 仍按原路径重读。遇到未决的 `claim`、标记丢失、读取、解析或取锁失败时重试三次，仍无法核实则保留这份备份。重载或主窗口接管遗留会话时备份不会自动开放编辑。用户主动打开后，可编辑文档获得新标签 ID 和空路径。
- 恢复副本用 `resourceBasePath` 解析原目录中的图片和链接，此路径不参与自动保存或文件监听。首次另存时，`rebaseDocumentResources` 使用源码编辑器已有的 Markdown 语法树区分代码与列表续行。含公式标记或 YAML 文档头时，额外让本地 Lute 解析带地址编号的临时副本。只有链接目标与 HTML 节点中的地址允许换算。写盘使用原文与换算后的目录前缀，保留公式、元数据和换行。先换算可识别的 Markdown 链接、引用定义、静态 HTML 媒体、样式属性和样式块中的 `url()` 与 `@import`，再写入新插图。正文写入成功后清除原目录关联。资源仍留在原目录。跨磁盘的相对链接、HTML `base` 和检测出的歧义地址会阻止换算，可在原目录另存。不会解析动态脚本或符号链接。
- 缺少 Web Locks 时不向已有窗口移交，标签保留在源窗口。窗口内尚有临时图片引用时，需先保存对应文档。Rust 只跟踪独立窗口的标签 ID，列表发生变化才调用 `update_tab_window_tabs`。
- Rust 拦截 `CloseRequested` 并发送 `request:confirm-close`。前端逐一询问未保存标签，确认后写入快照并调用 `confirm_close`。明确放弃的无路径内容不再恢复，有原件的标签仅保留重读信息。后续退出事件不能再用关闭前的状态覆盖结果。
- 独立窗口销毁前通过 `window:closed` 告知主窗口剩余 ID。主窗口从对应快照回收标签。异常退出时下次启动使用 `getAllWindows` 排除仍存活的窗口，查询失败保留原快照。合并结果写入成功并且原串未变时才清理已接收的备份。
- 回收同 ID 同路径标签时保留已知冲突，即使两份正文相同。接收窗口内同路径的其他标签须在自动保存前核对各自的基线。若主窗口已有同 ID 的另一版正文，独立窗口中的不同草稿以新 ID、无路径副本保留，避免两个版本自动写入同一文件。前端 IPC 封装见 `src/services/tabWindowService.ts`，窗口权限范围见 `src-tauri/capabilities/default.json`。

## 富媒体统一渲染管线（DEC-119 / DEC-120 / DEC-121）

### 设计动机

ISS-156 / 168 / 169 / 176 / 177 / 178 / 63 在 2026-06 至 2026-07 一个月内连续修复本地图片、SVG 清洗、SVG 拆块、HTTPS CSP、Mermaid detached-node 竞争，每次都按单一格式追加孤立补丁。2026-07-12 真实 Tauri v0.4.7 生产探针稳定复现「HTML 复制无 SVG / Word 预览 svg=0」的跨 surface 分叉结果，证明「各 surface 局部正确 ≠ 系统正确」。DEC-119 决定按 Phase 0–4 顺序重构：先建立统一完成契约与失败测试，再实现统一渲染入口，最后落到 CI 矩阵。

### 统一渲染入口（DEC-120 / RenderCoordinator）

```
                  ┌─────────────────────────────┐
                  │ RenderCoordinator           │
                  │ src/services/renderCoordinator.ts │
                  │                             │
 Markdown  ───►   │  createRenderCoordinator() │
  source         │   → renderMarkdownArtifact │
  + options      │     (source, options)       │ ──► RenderArtifact
                 │                             │     { html, generation,
                 │  - MutationObserver 等待    │       diagnostics[] }
                 │    .language-mermaid <svg>  │
                 │    .language-math katex     │     surface ∈ {
                 │  - 5s 软超时                │       html-preview,
                 │  - generation / abort       │       html-export,
                 │  - Vditor.preview reject    │       word-preview,
                 │    透传到外层 artifact     │       docx-export }
                 └─────────────────────────────┘
                              │
       ┌──────────────────────┼──────────────────────┐
       ▼                      ▼                      ▼
 wordPreviewArtifactService   WechatPreviewPane     WordPaperPreviewPane
 (Markdown → Word HTML)        (HTML 预览 + 复制)    (Word 纸张预览 + DOCX)
```

关键不变量：
- `after()` 与 `data-render="1"` 都不是完成信号；完成信号是「`language-mermaid` 子树含 `<svg>` 且其他终态谓词满足」+ 5s 软超时兜底
- generation 单调递增；旧 generation 完成时只能丢弃，不能写 artifact
- AbortSignal.abort() 让当前 generation resolve 为 aborted artifact，UI 显示 loading 占位而非半成品
- diagnostics 含 code ∈ {aborted, timeout, mermaid-timeout, math-timeout, render-error, generation-superseded}

### 主 IR 输入路径（DEC-118 继承 + DEC-119 增量）

主 IR 使用 `sanitizeIrDom` 清洗并通过 `resolveLocalImages` 解析相对图片。异步代码渲染只操作 `.vditor-ir__preview` 内的副本。Mermaid 等渲染器生成的节点和错误提示不会写进可编辑代码。

### 受管图片资源（DEC-119 / DEC-121）

1. 粘贴、拖入或选择图片时，`ImageAssetStore` 在窗口内按内容去重。对应文档尚无落盘记录时，Markdown 使用带「待落盘」标记的临时图片链接。
2. 选定保存路径后，只处理当前正文引用的图片。Rust 的 `write_managed_asset` 在同目录的 `<文档名>.assets/` 中排他创建文件，重名时追加序号并返回实际文件名。以文件系统解析的目录为准，允许大小写等价的目录和指向文档子目录的目录链接，拒绝解析到文档目录本身、外部或受限位置。
3. 前端按目标文档记录文件名，将相对链接中的空格等特殊字符编码，再写一次正文。写入失败保留修改状态。重试同一路径会复用已成功的图片。原有相对链接和远程链接不自动迁移。
4. 图片字节仅在当前窗口内存中保留。恢复后发现已失效的待落盘标记会停止保存并提示重新插图。图片成功而正文失败时可能留下未引用的文件。

### 失败诊断结构

RenderCoordinator 暴露的 diagnostics 是 Phase 2 / 3 / 4 跨 surface 错误提示的统一中间产物。当前 UI 层只做了最小映射（WechatPreviewPane 显示「HTML 预览生成失败」、Word 预览显示空白页 + console warn）；后续 Phase 3 把 diagnostics 映射到统一的 UI 占位组件（占位插画 + 短文案 + 「详情」按钮展开 diagnostics）。

### CI 矩阵（DEC-119 Phase 4）

`.github/workflows/ci.yml` 新增独立 `playwright` job（ubuntu-latest + 安装 Chromium with-deps + 跑 3 个 e2e spec 文件）：
- `e2e/rich-media-cross-surface.spec.ts`：HTML 复制 + Word 预览 + 跨 surface 一致性
- `e2e/rich-media-fixture-matrix.spec.ts`：6 个 fixture 的端到端可用性
- `e2e/mermaid-ir-renders.spec.ts`：DEC-118 主 IR mermaid 回归
failure 时自动上传 `test-results/` 与 `playwright-report/` 为 7 天 artifact。macOS WKWebView / Windows WebView2 真实桌面验证仍由 release.yml 负责，不在本 CI 矩阵内。

## Word 导出预设能力矩阵（DEC-123 / ISS-181 / ISS-182）


> 字段在两条管线（DOCX 导出 / Word 纸张预览）中的支持程度真源。
> 维护规则：**新增字段必须同步更新此表，并配套真实 DOCX XML 回归**（呼应 DECISIONS「只加入 DOCX 真正支持且有 XML 回归的配置」）。
> 关联：[ISS-181](TASKS.md)（schema 治理）、[ISS-182](TASKS.md)（预览保真）、[DEC-123](DECISIONS.md)（双管线产品定位）。
>
> 图例：✅ 支持（准确）｜⚠️ 近似模拟｜❌ 不支持｜➖ 不适用

#### 双管线定位（DEC-123）

- **DOCX 导出**：权威产物。按 `PresetConfig` 真实生成 `.docx`，字段映射由 `src/services/word/parser.ts` / `table-handler.ts` / `formatter.ts` / `style-mapping.ts` 实现。
- **Word 纸张预览**：HTML/CSS 实时模拟（`src/services/wordPreviewStyle.ts` + `src/components/WordPaperPreviewPane.tsx`），保持输入响应与快速反馈。**不追求像素级相同，不共用完整渲染引擎**。

两者共用同一份 `PresetConfig`，但消费方式不同。下表标注每个字段的实际支持情况，帮助用户理解「预览看到的」与「导出得到的」可能存在的差异。

#### 字段能力矩阵

#### 页面与版心

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `page.width` / `page.height` | ✅ | ✅ | cm → twips（DOCX）/ cm（预览纸张尺寸） |
| `page.margin_top/bottom/left/right` | ✅ | ✅ | 页边距；预览的页码节点定位也依赖它 |
| `fonts.default.{name,ascii,size,color}` | ✅ | ✅ | 默认正文 run 样式 / 纸张字体变量 |

#### 标题

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `titles.level1-4.{size,bold,align,space_before,space_after,indent,color,line_spacing,font,ascii}` | ✅ | ✅ | bold 由预设驱动（ISS-182 后预览不再硬编码粗体） |
| `titles.level5` / `titles.level6` | ✅ | ✅ | ISS-181 第二期起支持。docx 库 HEADING_5/HEADING_6，parser 正则 `#{1,6}`，4 个内置预设均有默认值；预览 CSS 变量 `--word-heading-5/6-*` |

#### 段落

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `paragraph.{line_spacing,first_line_indent,align}` | ✅ | ✅ | |

#### 页码与页眉页脚

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `page_number.{enabled,format,position,align,font,size}` | ✅ | ⚠️ | DOCX 用 PageNumber 字段（`1`/`x`/`1/x`）；预览自 ISS-182 起在页边距渲染页脚/页眉节点，**总页数用占位符 `—`**（模拟限制，真实以 DOCX 为准） |
| 任意页眉页脚文本 | ❌ | ❌ | schema 仅有页码，无任意文本字段。**ISS-181 第二期** |
| 分节 / 横向页面 / 显式分页符 | ❌ | ❌ | parser 当前只生成单一 section。**ISS-181 第三期** |

#### 表格

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `table.border_enabled` / `table.border_color` | ✅ | ✅ | |
| `table.border_width` | ✅ | ✅ | ISS-182 后预览按值映射（此前写死 1px） |
| `table.{line_spacing,row_height,cell_margin,cell_margins}` | ✅ | ✅ | |
| `table.{alignment,vertical_align}` | ✅ | ✅ | |
| `table.{header_font,body_font}` | ✅ | ✅ | |
| `table.{header_background_color,row_odd_background_color,row_even_background_color}` | ✅ | ✅ | |
| `table` 列宽（固定列宽） | ❌ | ❌ | 当前 `table-layout: fixed` 均分列宽，不支持逐列指定。**ISS-181 第三期** |
| 表头加粗 | ✅（无条件） | ✅（无条件） | 表头 `th` 在两条管线都固定加粗，**不受预设控制**（与标题 bold 不同） |

#### 代码 / 引用 / 数学 / 图片 / 水平线 / 列表

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `quotes.convert_to_chinese` | ✅ | ➖ | formatter 层转换，预览不涉及（预览显示 Markdown 原文） |
| `code_block.{label_font,content_font,left_indent,line_spacing}` | ✅ | ✅ | |
| `inline_code.{font,size,color}` | ✅ | ✅ | |
| `quote.{background_color,left_indent,font_size,line_spacing}` | ✅ | ✅ | |
| `math.{font,size,italic,color}` | ✅ | ⚠️ | 预览由 Vditor KaTeX 渲染，与 DOCX 的文本 fallback 形态不同 |
| `image.{display_ratio,max_width_cm,target_dpi,show_caption}` | ✅ | ⚠️ | 预览由浏览器解码；远程/本地资源失败时有诊断占位（ISS-179） |
| `horizontal_rule.{character,repeat_count,font,size,color,alignment}` | ✅ | ✅ | |
| `lists.{bullet,numbered,task}` | ✅ | ✅ | |
| 图片浮动（环绕方式） | ❌ | ❌ | **ISS-181 第三期** |

#### 可复用样式与映射（JSON v2）

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `styles.<name>.{font,size,color,bold,...}` | ✅ | ✅ | 经 `style-mapping.ts` 解析后覆盖各 builder；预览经内联轨 `applyTextStyle` |
| `styles.<name>.table.*` | ✅ | ✅ | |
| `markdown_mapping.<element>` | ✅ | ✅ | 键白名单见 `MARKDOWN_MAPPING_KEYS`；引用的样式必须存在于 `styles` |
| `html_mapping.tags.<tag>` | ✅ | ✅ | 当前仅支持 `table`（`HTML_MAPPING_TAGS`） |
| `html_mapping.selectors.<css>` | ⚠️ | ⚠️ | **双管线语义分裂**：DOCX 侧仅对 `<table>` 元素做 `matches` 选样式（`resolveHtmlTableStyleName`）；预览侧注入为通用 CSS 规则。同一 selector 在两条管线作用范围可能不同——**ISS-181 后续需统一定义或明确限制** |

#### 配色方案

| 字段路径 | DOCX 导出 | Word 预览 | 备注 |
|---|:---:|:---:|---|
| `colors.{primary,secondary,background,table_header_bg,table_header_fg,table_alt_row_bg}` | ❌ | ❌ | **类型已声明、模板未示范、两条管线都不消费**（grep 确认仅 `types.ts` 提及）。属「已声明未实现」，导入器不报未知（它在白名单里），但用户配置无效。待实现或从 schema 移除 |

#### 导入与诊断

- **未知字段**（ISS-181）：导入器对不在白名单树的字段返回 `warning` 诊断（不阻断导入，字段被忽略）。设置页导入后显示「N 个字段不被识别」。
- **`schemaVersion`**（ISS-181）：当前 `1`。缺失视为旧预设（兼容）。声明高于当前版本时给出诊断。
- 字段白名单的唯一真源是 `src/services/word/presetImport.ts` 的 `PRESET_CONFIG_SPEC`，与本表同源维护。
- 单位：原生 Folia JSON 假定单位已正确（cm / pt / 字符数）；md2word 风格 JSON 触发单位转换（dxa→cm 等）。

#### 已知预览/导出差异（非缺陷，按 DEC-123 有意设计）

1. **总页数**：DOCX 由 Word 自动填入；预览用占位符 `—`。
2. **Mermaid / SVG / 图片**：DOCX 用文本/栅格 fallback；预览用浏览器原生渲染 + 诊断占位。两者形态不同是有意的。
3. **数学公式**：DOCX 文本 fallback；预览 KaTeX 矢量。
4. **超长段落 / 超高表格行**：预览可能被纸张 `overflow:hidden` 截断（分页只拆顶层节点）；DOCX 不受影响。**ISS-182 后续**会加告警。

### 主窗口边界持久化（Issue #178）

`src-tauri/src/window_state.rs` 在 setup 恢复主窗口，Moved/Resized/ScaleFactorChanged 维护内存中的普通边界，关闭请求与退出事件保存到应用配置目录的 `window-state.json`。只记录位置和尺寸，不包含文档信息；tear-off 窗口不写入。恢复时验证版本、有限数值和尺寸范围；按保存原点所在（或最近）工作区的缩放构造统一物理矩形，再比较各屏重叠、限制窗口及最小尺寸。保存使用 PID/进程内序号与 create_new 独占创建同目录临时文件，完整写入并关闭句柄后 rename，避免并发进程共享临时文件。异常记录回退默认边界，I/O 失败仅记录日志。

## 本地诊断与异步回填（Issue #179）

`diagnosticLog` 在单窗口内存中保存最多 500 条白名单事件及 128 项匿名标签映射。读取/保存请求采用递增编号，通过 WeakMap 关联文件对象与完成事件；不读取正文或路径作为日志字段。`useSession` 记录标签激活、回填候选和实际文件对象变化，编辑器记录 source/ready/input 事件。清除只影响诊断，窗口退出即释放；`diagnosticExportService` 仅按用户操作导出 Markdown 内 JSON，桌面端复用 `write_opened_document`，浏览器端下载 Blob。

保存/重读回填 action `replaceFileIfUnchanged` 同时匹配原标签 ID 与原 `OpenedFile` 对象，晚返回不能更新当前其他标签，也不能覆盖已编辑、已关闭或被后续完成替换的快照。Vditor 初始化按文档 ID 隔离；旧实例输入和旧 source 帧回调被丢弃。此机制保护会话回填，不保证已经发出的并发磁盘写入顺序。

手动重读也由 reducer 核对原文件快照，只有回填实际生效才清除外部修改提示。Vditor 各程序性写入的 RAF 带写入代次，避免旧回调解锁新写入；新 source 已等于当前值时主动释放旧守卫。保存日志将取消与完成分开，并避免首次保存的嵌套重复请求。

WYSIWYG 组件以 tab ID 作为 React key，给不同标签独立宿主节点。即使 Vditor 自身等待 Lute 的旧回调在销毁后继续运行，也只能写入旧标签的脱离节点，不能覆盖当前标签宿主。
