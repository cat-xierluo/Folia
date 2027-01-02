mod window_state;

use std::{
  borrow::Cow,
  collections::{HashMap, HashSet},
  io::{Read, Write},
  path::{Path, PathBuf},
  sync::{Arc, Mutex},
  time::Instant,
};

use tauri::Emitter;
use tauri::{LogicalPosition, Manager, TitleBarStyle, WebviewUrl, WebviewWindowBuilder};

use notify::{
  event::EventKind as NotifyEventKind, Event, RecommendedWatcher, RecursiveMode, Watcher,
};

struct OpenedPaths(Mutex<Vec<String>>);

/// 全局监听状态：路径 → (watcher, 所属窗口集合, 最近一次事件时间戳)
///
/// 设计要点（ISS-162）：
/// - watcher 必须常驻，否则一释放就停止监听。放 `tauri::State` 而不是局部。
/// - 单文件轮询补 atomic-replace 时用 `last_event` 去重，避免和 notify 自身事件重复触发。
struct AppState {
  watchers: Mutex<HashMap<PathBuf, WatchEntry>>,
  /// ISS-164：tear-off tab 窗口追踪。label → 该窗口持有的 tabId 列表。
  /// 窗口被关闭时通过 `window:closed` 事件告知主窗口回收 tab（DEC-102）。
  tab_windows: Mutex<HashMap<String, TabWindowEntry>>,
}

/// ISS-164：单条 tab 窗口追踪记录。
struct TabWindowEntry {
  /// 创建时初始放入窗口的 tab id 列表；后续可由前端通过 `update_tab_window_tabs`
  /// 增量追加（同一窗口可容纳多 tab）。用于关闭窗口时把仍未移交的 tab 退回主窗口。
  tab_ids: Vec<String>,
}

struct WatchEntry {
  /// 持有 watcher 即维持监听句柄；Drop 时 watcher 停止监听。
  _watcher: RecommendedWatcher,
  /// 同一路径可能由多个窗口同时监听；同一窗口重复注册保持幂等。
  owners: HashSet<String>,
  /// 最近一次 notify 事件时间；轮询补 emit 时跳过时间窗内的相同路径。
  last_event: Mutex<Instant>,
}

#[tauri::command]
fn pending_opened_paths(app: tauri::AppHandle) -> Vec<String> {
  let state = app.state::<OpenedPaths>();
  let mut paths = state.0.lock().unwrap();
  std::mem::take(&mut *paths)
}

/// 单个受支持文档允许打开的最大字节数（ISS-159）。
///
/// 10MB Markdown 已远超常规长文档；超长文件此前会把 `Vec<u8>` 经 Tauri 序列化成
/// JSON 数字数组，造成数倍内存峰值并卡死 WebView。这里在读取前用 metadata 拦截，
/// 避免超大文件直接 OOM。如需放宽，调整该常量即可。
const MAX_OPENED_DOCUMENT_BYTES: u64 = 10 * 1024 * 1024;

/// 单个受管图片资产允许写入的最大字节数（ISS-197）。
///
/// 截图 / 照片级粘贴资源通常远低于该值（数 MB 内）；20MB 上限只为拦住
/// 异常构造的 IPC 请求把数 GB JSON 数字数组灌进内存，不是常规业务约束。
const MAX_MANAGED_ASSET_BYTES: usize = 20 * 1024 * 1024;

/// 二进制导出（write_binary_export）允许的最大字节数（ISS-201 review MAJOR-3）。
///
/// 与 MAX_MANAGED_ASSET_BYTES 分离：导出的 docx 是应用自身产物而非外部 IPC
/// 输入，图文混排法律文档可轻松超过 20MB——main 上 fs writeFile 无上限，
/// 硬套资产上限会让「曾经成功的导出」升级后静默失败（回归）。200MB 只拦
/// 伪造 IPC 大包（威胁模型），远超真实文档量级。
const MAX_EXPORT_BYTES: usize = 200 * 1024 * 1024;

/// 受管图片资产允许的扩展名白名单（小写）。与前端媒体插入层接受的
/// `image/*` mime 对齐取超集；超出列表的请求一律拒绝——防止伪造 IPC
/// 把任意脚本 / 可执行内容写进 `<doc>.assets/`。
/// HTML 演示本地资源允许的扩展名白名单（ISS-201 review MAJOR-1）。
///
/// 前端 `htmlPresentationService` 的内联范围包含 `<script src>` / `<link
/// rel=stylesheet>` / `video|audio|source` / `poster` / `<img>` / 字体——
/// 与编辑器图片通道（media_mime_type，仅图片）语义不同，独立白名单：
/// 脚本/样式/媒体/字体 + 图片。视频大小上限单独评估（见 MAX_MEDIA_BYTES）。
#[cfg(test)]
const PRESENTATION_RESOURCE_EXTENSIONS: &[&str] = &[
  // 图片（与 media_mime_type 一致）
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif",
  // 样式 / 脚本
  "css", "js", "mjs",
  // 视频 / 音频
  "mp4", "webm", "ogv", "mp3", "wav", "ogg", "m4a", "aac",
  // 字体
  "woff", "woff2", "ttf", "otf", "eot",
  // 文本类演示资源
  "vtt", "json",
];

/// 推断 presentation 资源的 mime（内联 data URL / iframe src 用）。
fn presentation_resource_mime(path: &Path) -> Option<&'static str> {
  let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
  Some(match ext.as_str() {
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "gif" => "image/gif",
    "webp" => "image/webp",
    "bmp" => "image/bmp",
    "ico" => "image/x-icon",
    "svg" => "image/svg+xml",
    "avif" => "image/avif",
    "css" => "text/css",
    "js" | "mjs" => "text/javascript",
    "mp4" => "video/mp4",
    "webm" => "video/webm",
    "ogv" => "video/ogg",
    "mp3" => "audio/mpeg",
    "wav" => "audio/wav",
    "ogg" => "audio/ogg",
    "m4a" => "audio/mp4",
    "aac" => "audio/aac",
    "woff" => "font/woff",
    "woff2" => "font/woff2",
    "ttf" => "font/ttf",
    "otf" => "font/otf",
    "eot" => "application/vnd.ms-fontobject",
    "vtt" => "text/vtt",
    "json" => "application/json",
    _ => return None,
  })
}

const MANAGED_ASSET_EXTENSIONS: &[&str] = &[
  "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico", "tiff", "tif", "heic", "heif",
];

/// 从文档文件名推导受管资产目录基础名（不含扩展名）。
/// 与前端 `deriveDocBaseName` 规则一致：`a.b.md` → `a.b`；无扩展名或
/// 隐藏文件（`.gitignore`，最后一个点在首位）时保留原名。
fn derive_doc_base_name(file_name: &str) -> &str {
  match file_name.rfind('.') {
    Some(index) if index > 0 => &file_name[..index],
    _ => file_name,
  }
}

/// 取资产文件名末段扩展名（小写）。`.png` 这类隐藏文件形态（点在首位）
/// 不视为扩展名，返回 None。
fn managed_asset_extension(file_name: &str) -> Option<String> {
  let index = file_name.rfind('.')?;
  if index == 0 {
    return None;
  }
  Some(file_name[index + 1..].to_ascii_lowercase())
}

/// 判断给定资产文件名是否落在受管图片扩展名白名单内。
fn is_managed_asset_extension(file_name: &str) -> bool {
  match managed_asset_extension(file_name) {
    Some(ext) => MANAGED_ASSET_EXTENSIONS.contains(&ext.as_str()),
    None => false,
  }
}

/// A preliminary path stat avoids opening known invalid files, but a normal
/// file can grow while it is being read (for example, during synchronization).
/// Bound the actual reader independently of its metadata.
#[derive(Debug)]
enum BoundedReadError {
  Io(std::io::Error),
  NotRegularFile,
  TooLarge(u64),
}

fn read_bounded_bytes(reader: impl Read, limit: u64) -> Result<Vec<u8>, BoundedReadError> {
  let mut bytes = Vec::new();
  // Read one sentinel byte beyond the permitted length to distinguish an exact
  // limit from a larger file. Never return a truncated successful document.
  reader.take(limit.saturating_add(1)).read_to_end(&mut bytes).map_err(BoundedReadError::Io)?;
  if bytes.len() as u64 > limit {
    return Err(BoundedReadError::TooLarge(bytes.len() as u64));
  }
  Ok(bytes)
}

fn read_bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>, BoundedReadError> {
  let file = std::fs::File::open(path).map_err(BoundedReadError::Io)?;
  let metadata = file.metadata().map_err(BoundedReadError::Io)?;
  if !metadata.is_file() {
    return Err(BoundedReadError::NotRegularFile);
  }
  if metadata.len() > limit {
    return Err(BoundedReadError::TooLarge(metadata.len()));
  }
  read_bounded_bytes(file, limit)
}

/// 校验、限额并读取受支持文档的全部字节。返回 `Vec<u8>` 以便单测断言内容；
/// `read_opened_document` 命令再将其包成原始字节 [`tauri::ipc::Response`]，
/// 避免 `Vec<u8>` 被序列化成 JSON 数字数组导致的 IPC 内存膨胀。
fn read_opened_document_bytes(path: &Path) -> Result<Vec<u8>, String> {
  if !is_openable_document_path(path) {
    return Err("unsupported document type".into());
  }
  // ISS-172：与 watch_path / resolveLocalResourcePath 共享同一份路径黑名单，
  // 防止前端 / XSS 注入代码用扩展名合法的 `.md` / `.html` 旁路读取 /etc/passwd
  // 之类敏感文件。命中黑名单直接拒绝，不读 metadata（避免提前暴露文件是否存在）。
  if is_denied_root(path) {
    return Err(format!(
      "path is on the denied roots list: {}",
      path.display()
    ));
  }

  // 文件名、符号链接及 .. 不能改变已经检查的目标类型和路径边界。
  let canonical = canonical_allowed_document_path(path)?;
  if !is_openable_document_path(&canonical) {
    return Err("unsupported document type".into());
  }
  // 先用 metadata 拦截非普通文件和超大文件，避免阻塞或读入后才发现 OOM。
  let metadata = std::fs::metadata(&canonical)
    .map_err(|error| format!("failed to read document: {error}"))?;
  if !metadata.is_file() {
    return Err("document must be a regular file".into());
  }
  if metadata.len() > MAX_OPENED_DOCUMENT_BYTES {
    // 该文案被前端 fileService 的 OVERSIZED_FILE_PATTERN 匹配以决定是否弹原生提示；
    // 改文案时需同步 src/services/fileService.test.ts 的 BACKEND_OVERSIZED_FILE_ERROR（ISS-159）。
    return Err(format!(
      "file too large: {} bytes exceeds the {} byte limit",
      metadata.len(),
      MAX_OPENED_DOCUMENT_BYTES
    ));
  }

  read_bounded_file(&canonical, MAX_OPENED_DOCUMENT_BYTES)
    .map_err(|error| match error {
      BoundedReadError::Io(error) => format!("failed to read document: {error}"),
      BoundedReadError::NotRegularFile => "document must be a regular file".into(),
      BoundedReadError::TooLarge(size) => format!(
        "file too large: at least {size} bytes exceeds the {MAX_OPENED_DOCUMENT_BYTES} byte limit"
      ),
    })
    .and_then(|bytes| ensure_read_back_complete(bytes.len(), metadata.len()).map(|()| bytes))
}

/// ISS-218：iCloud「优化 Mac 存储」/ OneDrive 按需文件这类云同步卷上，已卸载本地
/// 副本的占位文件 `stat` 仍报告原始长度，正常情况下 `read` 会阻塞等待按需下载后
/// 返回完整内容；但下载失败 / 同步中间态下可能读回 0 字节。把「stat 非空、读回为空」
/// 当作错误抛出，而不是把一份空文档交给前端——否则编辑器瞬间空白，session 持久化
/// 固化空草稿，用户再敲一个字 autosave 就把空内容写回磁盘覆盖原文。
/// 真实的空文件（stat 长度 0）不受影响。
fn ensure_read_back_complete(read_len: usize, expected_len: u64) -> Result<(), String> {
  if read_len == 0 && expected_len > 0 {
    return Err(format!(
      "document read back empty while metadata reports {expected_len} bytes (cloud placeholder not downloaded?)"
    ));
  }
  Ok(())
}

#[tauri::command]
fn read_opened_document(path: String) -> Result<tauri::ipc::Response, String> {
  let path = PathBuf::from(path);
  // ISS-197：与 write / watch / write_managed_asset 一致，强制绝对路径，
  // 防止相对路径落到进程 cwd 再被操控。
  if !is_absolute_path(&path) {
    return Err(format!("path must be absolute: {}", path.display()));
  }
  // 用 tauri::ipc::Response 返回原始字节，前端 invoke 直接拿到 ArrayBuffer，
  // 跳过 JSON 数字数组序列化，内存峰值从原始文件的数倍降到约一倍（ISS-159）。
  Ok(tauri::ipc::Response::new(read_opened_document_bytes(&path)?))
}

/// 原子替换写入：同目录独占创建临时文件，写完 fsync 后 rename 覆盖目标。
/// 自动保存频繁触发，原地截断写入在崩溃/断电时会把原文停留在半写状态；
/// rename 前原文始终完整，失败只清理本次临时文件、不动原文。
/// 调用方传入的 target 已由 resolve_allowed_write_target 解析为真实路径，
/// 因此符号链接本身不会被替换成普通文件，链接语义保留。
fn atomic_write_bytes(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
  use std::sync::atomic::{AtomicU64, Ordering};
  static NEXT_TEMPORARY: AtomicU64 = AtomicU64::new(0);

  let parent = target.parent().ok_or_else(|| {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, "target parent directory is missing")
  })?;
  target.file_name().ok_or_else(|| {
    std::io::Error::new(std::io::ErrorKind::InvalidInput, "target file name is missing")
  })?;
  // 已有文件保留原权限；新文件用默认权限。
  let existing_permissions = std::fs::metadata(target).ok().map(|m| m.permissions());

  let (temporary, mut file) = loop {
    // 临时文件名的长度独立于合法目标名称，避免长文件名加后缀超出
    // 文件系统的单个路径分量上限。仍由同目录 create_new 独占创建。
    let name = format!(
      ".folia-tmp-{}-{}",
      std::process::id(),
      NEXT_TEMPORARY.fetch_add(1, Ordering::Relaxed)
    );
    let temporary = parent.join(name);
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary) {
      Ok(file) => break (temporary, file),
      Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(error) => return Err(error),
    }
  };

  let result = (|| {
    file.write_all(bytes)?;
    if let Some(permissions) = &existing_permissions {
      file.set_permissions(permissions.clone())?;
    }
    file.sync_all()?;
    drop(file);
    std::fs::rename(&temporary, target)?;
    // 目录项落盘（Unix）：rename 后 fsync 父目录，断电不丢新文件。
    #[cfg(unix)]
    {
      if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
      }
    }
    Ok::<(), std::io::Error>(())
  })();
  if result.is_err() {
    let _ = std::fs::remove_file(&temporary);
  }
  result
}

#[tauri::command]
fn write_opened_document(path: String, content: String) -> Result<(), String> {
  let path = PathBuf::from(path);
  let target = validate_writable_document(&path)?;

  atomic_write_bytes(&target, content.as_bytes()).map_err(|error| format!("failed to write document: {error}"))
}

/// 校验「可写文档」目标路径：绝对路径 + 可写扩展名白名单 + denied-root 黑名单。
/// ISS-172 抽出的共享校验链（write_opened_document / write_binary_export 复用）。
fn validate_writable_document(path: &Path) -> Result<PathBuf, String> {
  if !is_absolute_path(path) {
    return Err(format!("path must be absolute: {}", path.display()));
  }
  if !is_writable_document_path(path) {
    return Err("unsupported document type".into());
  }
  // ISS-172：写入同样走路径黑名单，避免任何代码（含 XSS 注入）用合法后缀的写入
  // 覆盖 /etc / .ssh / C:\Windows 等敏感文件。与 read / watch 共享单一来源。
  if is_denied_root(path) {
    return Err(format!(
      "path is on the denied roots list: {}",
      path.display()
    ));
  }
  let target = resolve_allowed_write_target(path)?;
  if !is_writable_document_path(&target) {
    return Err("unsupported document type".into());
  }
  Ok(target)
}

/// 解析实际目标并复查文档 / 监听路径黑名单；先检查表层路径以保持原拒绝语义。
fn canonical_allowed_document_path(path: &Path) -> Result<PathBuf, String> {
  if is_denied_root(path) {
    return Err(format!("path is on the denied roots list: {}", path.display()));
  }
  let canonical = std::fs::canonicalize(path)
    .map_err(|error| format!("failed to resolve document path: {error}"))?;
  if is_denied_root(&canonical) {
    return Err(format!("path is on the denied roots list: {}", canonical.display()));
  }
  Ok(canonical)
}

/// 真正注册监听时复核实际路径，但继续使用原登记键。
/// 取消监听不需要文件仍存在，不能把此步骤放到通用路径键解析里。
fn validate_watch_registration(raw: &str) -> Result<PathBuf, String> {
  let key = validate_watch_path(raw)?;
  canonical_allowed_document_path(&key)?;
  Ok(key)
}

/// 已有目标跟随合法链接解析；新文件必须位于可解析且允许的父目录。
/// 悬空链接不是新文件，拒绝解析错误，而不是绕过校验后写入链接所指位置。
fn resolve_allowed_write_target(path: &Path) -> Result<PathBuf, String> {
  match std::fs::symlink_metadata(path) {
    Ok(_) => {
      let canonical = canonical_allowed_document_path(path)?;
      if !std::fs::metadata(&canonical).map_err(|error| format!("failed to stat document: {error}"))?.is_file() {
        return Err("document must be a regular file".into());
      }
      Ok(canonical)
    }
    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
      let parent = path.parent().ok_or_else(|| "document parent directory is missing".to_string())?;
      let file_name = path.file_name().ok_or_else(|| "document file name is missing".to_string())?;
      let parent = canonical_allowed_document_path(parent)?;
      if !parent.is_dir() {
        return Err("document parent must be a directory".into());
      }
      Ok(parent.join(file_name))
    }
    Err(error) => Err(format!("failed to inspect document path: {error}")),
  }
}

/// 二进制导出落盘（ISS-201）：Word 导出（.docx）等由「导出对话框选择的
/// 绝对路径 + 应用自身生成的字节」构成的写入。与 write_opened_document
/// 共享 denied-root 黑名单，但扩展名白名单独立——.docx 不属于可打开
/// 文档类型，不能让导出通道反过来放宽文档白名单。
///
/// 字节上限用独立的 MAX_EXPORT_BYTES(与资产上限分离,理由见其注释)。
///
/// ISS-215/219：IPC 序列化收敛。此前 `(path, bytes: Vec<u8>)` 走 JSON 数字
/// 数组序列化，200MB 级 docx 在 webview 序列化与 Rust 反序列化两侧各有
/// 数倍内存峰值，与 read 侧 `tauri::ipc::Response` 的原始字节通道不对称。
/// 现优先使用 raw request：字节作为 `InvokeBody::Raw` 原样直达，路径经
/// `x-folia-export-path` header 携带（前端 encodeURIComponent，header 值
/// 保证 ASCII；此处 percent-decode 还原）。若平台把 body 降级为 JSON，
/// 请求适配层负责兼容后仍进入本函数；校验链零变化。
fn write_export_bytes(path: &Path, bytes: &[u8]) -> Result<(), String> {
  if !is_absolute_path(path) {
    return Err(format!("path must be absolute: {}", path.display()));
  }
  let ext = path
    .extension()
    .and_then(|extension| extension.to_str())
    .map(|extension| extension.to_ascii_lowercase())
    .unwrap_or_default();
  if !matches!(ext.as_str(), "docx") {
    return Err(format!("unsupported export extension: .{ext}"));
  }
  if is_denied_root(path) {
    return Err(format!(
      "path is on the denied roots list: {}",
      path.display()
    ));
  }
  if bytes.len() > MAX_EXPORT_BYTES {
    return Err(format!(
      "export payload too large: {} bytes exceeds the {} byte limit",
      bytes.len(),
      MAX_EXPORT_BYTES
    ));
  }

  let target = resolve_allowed_write_target(path)?;
  if !target.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("docx")) {
    return Err("unsupported export extension for resolved document".into());
  }
  atomic_write_bytes(&target, bytes).map_err(|error| format!("failed to write export: {error}"))
}

/// 解码 `x-folia-export-path` header（前端 `encodeURIComponent` 的逆）。
/// header 值必须是合法 UTF-8 的 percent 编码字符串；解码后交给
/// `write_export_bytes` 的绝对路径 / 白名单 / 黑名单校验链。
fn decode_export_path_header(value: &str) -> Result<PathBuf, String> {
  percent_encoding::percent_decode_str(value)
    .decode_utf8()
    .map(|decoded| PathBuf::from(decoded.into_owned()))
    .map_err(|error| format!("invalid x-folia-export-path header: {error}"))
}

/// 严格把 JSON 数字数组还原为字节。Tauri 在部分 WebView / 平台会把二进制
/// invoke body 降级成 JSON array；兼容降级不应以静默截断或丢弃非法元素为代价。
fn decode_export_json_bytes(values: &[serde_json::Value]) -> Result<Vec<u8>, String> {
  if values.len() > MAX_EXPORT_BYTES {
    return Err(format!(
      "export payload too large: {} bytes exceeds the {} byte limit",
      values.len(),
      MAX_EXPORT_BYTES
    ));
  }
  values
    .iter()
    .enumerate()
    .map(|(index, value)| {
      value
        .as_u64()
        .filter(|number| *number <= u8::MAX as u64)
        .map(|number| number as u8)
        .ok_or_else(|| format!("invalid export byte at index {index}"))
    })
    .collect()
}

/// 解析 Word 导出 IPC 契约。
///
/// 首选 ISS-215 的 raw body + header 路径；同时兼容两种 JSON 形态：
/// 1. Tauri 把 ArrayBuffer / Uint8Array 降级后的数字数组（路径仍在 header）；
/// 2. ISS-215 之前发布版本使用的 `{ path, bytes }` 对象。
///
/// 三条路径最终都进入 `write_export_bytes`，不会绕过路径、扩展名或大小校验。
fn decode_binary_export_request<'a>(
  headers: &tauri::http::HeaderMap,
  body: &'a tauri::ipc::InvokeBody,
) -> Result<(PathBuf, Cow<'a, [u8]>), String> {
  let header_path = || {
    headers
      .get("x-folia-export-path")
      .and_then(|value| value.to_str().ok())
      .ok_or_else(|| "missing x-folia-export-path header".to_string())
      .and_then(decode_export_path_header)
  };

  match body {
    tauri::ipc::InvokeBody::Raw(bytes) => Ok((header_path()?, Cow::Borrowed(bytes))),
    tauri::ipc::InvokeBody::Json(serde_json::Value::Array(values)) => Ok((
      header_path()?,
      Cow::Owned(decode_export_json_bytes(values)?),
    )),
    tauri::ipc::InvokeBody::Json(serde_json::Value::Object(payload)) => {
      let path = payload
        .get("path")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| "missing legacy export path".to_string())?;
      let bytes = payload
        .get("bytes")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(|| "missing legacy export bytes".to_string())?;
      Ok((
        PathBuf::from(path),
        Cow::Owned(decode_export_json_bytes(bytes)?),
      ))
    }
    tauri::ipc::InvokeBody::Json(_) => Err("unsupported JSON export body".into()),
  }
}

#[tauri::command]
fn write_binary_export(request: tauri::ipc::Request) -> Result<(), String> {
  let (path, bytes) = decode_binary_export_request(request.headers(), request.body())?;
  write_export_bytes(&path, bytes.as_ref())
}

/// 将粘贴 / 拖入的图片字节写入文档同目录的 `<doc>.assets/` 子目录，原子分配不冲突的文件名
/// （DEC-119 决策 6/7，ISS-179 Phase 3 最小落盘）。
///
/// 路径解析：`documentPath` 的父目录 + `assetRelativePath` → 目标绝对路径。
/// 例如 `/work/案件.md` + `案件.assets/img.png` → `/work/案件.assets/img.png`。
///
/// 安全校验（与 read/write/watch 共享 denied-root 黑名单）：
/// 1. 文档路径必须是绝对路径；
/// 2. 文档与解析后的资源路径均不得命中 denied-root 黑名单；
/// 3. 资源相对路径第一段必须等于 `<文档基础名>.assets`，扩展名必须在图片
///    白名单内（ISS-197：此前只约束「落在父目录下」，rel 仍可指向覆盖
///    文档本身或任意文件名）；
/// 4. 字节数不超过 `MAX_MANAGED_ASSET_BYTES`（ISS-197）；
/// 5. 解析后的资源路径必须落在文档父目录之下（防 `../` 遍历逃逸到任意位置）。
///
/// 字节由前端以 `Vec<u8>`（JSON 数字数组）传入。图片资源通常在数 MB 内，
/// 序列化开销可接受；大文件读取侧的 raw-bytes 优化（ISS-159）不适用于此路径。
#[tauri::command]
fn write_managed_asset(
  document_path: String,
  asset_relative_path: String,
  bytes: Vec<u8>,
) -> Result<String, String> {
  use std::io::Write;

  let doc_path = PathBuf::from(&document_path);
  if !is_absolute_path(&doc_path) {
    return Err(format!("document path must be absolute: {document_path}"));
  }
  if is_denied_root(&doc_path) {
    return Err(format!(
      "document path is on the denied roots list: {document_path}"
    ));
  }

  // ISS-197：字节总量上限，防伪造 IPC 用超大 JSON 数字数组制造内存尖峰。
  if bytes.len() > MAX_MANAGED_ASSET_BYTES {
    return Err(format!(
      "asset too large: {} bytes exceeds the {} byte limit",
      bytes.len(),
      MAX_MANAGED_ASSET_BYTES
    ));
  }

  // 文档父目录（落盘根）。无父目录说明 document_path 本身是文件名，拒绝。
  let parent = doc_path.parent().ok_or_else(|| {
    format!("cannot resolve parent directory of document: {document_path}")
  })?;

  // 拒绝资源相对路径里的 `..` 段（资源必须落在 `<doc>.assets/` 之下，
  // 不允许逃逸到文档目录之外）。跨平台分隔符统一为 `/` 后按段检查。
  let normalized_rel = asset_relative_path.replace('\\', "/");
  for segment in normalized_rel.split('/') {
    if segment == ".." {
      return Err(format!(
        "asset relative path must not contain parent references (..): {asset_relative_path}"
      ));
    }
  }
  if normalized_rel.is_empty() || normalized_rel.ends_with('/') {
    return Err(format!("asset relative path must target a file: {asset_relative_path}"));
  }

  // ISS-197：第一段必须等于 `<文档基础名>.assets`，文件名扩展名必须在图片
  // 白名单内。注释口径（"`<doc>.assets/`"）此前只是前端约定，这里把它变成
  // 强制约束，防伪造请求覆盖文档本身或写入任意脚本名。
  let segments: Vec<&str> = normalized_rel.split('/').collect();
  let doc_file_name = doc_path
    .file_name()
    .map(|name| name.to_string_lossy().to_string())
    .ok_or_else(|| format!("cannot resolve document file name: {document_path}"))?;
  let expected_dir = format!("{}.assets", derive_doc_base_name(&doc_file_name));
  if segments.len() != 2 || segments[0] != expected_dir {
    return Err(format!(
      "asset relative path must target '<doc>.assets/<file>' (expected first segment '{expected_dir}'): {asset_relative_path}"
    ));
  }
  if !is_managed_asset_extension(segments[1]) {
    return Err(format!(
      "asset file name must have a managed image extension ({}): {}",
      MANAGED_ASSET_EXTENSIONS.join("/"),
      asset_relative_path
    ));
  }

  let target = parent.join(&normalized_rel);
  if is_denied_root(&target) {
    return Err(format!(
      "resolved asset path is on the denied roots list: {}",
      target.display()
    ));
  }

  // canonicalize 父目录后比对，确认解析结果确实落在文档目录之下（双重保险，
  // 防止符号链接等让 join 结果逃逸）。父目录不存在（未保存的新文档）在此步拦截。
  let canonical_parent = std::fs::canonicalize(parent).map_err(|error| {
    format!("failed to canonicalize document directory: {error}")
  })?;
  if is_denied_root(&canonical_parent) {
    return Err(format!("resolved document directory is on the denied roots list: {}", canonical_parent.display()));
  }
  let asset_dir = canonical_parent.join(&expected_dir);
  match std::fs::create_dir(&asset_dir) {
    Ok(()) => {},
    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {},
    Err(error) => return Err(format!("failed to create asset directory: {error}")),
  }
  // 大小写不敏感的卷会保留已有目录的大小写，目录也可能是指向本地子目录的链接。
  // 以真实路径的组件划定边界，不能通过链接写到父目录本身或其外部。
  let canonical_assets = std::fs::canonicalize(&asset_dir)
    .map_err(|error| format!("failed to canonicalize asset directory: {error}"))?;
  if canonical_assets == canonical_parent || !canonical_assets.starts_with(&canonical_parent)
    || is_denied_root(&canonical_assets) {
    return Err(format!("resolved asset directory escapes document directory: {}", canonical_assets.display()));
  }
  if !canonical_assets.is_dir() {
    return Err(format!("asset path is not a directory: {}", canonical_assets.display()));
  }

  let file_name = segments[1];
  // 上方已校验图片扩展名。
  let dot = file_name.rfind('.').expect("validated image extension");
  let (stem, extension) = file_name.split_at(dot);
  // 同名文件过多时也限制尝试次数。
  for index in 1..=10_000 {
    let candidate = if index == 1 {
      file_name.to_string()
    } else {
      format!("{stem}-{index}{extension}")
    };
    let path = canonical_assets.join(&candidate);
    match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
      Ok(mut file) => {
        // 创建后若路径已被其他进程替换，按路径清理会误删他人文件。失败时报告残片路径。
        file.write_all(&bytes).map_err(|error| format!("failed to write asset (partial file may remain at {}): {error}", path.display()))?;
        return Ok(candidate);
      },
      Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
      Err(error) => return Err(format!("failed to create asset: {error}")),
    }
  }
  Err(format!("failed to allocate asset filename after 10000 attempts: {file_name}"))
}

/// 媒体文件大小上限：base64 膨胀 4/3（20MB 源 → ~27MB 字符串），WebView
/// 同屏多图时内存可控；超限 Err → 前端保留原 src 走占位显示。
const MAX_MEDIA_BYTES: u64 = 20 * 1024 * 1024;

/// ISS-206 post-merge review：媒体命令专用黑名单，与前端
/// `htmlPresentationService::SENSITIVE_PATH_PREFIXES` / `SENSITIVE_PATH_SEGMENTS`
/// 完整对齐（共享的 DENY_PATH_PREFIXES 是 read/write/watch 的文档目录级
/// 黑名单，语义不同且更窄——例如没有 /private/etc 变体；直接写
/// `/private/etc/...` 形态可穿过共享列表，故媒体命令独立对齐）。
const MEDIA_DENY_PATH_PREFIXES: &[&str] = &[
  // Unix system directories（与前端 SENSITIVE_PATH_PREFIXES 一致）
  "/etc",
  "/private/etc",
  "/system",
  "/system/volumes",
  "/usr",
  "/bin",
  "/sbin",
  "/var",
  "/private/var",
  "/dev",
  "/proc",
  "/sys",
  "/root",
  "/library/keychains",
  "/private/var/keychain",
  // Windows system directories (forward-slash form)
  "c:/windows",
  "c:/$recycle.bin",
  "c:/program files",
  "c:/program files (x86)",
  "c:/programdata",
];

/// 段级黑名单：路径任意一段命中即拒（凭证目录）。
const MEDIA_DENY_PATH_SEGMENTS: &[&str] = &[".ssh", ".gnupg", ".aws"];

fn is_media_denied_path(path: &Path) -> bool {
  let Some(normalized) = security_path_string(path) else {
    return true;
  };
  if normalized.is_empty() {
    return true;
  }
  for prefix in MEDIA_DENY_PATH_PREFIXES {
    if normalized == *prefix || normalized.starts_with(&format!("{prefix}/")) {
      return true;
    }
  }
  if normalized.split('/').any(|segment| MEDIA_DENY_PATH_SEGMENTS.contains(&segment)) {
    return true;
  }
  false
}

/// 扩展名 → MIME 白名单。编辑器图片读取仅支持图片。
fn media_mime_type(path: &Path) -> Option<&'static str> {
  let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
  Some(match ext.as_str() {
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "gif" => "image/gif",
    "webp" => "image/webp",
    "bmp" => "image/bmp",
    "ico" => "image/x-icon",
    "svg" => "image/svg+xml",
    "avif" => "image/avif",
    _ => return None,
  })
}

/// ISS-206 / Issue #138：读本地媒体文件字节并编码为 data URL。
///
/// 背景：旧 asset 协议 scope 仅 `$HOME/**`（现已停止注册广泛 asset 协议），
/// `$HOME` 之外的图片（/tmp、外置卷）一律 `asset protocol not configured
/// to allow the path` → 编辑器显示「图片数据损坏」占位。改由受控命令读
/// 字节转 data URI，天然不受 asset scope 限制，且与 ISS-201「持久 IO 收敛
/// 到自定义命令」同向。
///
/// 安全约束（多层，与 write_managed_asset 同风格）：
/// 1. 绝对路径；命中媒体专用黑名单 is_media_denied_path 拒绝
///    （表层 + canonicalize 后各查一次）；
/// 2. 扩展名白名单（media_mime_type），任意二进制不可读出；
/// 3. canonicalize 后二次黑名单校验（防符号链接把表层合法路径指进受限目录）；
/// 4. 大小上限 MAX_MEDIA_BYTES，超限拒绝。
#[tauri::command]
fn read_media_as_data_url(path: String) -> Result<String, String> {
  let media_path = PathBuf::from(&path);
  if !is_absolute_path(&media_path) {
    return Err(format!("media path must be absolute: {path}"));
  }
  if is_media_denied_path(&media_path) {
    return Err(format!(
      "media path is on the denied roots list: {path}"
    ));
  }

  media_mime_type(&media_path)
    .ok_or_else(|| format!("unsupported media extension: {path}"))?;

  let canonical = std::fs::canonicalize(&media_path)
    .map_err(|error| format!("failed to resolve media path: {error}"))?;
  if is_media_denied_path(&canonical) {
    return Err(format!(
      "canonical media path is on the denied roots list: {}",
      canonical.display()
    ));
  }

  let mime = media_mime_type(&canonical)
    .ok_or_else(|| format!("unsupported media extension: {}", canonical.display()))?;
  let metadata = std::fs::metadata(&canonical)
    .map_err(|error| format!("failed to stat media file: {error}"))?;
  if !metadata.is_file() {
    return Err("media must be a regular file".into());
  }
  let size = metadata.len();
  if size > MAX_MEDIA_BYTES {
    return Err(format!(
      "media file exceeds the {MAX_MEDIA_BYTES}-byte limit: {size} bytes ({path})"
    ));
  }

  let bytes = read_bounded_file(&canonical, MAX_MEDIA_BYTES)
    .map_err(|error| match error {
      BoundedReadError::Io(error) => format!("failed to read media file: {error}"),
      BoundedReadError::NotRegularFile => "media must be a regular file".into(),
      BoundedReadError::TooLarge(size) => format!(
        "media file exceeds the {MAX_MEDIA_BYTES}-byte limit: at least {size} bytes ({path})"
      ),
    })?;
  use base64::Engine as _;
  Ok(format!(
    "data:{mime};base64,{}",
    base64::engine::general_purpose::STANDARD.encode(bytes)
  ))
}

/// HTML 演示/预览的本地资源内联读取（ISS-201）：`resolveLocalResourcePath`
/// 在前端把 `<img src>` / `<link href>` 等解析为绝对路径后，由此命令读取
/// 字节，前端自行转 data URI（htmlPresentationService 的既有消费形态）。
/// 校验链复用媒体命令：绝对路径 + 媒体黑名单（含 /private/var 等）+
/// 扩展名白名单 + 大小上限 + canonicalize 双重校验。
#[tauri::command]
fn read_presentation_resource(path: String, media_only: Option<bool>) -> Result<tauri::ipc::Response, String> {
  let resource_path = PathBuf::from(&path);
  if !is_absolute_path(&resource_path) {
    return Err(format!("resource path must be absolute: {path}"));
  }
  if is_media_denied_path(&resource_path) {
    return Err(format!(
      "resource path is on the denied roots list: {path}"
    ));
  }
  if presentation_resource_mime(&resource_path).is_none() {
    return Err(format!("unsupported resource extension: {path}"));
  }

  let canonical = std::fs::canonicalize(&resource_path)
    .map_err(|error| format!("failed to resolve resource path: {error}"))?;
  if is_media_denied_path(&canonical) {
    return Err(format!(
      "canonical resource path is on the denied roots list: {}",
      canonical.display()
    ));
  }

  if presentation_resource_mime(&canonical).is_none() {
    return Err(format!("unsupported resource extension: {}", canonical.display()));
  }
  // 旧媒体迁移仅允许既有图片和音视频类型，原路径与实际目标类型必须一致。
  if media_only.unwrap_or(false) {
    let original = presentation_resource_mime(&resource_path);
    let resolved = presentation_resource_mime(&canonical);
    if original != resolved || !(media_mime_type(&canonical).is_some() || matches!(resolved, Some("video/mp4" | "video/webm" | "video/ogg" | "audio/mpeg" | "audio/wav" | "audio/ogg" | "audio/mp4" | "audio/aac"))) {
      return Err("resource is not an allowed media type".into());
    }
  }
  let metadata = std::fs::metadata(&canonical)
    .map_err(|error| format!("failed to stat resource file: {error}"))?;
  if !metadata.is_file() {
    return Err("resource must be a regular file".into());
  }
  let size = metadata.len();
  if size > MAX_MEDIA_BYTES {
    return Err(format!(
      "resource file exceeds the {MAX_MEDIA_BYTES}-byte limit: {size} bytes ({path})"
    ));
  }

  let bytes = read_bounded_file(&canonical, MAX_MEDIA_BYTES)
    .map_err(|error| match error {
      BoundedReadError::Io(error) => format!("failed to read resource file: {error}"),
      BoundedReadError::NotRegularFile => "resource must be a regular file".into(),
      BoundedReadError::TooLarge(size) => format!(
        "resource file exceeds the {MAX_MEDIA_BYTES}-byte limit: at least {size} bytes ({path})"
      ),
    })?;
  Ok(tauri::ipc::Response::new(bytes))
}

/// 监听系统根或敏感目录黑名单前缀（ISS-162，借鉴 horseMD chokidar 防御）。
///
/// 大小写不敏感比较：macOS HFS+/APFS 默认大小写不敏感（区分大小写是可选），Windows NTFS
/// 默认不敏感；这里统一按不敏感处理，避免 `C:\Windows` / `c:\windows` 绕过。
const DENY_PATH_PREFIXES: &[&str] = &[
  "/dev",
  "/etc",
  // macOS 上 /etc、/dev 的真实挂载点是 /private/etc、/private/dev；
  // canonicalize 后前缀变为 /private/...，原列表存在旁路空隙（ISS-197）。
  "/private/etc",
  "/private/dev",
  "/system",
  "/system/volumes",
  // Windows 路径，统一小写比较。
  "c:/windows",
  "c:/$recycle.bin",
];

/// 跨平台绝对路径判定。
///
/// `Path::is_absolute()` 在 macOS / Linux 上对 `C:\Windows\System32` 这种 Windows
/// 路径返回 false（因为 Path 在编译期绑定到目标平台），而 Tauri 的 Windows 构建
/// 同样可能在 macOS 开发者机器上做跨平台单测。这里额外接受 `^[A-Za-z]:[\\/]`
/// 形式的盘符路径，模拟 Windows 视角的"绝对"，避免黑名单前缀绕过。
fn is_absolute_path(path: &Path) -> bool {
  if path.is_absolute() {
    return true;
  }
  let raw = path.to_string_lossy();
  if raw.len() < 3 {
    return false;
  }
  let bytes = raw.as_bytes();
  bytes[0].is_ascii_alphabetic()
    && bytes[1] == b':'
    && (bytes[2] == b'\\' || bytes[2] == b'/')
}

/// 安全比较使用统一分隔符和大小写；Windows canonicalize 返回 verbatim path
/// （例如 //?/C:/...）。设备命名空间、非普通 verbatim 路径默认拒绝。
fn security_path_string(path: &Path) -> Option<String> {
  let mut normalized = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
  if normalized.starts_with("//./") {
    return None;
  }
  if let Some(rest) = normalized.strip_prefix("//?/") {
    if let Some(unc) = rest.strip_prefix("unc/") {
      normalized = format!("//{unc}");
    } else if rest.as_bytes().get(1) == Some(&b':') && rest.as_bytes().get(2) == Some(&b'/') {
      normalized = rest.to_owned();
    } else {
      return None;
    }
  }
  Some(normalized)
}

/// 路径命中系统级黑名单前缀（大小写不敏感，跨平台分隔符）。
fn is_denied_root(path: &Path) -> bool {
  let Some(normalized) = security_path_string(path) else {
    return true;
  };
  let normalized = normalized.trim_end_matches('/');
  if normalized.is_empty() {
    return true;
  }
  DENY_PATH_PREFIXES.iter().any(|prefix| {
    normalized == *prefix || normalized.strip_prefix(prefix).is_some_and(|rest| rest.starts_with('/'))
  })
}

/// 注册和取消监听使用同一个路径键。取消监听不需要目标仍存在。
fn watch_path_key(raw: &str) -> Result<PathBuf, String> {
  let path = PathBuf::from(raw);
  if !is_absolute_path(&path) {
    return Err(format!("path must be absolute: {raw}"));
  }
  if is_denied_root(&path) {
    return Err(format!("path is on the denied roots list: {raw}"));
  }
  let trimmed = path.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
  Ok(PathBuf::from(trimmed))
}

fn validate_watch_path(raw: &str) -> Result<PathBuf, String> {
  let path = watch_path_key(raw)?;
  if !path.exists() {
    return Err(format!("path does not exist: {raw}"));
  }
  Ok(path)
}

/// 同一路径已有监听时，仅登记另一个窗口，不重复创建 native watcher。
fn add_watch_owner(state: &AppState, key: &Path, owner: &str) -> bool {
  let mut watchers = state.watchers.lock().unwrap();
  if let Some(entry) = watchers.get_mut(key) {
    entry.owners.insert(owner.to_owned());
    return true;
  }
  false
}

/// 并发注册可能在创建 watcher 后发现路径已登记；合并所有权，锁外释放冗余句柄。
fn register_watch_entry(state: &AppState, key: PathBuf, entry: WatchEntry) {
  let unused = {
    let mut watchers = state.watchers.lock().unwrap();
    if let Some(existing) = watchers.get_mut(&key) {
      existing.owners.extend(entry.owners.iter().cloned());
      Some(entry)
    } else {
      watchers.insert(key, entry);
      None
    }
  };
  drop(unused);
}

fn release_watch_owner(state: &AppState, key: &Path, owner: &str) {
  let removed = {
    let mut watchers = state.watchers.lock().unwrap();
    let empty = watchers.get_mut(key).is_some_and(|entry| {
      entry.owners.remove(owner);
      entry.owners.is_empty()
    });
    if empty { watchers.remove(key) } else { None }
  };
  // notify 回调也会获取 watchers 锁，不能持锁销毁 watcher。
  drop(removed);
}

fn release_window_watches(state: &AppState, owner: &str) {
  let removed = {
    let mut watchers = state.watchers.lock().unwrap();
    let empty: Vec<PathBuf> = watchers.iter_mut().filter_map(|(key, entry)| {
      entry.owners.remove(owner);
      entry.owners.is_empty().then(|| key.clone())
    }).collect();
    empty.iter().filter_map(|key| watchers.remove(key)).collect::<Vec<_>>()
  };
  drop(removed);
}

/// 注册一个文件 / 目录监听，事件通过 `watch:changed` emit 到前端（ISS-162）。
/// 错误通过 `watch:error` emit 而非 panic，确保 watcher 后台任务异常不拖垮应用。
#[tauri::command]
fn watch_path(path: String, window: tauri::Window, app: tauri::AppHandle) -> Result<(), String> {
  let canonical = validate_watch_registration(&path)?;
  let owner = window.label();
  let state = app.state::<AppState>();
  if add_watch_owner(&state, &canonical, owner) {
    return Ok(());
  }

  let app_for_handler = app.clone();
  let canonical_for_handler = canonical.clone();
  let last_event = Instant::now();

  // ISS-218：按路径记录内容指纹（mtime + 字节长度）。iCloud「优化 Mac 存储」卸载 /
  // 重新下载本地副本、xattr / ownership 变更等只动 ctime，notify 却同样上报
  // Modify(Data(Content))；前端若照单重读，卸载的文件会被立刻拉回本地（与系统
  // 优化存储对抗），弱网下重读失败或读空还会把编辑器打成空白。这里在 emit 前
  // 用指纹把「内容真的变了」和「只是 metadata 动了」分开，见 classify_modify。
  // 监听单文件时先记下当前指纹，否则卸载前的首个事件会因无历史指纹被保守放行。
  let fingerprints: Arc<Mutex<HashMap<PathBuf, ContentFingerprint>>> =
    Arc::new(Mutex::new(HashMap::new()));
  if let Some(snapshot) = snapshot_file(&canonical) {
    if !snapshot.is_dir {
      fingerprints
        .lock()
        .unwrap()
        .insert(canonical.clone(), snapshot.fingerprint);
    }
  }
  let fingerprints_for_handler = Arc::clone(&fingerprints);

  let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
    match res {
      Ok(event) => {
        // 仅向该 watcher 注册的根路径及其子项事件感兴趣。
        let is_relevant = event.paths.iter().any(|p| {
          p == &canonical_for_handler
            || p.starts_with(&canonical_for_handler)
        });
        if !is_relevant {
          return;
        }

        // 更新时间戳，给 atomic-replace 轮询去重。
        if let Some(state) = app_for_handler.try_state::<AppState>() {
          if let Some(entry) = state.watchers.lock().unwrap().get(&canonical_for_handler) {
            if let Ok(mut stamp) = entry.last_event.lock() {
              *stamp = Instant::now();
            }
          }
        }

        let kind = map_event_kind(&event.kind);
        for event_path in &event.paths {
          let emitted_kind = match kind {
            "modify" => {
              // 拿不到锁（回调线程曾 panic 毒化）时退回旧行为：照单转发。
              let Ok(mut fingerprints) = fingerprints_for_handler.lock() else {
                let _ = emit_watch_changed(&app_for_handler, event_path, "modify");
                continue;
              };
              match classify_modify(event_path, snapshot_file(event_path), &mut fingerprints) {
                ModifyVerdict::Content => "modify",
                ModifyVerdict::Evicted => "evicted",
                ModifyVerdict::MetadataOnly => continue,
              }
            }
            "remove" => {
              if let Ok(mut fingerprints) = fingerprints_for_handler.lock() {
                fingerprints.remove(event_path);
              }
              "remove"
            }
            other => other,
          };
          let _ = emit_watch_changed(&app_for_handler, event_path, emitted_kind);
        }
      }
      Err(error) => {
        // 关键：不 panic，统一 emit 错误事件，让前端决定如何降级（ISS-162）。
        let _ = app_for_handler.emit(
          "watch:error",
          serde_json::json!({
            "path": canonical_for_handler.to_string_lossy(),
            "message": error.to_string(),
          }),
        );
      }
    }
  })
  .map_err(|error| format!("failed to create watcher: {error}"))?;

  let mode = if canonical.is_dir() {
    RecursiveMode::Recursive
  } else {
    RecursiveMode::NonRecursive
  };
  watcher
    .watch(&canonical, mode)
    .map_err(|error| format!("failed to start watch: {error}"))?;

  let entry = WatchEntry {
    _watcher: watcher,
    owners: HashSet::from([owner.to_owned()]),
    last_event: Mutex::new(last_event),
  };
  register_watch_entry(&state, canonical, entry);

  Ok(())
}

/// 取消监听指定路径；路径未注册时返回 Ok(()) 而非 Err（幂等）。
#[tauri::command]
fn unwatch_path(path: String, window: tauri::Window, app: tauri::AppHandle) -> Result<(), String> {
  // 即使目标文件已被外部删除，仍需回收原路径的登记。
  if let Ok(key) = watch_path_key(&path) {
    release_watch_owner(&app.state::<AppState>(), &key, window.label());
  }
  Ok(())
}

fn map_event_kind(kind: &NotifyEventKind) -> &'static str {
  match kind {
    NotifyEventKind::Create(_) => "create",
    NotifyEventKind::Remove(_) => "remove",
    NotifyEventKind::Modify(_) => "modify",
    _ => "modify",
  }
}

fn emit_watch_changed(app: &tauri::AppHandle, path: &Path, kind: &str) -> tauri::Result<()> {
  app.emit(
    "watch:changed",
    serde_json::json!({
      "path": path.to_string_lossy(),
      "kind": kind,
    }),
  )
}

// ──────── ISS-218 iCloud 卸载 / metadata-only 事件分流 ────────

/// 文件内容指纹：mtime + 字节长度。
///
/// 实测（macOS 15，iCloud Drive「优化 Mac 存储」）：卸载本地副本、按需下载回来、
/// 上传完成后的 xattr 回写，都只改 ctime、不改 mtime 与长度；真实内容写入必然
/// 改 mtime（APFS 纳秒精度）或长度。两者相等即视为「内容未变」。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ContentFingerprint {
  modified: Option<std::time::SystemTime>,
  len: u64,
}

impl ContentFingerprint {
  fn of(metadata: &std::fs::Metadata) -> Self {
    Self {
      modified: metadata.modified().ok(),
      len: metadata.len(),
    }
  }
}

/// `classify_modify` 需要的一次 stat 快照；`None` 表示 stat 失败（文件已不在 / 无权限）。
#[derive(Clone, Copy, Debug)]
struct FileSnapshot {
  fingerprint: ContentFingerprint,
  is_dir: bool,
  /// macOS：iCloud 已卸载本地副本的占位文件（`SF_DATALESS`）。其它平台恒为 false。
  dataless: bool,
}

fn snapshot_file(path: &Path) -> Option<FileSnapshot> {
  let metadata = std::fs::metadata(path).ok()?;
  Some(FileSnapshot {
    fingerprint: ContentFingerprint::of(&metadata),
    is_dir: metadata.is_dir(),
    dataless: is_dataless(&metadata),
  })
}

/// `SF_DATALESS`（`<sys/stat.h>`）：文件内容不在本地、访问时由 File Provider 按需
/// 拉取。iCloud Drive 卸载本地副本后文件即带此标志（实测 `st_flags = 0x40000060`）。
#[cfg(target_os = "macos")]
fn is_dataless(metadata: &std::fs::Metadata) -> bool {
  use std::os::macos::fs::MetadataExt;
  const SF_DATALESS: u32 = 0x4000_0000;
  metadata.st_flags() & SF_DATALESS != 0
}

#[cfg(not(target_os = "macos"))]
fn is_dataless(_metadata: &std::fs::Metadata) -> bool {
  false
}

/// watcher 对一条 Modify 事件的分流结论。
#[derive(Debug, PartialEq, Eq)]
enum ModifyVerdict {
  /// 内容变了（或无法判断）→ 以 `modify` 转发，前端按 ISS-188 重读。
  Content,
  /// iCloud 卸载了本地副本：文件仍在、内容在逻辑上未变、下次读取按需下载。
  /// 以 `evicted` 转发供前端感知，前端不重读——重读会把文件立刻拉回本地。
  Evicted,
  /// 只动了 metadata（按需下载完成 / xattr / ownership 等），指纹与上次一致 → 不转发。
  MetadataOnly,
}

/// 用「stat 指纹是否变化」判断一条 Modify 事件是否值得前端重读。
///
/// - stat 失败：可能是 atomic-replace 的删旧瞬间，保守按内容变化处理（fail-open），
///   并清掉过期指纹，后续新文件的首个事件会重新建档。
/// - 目录：不做指纹，照旧转发。
/// - dataless：不更新指纹——内容没变，之后按需下载回来时指纹仍与卸载前一致，
///   整个「卸载 → 下载」往返对前端零打扰。
fn classify_modify(
  path: &Path,
  snapshot: Option<FileSnapshot>,
  fingerprints: &mut HashMap<PathBuf, ContentFingerprint>,
) -> ModifyVerdict {
  let Some(snapshot) = snapshot else {
    fingerprints.remove(path);
    return ModifyVerdict::Content;
  };
  if snapshot.is_dir {
    return ModifyVerdict::Content;
  }
  if snapshot.dataless {
    return ModifyVerdict::Evicted;
  }
  match fingerprints.insert(path.to_path_buf(), snapshot.fingerprint) {
    Some(previous) if previous == snapshot.fingerprint => ModifyVerdict::MetadataOnly,
    _ => ModifyVerdict::Content,
  }
}

// ──────── ISS-164 tear-off tab 多窗口支持（DEC-102） ────────

/// ISS-164：合法的 tear-off 窗口 label。
///
/// Tauri 2 要求窗口 label 非空且符合 `[a-zA-Z0-9-_/]+` 字符集，且不能与已存在
/// 窗口 label 冲突。本函数做基础字符校验，把长度 / 字符越界等错误提前抛给前端，
/// 让 toast 直接展示「窗口标签不合法」而非依赖 Tauri 内部 panic。
pub fn is_valid_tab_window_label(label: &str) -> bool {
  !label.is_empty()
    && label.len() <= 64
    && label
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// ISS-164：创建（或复用）独立 tab 窗口。
///
/// - `label`：目标窗口 label，必须合法字符；冲突时返回 Err 让前端 toast 提示。
/// - `initial_tab_ids`：创建时塞入窗口的 tab id 列表（前端后续会通过
///   `tab:tear-off` / `tab:merge-back` 事件继续追加 / 移除）。
///
/// 该命令**不**持有 session 状态：tab 列表由前端 useSession + event bus 维护，
/// Rust 只记录 label ↔ tabIds 映射，用于关闭时回收未移交的 tab（DEC-102 方案 1）。
#[tauri::command]
fn create_tab_window(
  label: String,
  initial_tab_ids: Vec<String>,
  app: tauri::AppHandle,
) -> Result<(), String> {
  if !is_valid_tab_window_label(&label) {
    return Err(format!(
      "invalid tab window label '{label}': must match [a-zA-Z0-9_-]{{1,64}}"
    ));
  }

  // label 冲突：复用既有窗口（focus + 跳过创建），避免拖出第二个同名窗口。
  if let Some(existing) = app.get_webview_window(&label) {
    let _ = existing.unminimize();
    let _ = existing.show();
    let _ = existing.set_focus();
    return Ok(());
  }

  let url = tab_window_url(&label, &initial_tab_ids);

  // ISS-174：与主窗口一致的窗口装饰（macOS overlay title bar + traffic light
  // overlay 在工具栏左侧），避免撕出窗口顶部出现 NSWindow 标题栏分隔白线。
  // Windows / Linux 用 decorations(true) 显式声明带原生装饰，与主窗口行为一致。
  let mut builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
    .title(format!("Folia · {label}"))
    .inner_size(960.0, 680.0)
    .resizable(true)
    .min_inner_size(640.0, 420.0)
    .decorations(true);
  #[cfg(target_os = "macos")]
  {
    builder = builder
      .title_bar_style(TitleBarStyle::Overlay)
      .hidden_title(true)
      .traffic_light_position(LogicalPosition::new(16.0, 24.0));
  }
  builder
    .build()
    .map_err(|error| format!("failed to create tab window '{label}': {error}"))?;

  let entry = TabWindowEntry {
    tab_ids: initial_tab_ids,
  };
  let state = app.state::<AppState>();
  state
    .tab_windows
    .lock()
    .unwrap()
    .insert(label.clone(), entry);

  Ok(())
}

/// ISS-164：前端在窗口内追加 / 移除 tab 时同步 Rust 状态，使关闭窗口时能
/// 准确知道还有哪些 tabId 没被移交回主窗口。
#[tauri::command]
fn update_tab_window_tabs(
  label: String,
  tab_ids: Vec<String>,
  app: tauri::AppHandle,
) -> Result<(), String> {
  if !is_valid_tab_window_label(&label) {
    return Err(format!("invalid tab window label '{label}'"));
  }
  let state = app.state::<AppState>();
  let mut guard = state.tab_windows.lock().unwrap();
  if let Some(entry) = guard.get_mut(&label) {
    entry.tab_ids = tab_ids;
    Ok(())
  } else {
    // 关闭顺序竞争：窗口已关但前端还在追写，直接忽略。
    Ok(())
  }
}

/// ISS-164：把 Rust 状态里的 tab_ids 取出来，窗口关闭后由 `window:closed`
/// 事件携带发给主窗口回收。
fn take_tab_ids_for_window(app: &tauri::AppHandle, label: &str) -> Vec<String> {
  let state = app.state::<AppState>();
  let mut guard = state.tab_windows.lock().unwrap();
  guard
    .remove(label)
    .map(|entry| entry.tab_ids)
    .unwrap_or_default()
}

/// ISS-164：主动关闭某 label 的 tab 窗口（merge-back 时源窗口用）。
/// 前端无法直接 `invoke` 关闭别的窗口，需走这条 command。
///
/// 这是程序化关闭路径，走 destroy() 绕过 Issue #68 的 CloseRequested 拦截
/// （destroy 不触发 CloseRequested，无递归）。回收职责由 finalize_window_close
/// 在 destroy 前完成——必须在此处一次性 take + emit，不能由调用方预取，
/// 否则主窗口会收到空 remainingTabIds（ISS-174 review 发现的竞态）。
#[tauri::command]
fn close_tab_window(label: String, app: tauri::AppHandle) -> Result<(), String> {
  if !is_valid_tab_window_label(&label) {
    return Err(format!("invalid tab window label '{label}'"));
  }
  finalize_window_close(&app, &label);
  if let Some(window) = app.get_webview_window(&label) {
    window
      .destroy()
      .map_err(|error| format!("failed to close tab window '{label}': {error}"))?;
  }
  Ok(())
}

/// Issue #68：前端完成 dirty 确认（保存 / 不保存）后，调用本命令真正销毁
/// 当前窗口。主窗口 destroy = 进程退出；tear-off 窗口 destroy 前先回收 tab。
///
/// 注意：本命令接收 `tauri::Window`（命令调用者所在窗口），而非 label——
/// 这样无需前端回传 label，且天然只关闭「发起确认的那个窗口」。
#[tauri::command]
fn confirm_close(window: tauri::Window, app: tauri::AppHandle) -> Result<(), String> {
  let label = window.label().to_string();
  finalize_window_close(&app, &label);
  window
    .destroy()
    .map_err(|error| format!("failed to close window '{label}': {error}"))?;
  Ok(())
}

// ──────── ISS-192 设为默认 Markdown 应用（macOS 优先）────────

/// ISS-192：成功哨兵串。前端 defaultAppService 据此判定为「已设置」。
const SET_DEFAULT_APP_SUCCESS: &str = "success";
/// ISS-192：不支持自动设置平台的哨兵串。前端据此展示打开系统默认应用设置的引导。
///
/// `allow(dead_code)`：该常量仅在非 macOS 编译目标（Windows/Linux）的命令分支
/// 中被返回；macOS 构建里该分支被 cfg 掉，因此非测试构建会判为未使用。
/// 保留为常量是为了让 macOS / 非 macOS / 测试三处共用同一份哨兵真值。
#[allow(dead_code)]
const SET_DEFAULT_APP_UNSUPPORTED: &str = "unsupported";

/// Markdown 的标准 UTI（Uniform Type Identifier）。`.md` / `.markdown` 扩展名在
/// macOS 上均映射到该 UTI，因此只注册这一个即可覆盖两种扩展名。
///
/// 来源：`net.daringfireball.markdown` 是 Daring Fireball（Markdown 原作者）
/// 注册的 UTI，也是 LaunchServices 识别 Markdown 文档的标准标识。
const MARKDOWN_UTI: &str = "net.daringfireball.markdown";

/// 构造用于注册默认 Markdown handler 的 JXA（JavaScript for Automation）脚本。
///
/// 两个必须遵守的 macOS / JXA 约束（都踩过坑，见测试断言）：
///
/// 1. **参数顺序**：`LSSetDefaultRoleHandlerForContentType` 的签名是
///    `(contentType, role, handlerBundleID)`——role 是第 2 参、bundle ID 是
///    第 3 参。同家族的 `LSSetDefaultHandlerForURLScheme` 却是
///    `(scheme, bundleID, role)` 顺序，极易混淆；传反后 LaunchServices 返回
///    `-50`（paramErr），因为 role 槽位收到了 CFStringRef 指针、bundle ID
///    槽位收到了整数 `0xFFFFFFFF`。
/// 2. **CFStringRef 桥接**：JXA 调 C 函数时不会把 JS 字符串自动桥接为
///    `CFStringRef` 参数，必须用 `$.CFStringCreateWithCString` 显式构造；
///    直接传 JS 字符串同样得到 `-50`。
///
/// `0xFFFFFFFF` 即 `kLSRolesAll`（同时覆盖 viewer / editor / shell 角色），
/// 保证 Folia 既是默认编辑器也是默认查看器。
///
/// 最后一条表达式（函数返回值）作为 osascript 的结果输出：返回 0 表示成功
/// （OSStatus noErr），非 0 则是 LaunchServices 错误码。
///
/// 抽成独立纯函数以便单测断言脚本内容（bundle id / UTI 正确注入），避免在
/// 单测里真正 spawn osascript 改系统状态。
#[cfg(target_os = "macos")]
fn build_set_default_markdown_jxa(bundle_id: &str) -> String {
  // bundle_id 来自 tauri.conf.json 的 identifier，是受控字符串（反向域名格式
  // com.folia.reader），正常不含会破坏 JXA 字面量的字符。
  // 仍做一次转义以防 identifier 被改成含特殊字符的值。
  //
  // 顺序要紧：必须先转义反斜杠、再转义单引号。若反过来（只替单引号），
  // 反斜杠会原样进入 JXA 源码，形如 `'com.folia\'`——末尾反斜杠把收尾引号
  // 转义掉，字符串字面量不再闭合，JXA 直接抛 SyntaxError，脚本整体失效。
  let escaped_bundle = bundle_id.replace('\\', "\\\\").replace('\'', "\\'");
  format!(
    "ObjC.import('CoreServices');\n\
     const uti = $.CFStringCreateWithCString($.NULL, '{uti}', $.kCFStringEncodingUTF8);\n\
     const bundle = $.CFStringCreateWithCString($.NULL, '{escaped_bundle}', $.kCFStringEncodingUTF8);\n\
     $.LSSetDefaultRoleHandlerForContentType(uti, 0xFFFFFFFF, bundle)",
    uti = MARKDOWN_UTI
  )
}

/// macOS 上通过 osascript 执行 JXA，把本应用注册为 Markdown 默认打开程序。
///
/// 返回：
/// - `Ok(SET_DEFAULT_APP_SUCCESS)`：LaunchServices 报告成功（OSStatus == 0）。
/// - `Err(message)`：osascript 进程启动失败 / 非零退出 / LaunchServices 错误码。
///
/// 用 `std::process::Command` 而非 Tauri shell plugin，避免在 capabilities 里
/// 引入 shell 执行权限（任务约束：保持最小权限面）。
#[cfg(target_os = "macos")]
fn set_default_markdown_app_macos(bundle_id: &str) -> Result<String, String> {
  let script = build_set_default_markdown_jxa(bundle_id);

  let output = std::process::Command::new("osascript")
    .arg("-l")
    .arg("JavaScript")
    .arg("-e")
    .arg(&script)
    .output()
    .map_err(|error| format!("failed to spawn osascript: {error}"))?;

  if !output.status.success() {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let trimmed = stderr.trim();
    return Err(if trimmed.is_empty() {
      format!("osascript exited with status {}", output.status)
    } else {
      format!("osascript failed: {trimmed}")
    });
  }

  // osascript 把 JXA 最后一条表达式的值（OSStatus 数值）打印到 stdout。
  let stdout = String::from_utf8_lossy(&output.stdout);
  let status = stdout.trim();
  if status == "0" {
    Ok(SET_DEFAULT_APP_SUCCESS.to_string())
  } else {
    Err(format!(
      "LSSetDefaultRoleHandlerForContentType returned status {status}"
    ))
  }
}

/// ISS-192：把本应用设为系统默认 Markdown 应用。
///
/// - **macOS**：通过 osascript JXA 调用 CoreServices 的
///   `LSSetDefaultRoleHandlerForContentType`，把 UTI
///   `net.daringfireball.markdown`（覆盖 `.md` / `.markdown`）的默认 handler
///   指向本应用 bundle id（取自 tauri.conf.json `identifier`）。
/// - **其他平台（Windows / Linux）**：暂不支持自动设置，返回
///   [`SET_DEFAULT_APP_UNSUPPORTED`] 哨兵串，前端据此展示打开系统默认应用
///   设置的引导文案（不报错）。
///
/// 返回 `Result<String, String>`：Ok 为哨兵串（`success` / `unsupported`），
/// Err 为诊断信息。前端 [`defaultAppService`](../../services/defaultAppService)
/// 按哨兵串映射到本地化提示。
#[tauri::command]
fn set_as_default_markdown_app(app: tauri::AppHandle) -> Result<String, String> {
  #[cfg(target_os = "macos")]
  {
    // bundle id 取自 tauri.conf.json 的 identifier（源真值），随打包配置走，
    // 避免在 Rust 里硬编码导致与打包产物漂移。
    let bundle_id = app.config().identifier.clone();
    set_default_markdown_app_macos(&bundle_id)
  }
  #[cfg(not(target_os = "macos"))]
  {
    // 引用 app 以避免 unused-variable 警告（非 macOS 编译目标上 AppHandle 未使用）。
    let _ = &app;
    Ok(SET_DEFAULT_APP_UNSUPPORTED.to_string())
  }
}

/// 简易 percent-encoding（只覆盖我们用到的字符集），避免为这一点拉进 url crate。
fn urlencode(raw: &str) -> String {
  let mut out = String::with_capacity(raw.len());
  for byte in raw.bytes() {
    if byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.' {
      out.push(byte as char);
    } else {
      out.push_str(&format!("%{:02X}", byte));
    }
  }
  out
}

fn tab_window_url(label: &str, tab_ids: &[String]) -> String {
  let encoded_tab_ids = tab_ids
    .iter()
    .map(|id| urlencode(id))
    .collect::<Vec<_>>()
    .join(",");
  format!(
    "index.html?mode=tab-window&label={}&tabIds={}",
    urlencode(label),
    encoded_tab_ids
  )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  let app_state = AppState {
    watchers: Mutex::new(HashMap::new()),
    tab_windows: Mutex::new(HashMap::new()),
  };

  tauri::Builder::default()
    .manage(OpenedPaths(Mutex::new(collect_initial_open_paths())))
    .manage(app_state)
    .manage(window_state::WindowState::default())
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_fs::init())
    .plugin(tauri_plugin_opener::init())
    .plugin(tauri_plugin_process::init())
    .plugin(tauri_plugin_updater::Builder::new().build())
    .invoke_handler(tauri::generate_handler![
      pending_opened_paths,
      read_opened_document,
      write_opened_document,
      write_binary_export,
      read_presentation_resource,
      write_managed_asset,
      read_media_as_data_url,
      watch_path,
      unwatch_path,
      create_tab_window,
      update_tab_window_tabs,
      close_tab_window,
      confirm_close,
      set_as_default_markdown_app
    ])
    .setup(|app| {
      window_state::initialize(app);
      if cfg!(debug_assertions) {
        app.handle().plugin(
          tauri_plugin_log::Builder::default()
            .level(log::LevelFilter::Info)
            .build(),
        )?;
      }
      Ok(())
    })
    .on_window_event(|window, event| {
      // 原生销毁窗口时 WebView 不一定执行 React cleanup；只撤销这个窗口的所有权。
      if matches!(event, tauri::WindowEvent::Destroyed) {
        release_window_watches(&window.app_handle().state::<AppState>(), window.label());
      }
      if matches!(
        event,
        tauri::WindowEvent::Moved(_)
          | tauri::WindowEvent::Resized(_)
          | tauri::WindowEvent::ScaleFactorChanged { .. }
          | tauri::WindowEvent::CloseRequested { .. }
      ) {
        window_state::capture(window);
      }
      if matches!(event, tauri::WindowEvent::CloseRequested { .. }) && window.label() == "main" {
        window_state::save(window.app_handle());
      }
      // Issue #68：用户请求关闭窗口（红绿灯 / Cmd+Q / 窗口 X）时，先交给前端
      // 检查是否存在未保存修改（dirty 标签），由前端弹三选项确认框后决定真正
      // 关闭还是取消。这里只 prevent_close 并 emit `request:confirm-close`，
      // 真正的窗口销毁由前端 invoke `confirm_close`（内部 destroy()）完成。
      //
      // 必须走 Rust prevent_close 而非前端 onCloseRequested：历史教训（ISS-174
      // review，见 useSession.ts 注释）——前端 onCloseRequested 在 macOS Tauri
      // 2.11.0 上即便不调 preventDefault 也会误拦截 close，造成窗口无法销毁。
      //
      // 程序化关闭路径（merge-back 的 close_tab_window、确认后的 confirm_close）
      // 直接调 destroy()，destroy() 不会再触发 CloseRequested（无递归，见 Tauri
      // app.rs 注释），因此不会误触发本拦截逻辑。
      if let tauri::WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        let label = window.label().to_string();
        let _ = window.app_handle().emit(
          "request:confirm-close",
          serde_json::json!({ "label": label }),
        );
      }
    })
    .build(tauri::generate_context!())
    .expect("error while building tauri application")
    .run(|_app, _event| {
      if matches!(_event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
        window_state::save(_app);
      }
      #[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
      if let tauri::RunEvent::Opened { urls } = _event {
        let paths = opened_paths_from_urls(urls);
        if paths.is_empty() {
          return;
        }

        _app
          .state::<OpenedPaths>()
          .0
          .lock()
          .unwrap()
          .extend(paths.clone());

        if let Some(window) = _app.get_webview_window("main") {
          let _ = window.unminimize();
          let _ = window.show();
          let _ = window.set_focus();
        }

        let _ = _app.emit("opened-paths", paths);
      }
    });
}

/// Issue #68 / ISS-164：tear-off 窗口关闭前回收 tab 列表并 emit `window:closed`
/// 给主窗口。在真正 `destroy()` 之前调用——因为 destroy() 不再触发 CloseRequested
/// （无递归，见 Tauri app.rs 注释），tab 回收职责需要从旧的 CloseRequested handler
/// 迁移到程序化关闭路径（confirm_close / close_tab_window）。
///
/// 主窗口关闭 = 应用退出，AppState 跟着进程销毁，无需 emit 回收。
fn finalize_window_close(app: &tauri::AppHandle, label: &str) {
  if label == "main" {
    return;
  }
  let remaining = take_tab_ids_for_window(app, label);
  let _ = app.emit(
    "window:closed",
    serde_json::json!({
      "label": label,
      "remainingTabIds": remaining,
    }),
  );
}

fn collect_initial_open_paths() -> Vec<String> {
  std::env::args_os()
    .skip(1)
    .filter_map(|arg| openable_path_to_string(PathBuf::from(arg)))
    .collect()
}

#[cfg(any(target_os = "macos", target_os = "ios", target_os = "android"))]
fn opened_paths_from_urls(urls: Vec<tauri::Url>) -> Vec<String> {
  urls
    .into_iter()
    .filter_map(|url| {
      if url.scheme() != "file" {
        return None;
      }

      url.to_file_path().ok().and_then(openable_path_to_string)
    })
    .collect()
}

fn openable_path_to_string(path: PathBuf) -> Option<String> {
  if !is_openable_document_path(&path) {
    return None;
  }

  path.into_os_string().into_string().ok()
}

fn is_openable_document_path(path: &Path) -> bool {
  matches!(
    path
      .extension()
      .and_then(|extension| extension.to_str())
      .map(|extension| extension.to_ascii_lowercase())
      .as_deref(),
    Some("md" | "markdown" | "html" | "htm" | "docx")
  )
}

fn is_writable_document_path(path: &Path) -> bool {
  matches!(
    path
      .extension()
      .and_then(|extension| extension.to_str())
      .map(|extension| extension.to_ascii_lowercase())
      .as_deref(),
    Some("md" | "markdown" | "html" | "htm")
  )
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::time::Duration;

  fn temp_path(name: &str) -> PathBuf {
    std::env::temp_dir().join(format!("folia-{}-{}", std::process::id(), name))
  }

  /// 不依赖 tauri AppHandle 的轻量路径校验入口：把 `validate_watch_path`
  /// 抽出来作为 `&str -> Result<PathBuf, String>` 单测。
  #[test]
  fn read_opened_document_reads_supported_document_bytes() {
    let path = temp_path("opened.md");
    std::fs::write(&path, b"# opened").unwrap();

    let bytes = read_opened_document_bytes(&path).unwrap();

    assert_eq!(bytes, b"# opened");
    let _ = std::fs::remove_file(path);
  }

  #[test]
  fn read_opened_document_rejects_unsupported_extensions() {
    let path = temp_path("secret.txt");
    std::fs::write(&path, b"secret").unwrap();

    let error = read_opened_document_bytes(&path).unwrap_err();

    assert!(error.contains("unsupported document type"));
    let _ = std::fs::remove_file(path);
  }

  #[test]
  fn bounded_reader_preserves_empty_and_exact_limit_bytes() {
    assert_eq!(read_bounded_bytes(std::io::Cursor::new(b""), 4).unwrap(), b"");
    assert_eq!(read_bounded_bytes(std::io::Cursor::new(b"ab"), 4).unwrap(), b"ab");
    assert_eq!(read_bounded_bytes(std::io::Cursor::new(b"abcd"), 4).unwrap(), b"abcd");
  }

  #[test]
  fn bounded_reader_stops_at_one_sentinel_byte_and_rejects_oversize() {
    let mut reader = std::io::Cursor::new(b"abcdefgh");
    assert!(matches!(read_bounded_bytes(&mut reader, 4), Err(BoundedReadError::TooLarge(5))));
    assert_eq!(reader.position(), 5);
  }

  #[test]
  fn bounded_reader_preserves_io_errors() {
    struct Unavailable;
    impl Read for Unavailable {
      fn read(&mut self, _buf: &mut [u8]) -> std::io::Result<usize> {
        Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "unavailable"))
      }
    }
    assert!(matches!(read_bounded_bytes(Unavailable, 4), Err(BoundedReadError::Io(error)) if error.kind() == std::io::ErrorKind::PermissionDenied));
  }

  #[test]
  fn bounded_file_rechecks_size_after_an_ordinary_file_grows() {
    let path = temp_path("growing.md");
    std::fs::write(&path, b"abcd").unwrap();
    assert_eq!(std::fs::metadata(&path).unwrap().len(), 4);
    std::fs::write(&path, b"abcdefgh").unwrap();
    let result = read_bounded_file(&path, 4);
    let _ = std::fs::remove_file(&path);
    assert!(matches!(result, Err(BoundedReadError::TooLarge(8))));
  }

  #[test]
  fn presentation_resource_preserves_size_boundary() {
    use tauri::ipc::{IpcResponse, InvokeResponseBody};
    let dir = media_test_dir("presentation-size-boundary");
    let path = dir.join("media.png");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(MAX_MEDIA_BYTES).unwrap();
    drop(file);
    let result = read_presentation_resource(path.to_string_lossy().into_owned(), None).unwrap().body().unwrap();
    assert!(matches!(result, InvokeResponseBody::Raw(bytes) if bytes.len() == MAX_MEDIA_BYTES as usize));
    let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.set_len(MAX_MEDIA_BYTES + 1).unwrap();
    drop(file);
    let error = read_presentation_resource(path.to_string_lossy().into_owned(), None).err().expect("oversized resource must fail");
    let _ = std::fs::remove_dir_all(dir);
    assert!(error.contains("byte limit"));
  }

  #[test]
  fn read_opened_document_rejects_oversized_files() {
    // 超过 MAX_OPENED_DOCUMENT_BYTES 的文件在读取前就应被拦截（ISS-159）。
    let path = temp_path("oversized.md");
    std::fs::write(&path, vec![0u8; MAX_OPENED_DOCUMENT_BYTES as usize + 1]).unwrap();

    let error = read_opened_document_bytes(&path).unwrap_err();

    assert!(
      error.contains("file too large"),
      "expected size-limit error, got: {error}"
    );
    let _ = std::fs::remove_file(path);
  }

  #[test]
  fn read_opened_document_accepts_file_at_size_limit() {
    // 恰好等于上限的文件应可正常读取（边界：> 才拒绝）。
    let path = temp_path("at-limit.md");
    std::fs::write(&path, vec![0u8; MAX_OPENED_DOCUMENT_BYTES as usize]).unwrap();

    let bytes = read_opened_document_bytes(&path).unwrap();

    assert_eq!(bytes.len(), MAX_OPENED_DOCUMENT_BYTES as usize);
    let _ = std::fs::remove_file(path);
  }

  // ──────── ISS-218 云占位文件读空守卫 ────────

  #[test]
  fn read_back_empty_while_metadata_nonempty_is_rejected() {
    // 前端不匹配该文案做特殊处理（走通用 IO 失败路径：自动重读 console.warn 保留
    // 内容 / 手动打开 notifyIoError 提示），文案可自由调整，只锚定关键信息在场。
    let error = ensure_read_back_complete(0, 782).unwrap_err();
    assert!(
      error.contains("read back empty") && error.contains("782"),
      "expected placeholder-read error, got: {error}"
    );
  }

  #[test]
  fn read_back_complete_accepts_genuinely_empty_and_nonempty_files() {
    // 真实空文件（stat 长度 0）不受影响；读到内容的一律放行——stat 与 read 之间
    // 被外部改写导致长度不一致属常规竞态，由后续 watch 事件补重读，不在此拦截。
    assert_eq!(ensure_read_back_complete(0, 0), Ok(()));
    assert_eq!(ensure_read_back_complete(100, 100), Ok(()));
    assert_eq!(ensure_read_back_complete(50, 100), Ok(()));
  }

  #[test]
  fn read_opened_document_still_reads_genuinely_empty_markdown() {
    let path = temp_path("empty.md");
    std::fs::write(&path, b"").unwrap();

    let bytes = read_opened_document_bytes(&path).unwrap();

    assert!(bytes.is_empty());
    let _ = std::fs::remove_file(path);
  }

  // ──────── ISS-218 watcher Modify 事件分流 ────────

  fn fingerprint(secs: u64, len: u64) -> ContentFingerprint {
    ContentFingerprint {
      modified: Some(std::time::UNIX_EPOCH + Duration::from_secs(secs)),
      len,
    }
  }

  fn snapshot(fp: ContentFingerprint, dataless: bool) -> Option<FileSnapshot> {
    Some(FileSnapshot {
      fingerprint: fp,
      is_dir: false,
      dataless,
    })
  }

  #[test]
  fn classify_modify_first_sighting_is_content_and_records_fingerprint() {
    let path = PathBuf::from("/docs/a.md");
    let mut fingerprints = HashMap::new();

    let verdict = classify_modify(&path, snapshot(fingerprint(100, 10), false), &mut fingerprints);

    assert_eq!(verdict, ModifyVerdict::Content);
    assert_eq!(fingerprints.get(&path), Some(&fingerprint(100, 10)));
  }

  #[test]
  fn classify_modify_same_fingerprint_is_metadata_only() {
    let path = PathBuf::from("/docs/a.md");
    let mut fingerprints = HashMap::from([(path.clone(), fingerprint(100, 10))]);

    let verdict = classify_modify(&path, snapshot(fingerprint(100, 10), false), &mut fingerprints);

    assert_eq!(verdict, ModifyVerdict::MetadataOnly);
  }

  #[test]
  fn classify_modify_mtime_or_len_change_is_content() {
    let path = PathBuf::from("/docs/a.md");

    let mut by_mtime = HashMap::from([(path.clone(), fingerprint(100, 10))]);
    assert_eq!(
      classify_modify(&path, snapshot(fingerprint(101, 10), false), &mut by_mtime),
      ModifyVerdict::Content
    );
    assert_eq!(by_mtime.get(&path), Some(&fingerprint(101, 10)), "指纹应更新到最新");

    let mut by_len = HashMap::from([(path.clone(), fingerprint(100, 10))]);
    assert_eq!(
      classify_modify(&path, snapshot(fingerprint(100, 11), false), &mut by_len),
      ModifyVerdict::Content
    );
  }

  #[test]
  fn classify_modify_evict_then_materialize_round_trip_emits_no_content_change() {
    // 核心场景：iCloud 卸载（dataless）→ 用户稍后访问 / 系统按需下载回来。
    // 卸载不动指纹；下载回来 mtime / len 与卸载前一致 → MetadataOnly。
    // 前端因此既不会在卸载瞬间重读（把文件又拉回本地），也不会在下载完成后重读。
    let path = PathBuf::from("/docs/a.md");
    let before = fingerprint(100, 782);
    let mut fingerprints = HashMap::from([(path.clone(), before)]);

    let evicted = classify_modify(&path, snapshot(before, true), &mut fingerprints);
    assert_eq!(evicted, ModifyVerdict::Evicted);
    assert_eq!(fingerprints.get(&path), Some(&before), "卸载不得改动指纹");

    let materialized = classify_modify(&path, snapshot(before, false), &mut fingerprints);
    assert_eq!(materialized, ModifyVerdict::MetadataOnly);
  }

  #[test]
  fn classify_modify_dataless_without_history_is_still_evicted() {
    // 监听目录时子文件可能没有历史指纹；只要 stat 显示 dataless 就按卸载处理，
    // 不能因「无历史」退化成 Content 把占位文件拉回本地。
    let path = PathBuf::from("/docs/never-seen.md");
    let mut fingerprints = HashMap::new();

    let verdict = classify_modify(&path, snapshot(fingerprint(100, 10), true), &mut fingerprints);

    assert_eq!(verdict, ModifyVerdict::Evicted);
    assert!(fingerprints.is_empty());
  }

  #[test]
  fn classify_modify_stat_failure_is_content_and_forgets_fingerprint() {
    // atomic-replace 删旧建新的瞬间 stat 可能失败：fail-open 转发，并清掉过期指纹。
    let path = PathBuf::from("/docs/a.md");
    let mut fingerprints = HashMap::from([(path.clone(), fingerprint(100, 10))]);

    let verdict = classify_modify(&path, None, &mut fingerprints);

    assert_eq!(verdict, ModifyVerdict::Content);
    assert!(!fingerprints.contains_key(&path));
  }

  #[test]
  fn classify_modify_directory_is_content_without_fingerprint() {
    let path = PathBuf::from("/docs");
    let mut fingerprints = HashMap::new();

    let verdict = classify_modify(
      &path,
      Some(FileSnapshot {
        fingerprint: fingerprint(100, 0),
        is_dir: true,
        dataless: false,
      }),
      &mut fingerprints,
    );

    assert_eq!(verdict, ModifyVerdict::Content);
    assert!(fingerprints.is_empty());
  }

  #[test]
  fn snapshot_file_tracks_real_content_writes() {
    // 端到端：真实临时文件写入后指纹必变（长度不同即可，不依赖 mtime 精度）；
    // 普通本地文件不得被判为 dataless。
    let path = temp_path("fingerprint.md");
    std::fs::write(&path, b"v1").unwrap();
    let first = snapshot_file(&path).unwrap();
    assert!(!first.dataless);
    assert!(!first.is_dir);

    std::fs::write(&path, b"v2 longer").unwrap();
    let second = snapshot_file(&path).unwrap();

    assert_ne!(first.fingerprint, second.fingerprint);
    assert!(snapshot_file(&temp_path("missing.md")).is_none());
    let _ = std::fs::remove_file(path);
  }

  #[test]
  fn write_opened_document_writes_supported_text_documents() {
    let path = temp_path("saved.html");
    std::fs::write(&path, b"before").unwrap();

    write_opened_document(path.to_string_lossy().to_string(), "<h1>after</h1>".into()).unwrap();

    assert_eq!(std::fs::read_to_string(&path).unwrap(), "<h1>after</h1>");
    let _ = std::fs::remove_file(path);
  }

  #[cfg(unix)]
  #[test]
  fn atomic_write_preserves_permissions_and_leaves_no_temporary() {
    use std::os::unix::fs::PermissionsExt;
    let dir = temp_path("atomic-write-permissions");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("note.md");
    std::fs::write(&path, b"before").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();

    write_opened_document(path.to_string_lossy().into_owned(), "after".into()).unwrap();

    assert_eq!(std::fs::read(&path).unwrap(), b"after");
    assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o640);
    let leftovers: Vec<_> = std::fs::read_dir(&dir).unwrap()
      .filter_map(|entry| entry.ok())
      .filter(|entry| entry.file_name().to_string_lossy().contains("folia-tmp"))
      .collect();
    assert!(leftovers.is_empty(), "temporary file must be renamed away, not left behind");
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn atomic_write_through_symlink_replaces_target_not_link() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("atomic-write-symlink");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("real.md");
    std::fs::write(&target, b"before").unwrap();
    let link = dir.join("alias.md");
    symlink(&target, &link).unwrap();

    write_opened_document(link.to_string_lossy().into_owned(), "after".into()).unwrap();

    assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink(), "link itself must stay a symlink");
    assert_eq!(std::fs::read(&target).unwrap(), b"after");
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn atomic_write_failure_keeps_original_and_cleans_temporary() {
    // 目标是已存在目录时 rename 必然失败：原文（目录）不动、临时文件被清理。
    let dir = temp_path("atomic-write-failure");
    std::fs::create_dir_all(&dir).unwrap();
    let target_dir = dir.join("occupied.md");
    std::fs::create_dir_all(&target_dir).unwrap();
    std::fs::write(target_dir.join("keep.txt"), b"keep").unwrap();

    assert!(atomic_write_bytes(&target_dir, b"new content").is_err());

    assert_eq!(std::fs::read(target_dir.join("keep.txt")).unwrap(), b"keep");
    let leftovers: Vec<_> = std::fs::read_dir(&dir).unwrap()
      .filter_map(|entry| entry.ok())
      .filter(|entry| entry.file_name().to_string_lossy().contains("folia-tmp"))
      .collect();
    assert!(leftovers.is_empty(), "failed write must clean its temporary file");
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn atomic_write_creates_new_file() {
    let dir = temp_path("atomic-write-new");
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("fresh.docx");
    write_export_bytes(&path, b"docx-bytes").unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"docx-bytes");
    std::fs::remove_dir_all(&dir).unwrap();
  }

  // Unix basename limits are measured in bytes. Use ordinary legal names
  // of 254/255 bytes (including extension); the direct initial write proves
  // the test filesystem accepts each basename.
  #[cfg(unix)]
  #[test]
  fn atomic_write_long_ascii_and_chinese_document_names() {
    let dir = temp_path("atomic-write-long-document");
    std::fs::create_dir_all(&dir).unwrap();
    let keep = dir.join("neighbor.md");
    std::fs::write(&keep, b"neighbor").unwrap();

    let names = [
      format!("{}.md", "a".repeat(251)),
      format!("{}.md", "b".repeat(252)),
      format!("{}ab.md", "证".repeat(83)),
      format!("{}.md", "据".repeat(84)),
    ];
    for name in &names {
      assert!(matches!(name.len(), 254 | 255));
      let path = dir.join(name);
      std::fs::write(&path, b"before").unwrap();
      write_opened_document(path.to_string_lossy().into_owned(), "after".into()).unwrap();
      assert_eq!(std::fs::read(&path).unwrap(), b"after");
      write_opened_document(path.to_string_lossy().into_owned(), "again".into()).unwrap();
      assert_eq!(std::fs::read(&path).unwrap(), b"again");
    }
    assert_eq!(std::fs::read(&keep).unwrap(), b"neighbor");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), names.len() + 1);
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[cfg(unix)]
  #[test]
  fn atomic_write_long_docx_export_names() {
    let dir = temp_path("atomic-write-long-export");
    std::fs::create_dir_all(&dir).unwrap();
    let names = [
      format!("{}.docx", "c".repeat(249)),
      format!("{}.docx", "d".repeat(250)),
      format!("{}.docx", "证".repeat(83)),
      format!("{}x.docx", "据".repeat(83)),
    ];
    for name in &names {
      assert!(matches!(name.len(), 254 | 255));
      let path = dir.join(name);
      // Establish that the basename itself is legal on this filesystem.
      std::fs::write(&path, b"probe").unwrap();
      std::fs::remove_file(&path).unwrap();
      write_export_bytes(&path, b"new export").unwrap();
      assert_eq!(std::fs::read(&path).unwrap(), b"new export");
      write_export_bytes(&path, b"updated export").unwrap();
      assert_eq!(std::fs::read(&path).unwrap(), b"updated export");
    }
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), names.len());
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn write_opened_document_rejects_docx() {
    let path = temp_path("saved.docx");
    std::fs::write(&path, b"before").unwrap();

    let error = write_opened_document(path.to_string_lossy().to_string(), "after".into()).unwrap_err();

    assert!(error.contains("unsupported document type"));
    let _ = std::fs::remove_file(path);
  }

  // ──────── ISS-172 read/write 路径黑名单 ────────

  /// 命中黑名单前缀时 read 应直接拒绝（不读 metadata，避免暴露存在性）。
  /// 即使文件实际存在（如测试用临时文件），扩展名合法也仍然拒绝。
  #[test]
  fn read_opened_document_rejects_denied_root_paths() {
    // 路径必须带合法扩展名（.md / .html），否则会被前置 extension check 先拦下，
    // 无法验证黑名单逻辑。所有路径均使用"跨平台可读"的 raw 字符串，模拟目标平台
    // 的绝对路径形态，绕过 Path::is_absolute 的平台绑定。
    let denied_cases = [
      // Unix 系黑名单
      "/etc/folia-test.md",
      "/etc/folia-test.html",
      "/dev/notes.md",
      "/System/Volumes/Preboot/notes.html",
      // Windows 黑名单（跨平台单测：用 raw 字符串模拟盘符路径）
      "C:\\Windows\\System32\\drivers\\etc\\hosts.md",
      "c:\\windows\\system32\\foo.html",
      "C:\\$Recycle.Bin\\notes.md",
      // 子目录命中
      "/etc/foo/bar/baz.md",
    ];

    for raw in denied_cases {
      let path = PathBuf::from(raw);
      let error = read_opened_document_bytes(&path)
        .err()
        .unwrap_or_else(|| panic!("expected denial for {raw}"));
      assert!(
        error.contains("denied roots list"),
        "expected denied-roots error for {raw}, got: {error}"
      );
    }
  }

  /// 命中黑名单前缀时 write 应直接拒绝，覆盖前不应动磁盘。
  #[test]
  fn write_opened_document_rejects_denied_root_paths() {
    let denied_cases = [
      "/etc/folia-write.md",
      "/dev/notes.html",
      "C:\\Windows\\evil.md",
      "c:\\$recycle.bin\\evil.html",
    ];

    for raw in denied_cases {
      let error = write_opened_document(raw.into(), "x".into())
        .err()
        .unwrap_or_else(|| panic!("expected denial for {raw}"));
      assert!(
        error.contains("denied roots list"),
        "expected denied-roots error for {raw}, got: {error}"
      );
    }
  }

  /// 路径未被黑名单命中时 read/write 不受新检查影响（普通文档路径仍可读写）。
  /// 用 `temp_path` 提供的临时目录确保不误命中黑名单前缀。
  #[test]
  fn read_write_opened_document_unaffected_for_normal_paths() {
    let path = temp_path("normal.md");
    std::fs::write(&path, b"# normal").unwrap();

    let bytes = read_opened_document_bytes(&path).unwrap();
    assert_eq!(bytes, b"# normal");

    write_opened_document(path.to_string_lossy().to_string(), "# updated".into()).unwrap();
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "# updated");

    let _ = std::fs::remove_file(path);
  }

  #[cfg(unix)]
  #[test]
  fn path_guard_rejects_document_and_export_symlinks_to_unsupported_files() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("document-io-alias");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("fixture.txt");
    std::fs::write(&target, b"unchanged").unwrap();
    let document = dir.join("alias.md");
    let export = dir.join("alias.docx");
    symlink(&target, &document).unwrap();
    symlink(&target, &export).unwrap();

    let read_denied = read_opened_document_bytes(&document).is_err();
    let write_denied = write_opened_document(document.to_string_lossy().into_owned(), "new".into()).is_err();
    let export_denied = write_export_bytes(&export, b"new").is_err();
    let unchanged = std::fs::read(&target).unwrap() == b"unchanged";
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(read_denied && write_denied && export_denied && unchanged,
      "real target must satisfy the same type whitelist");
  }

  #[cfg(unix)]
  #[test]
  fn path_guard_rejects_alias_of_denied_parent_before_io() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("denied-parent-alias");
    std::fs::create_dir_all(&dir).unwrap();
    let alias = dir.join("alias");
    symlink("/etc", &alias).unwrap();
    // Only exercise validation; never attempt to read/write a system file.
    let document = alias.join("folio-validation-only.md");
    let write_denied = validate_writable_document(&document).is_err();
    let watch_denied = validate_watch_registration(&alias.to_string_lossy()).is_err();
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(write_denied && watch_denied, "canonical parent and watched directory must be checked");
  }

  #[cfg(unix)]
  #[test]
  fn path_guard_preserves_supported_links_and_rejects_dangling_links() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("document-valid-alias");
    std::fs::create_dir_all(&dir).unwrap();
    let target = dir.join("real.md");
    std::fs::write(&target, b"before").unwrap();
    let link = dir.join("alias.md");
    symlink(&target, &link).unwrap();
    assert_eq!(read_opened_document_bytes(&link).unwrap(), b"before");
    write_opened_document(link.to_string_lossy().into_owned(), "after".into()).unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"after");
    assert!(std::fs::symlink_metadata(&link).unwrap().is_symlink());

    let missing = dir.join("missing.md");
    let dangling = dir.join("dangling.md");
    symlink(&missing, &dangling).unwrap();
    assert!(write_opened_document(dangling.to_string_lossy().into_owned(), "unsafe".into()).is_err());
    assert!(!missing.exists());

    let aliased_parent = dir.join("parent");
    symlink(&dir, &aliased_parent).unwrap();
    let new_path = aliased_parent.join("new.md");
    write_opened_document(new_path.to_string_lossy().into_owned(), "new".into()).unwrap();
    assert_eq!(std::fs::read(dir.join("new.md")).unwrap(), b"new");

    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn path_guard_rejects_windows_separator_and_verbatim_path_forms() {
    for raw in [r"C:/Windows/System32/demo.md", r"\\?\C:\Windows\demo.md"] {
      assert!(is_denied_root(Path::new(raw)), "{raw}");
      assert!(is_media_denied_path(Path::new(raw)), "{raw}");
    }
  }

  #[cfg(unix)]
  #[test]
  fn path_guard_rejects_media_alias_of_unsupported_file() {
    use std::os::unix::fs::symlink;
    let dir = media_test_dir("unsupported-alias");
    let target = dir.join("fixture.txt");
    std::fs::write(&target, b"fixture").unwrap();
    let image = dir.join("alias.png");
    let presentation = dir.join("alias.json");
    symlink(&target, &image).unwrap();
    symlink(&target, &presentation).unwrap();
    let image_denied = read_media_as_data_url(image.to_string_lossy().into_owned()).is_err();
    let presentation_denied = read_presentation_resource(presentation.to_string_lossy().into_owned(), None).is_err();
    std::fs::remove_dir_all(&dir).unwrap();
    assert!(image_denied && presentation_denied);
  }

  // ──────── ISS-162 文件监听安全模式单测 ────────

  /// 创建一个独立的 AppState 用以模拟多次 watch/unwatch 不留泄漏。
  fn fresh_state() -> AppState {
    AppState {
      watchers: Mutex::new(HashMap::new()),
      tab_windows: Mutex::new(HashMap::new()),
    }
  }

  /// 把 RecommendedWatcher 直接塞进 AppState（绕开 tauri::AppHandle），
  /// 用以单测资源回收行为。Notify 事件回调直接丢弃——这里只关心句柄管理。
  fn push_watcher_for_test(state: &AppState, key: PathBuf) {
    let watcher: RecommendedWatcher = notify::recommended_watcher(|_| {}).unwrap();
    let entry = WatchEntry {
      _watcher: watcher,
      owners: HashSet::from(["main".to_owned()]),
      last_event: Mutex::new(Instant::now()),
    };
    register_watch_entry(state, key, entry);
  }

  #[test]
  fn validate_rejects_relative_path() {
    let error = validate_watch_path("relative/path").unwrap_err();
    assert!(error.contains("must be absolute"), "got: {error}");
  }

  #[test]
  fn validate_rejects_dot_relative_path() {
    let error = validate_watch_path("./local").unwrap_err();
    assert!(error.contains("must be absolute"), "got: {error}");
  }

  #[test]
  fn validate_rejects_unix_root() {
    let error = validate_watch_path("/").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");
  }

  #[test]
  fn validate_rejects_dev_prefix() {
    let error = validate_watch_path("/dev/null").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");

    let error = validate_watch_path("/dev").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");
  }

  #[test]
  fn validate_rejects_system_volumes_prefix() {
    let error = validate_watch_path("/System/Volumes").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");

    // 区分大小写不敏感：lowercase / 大小写混用都要拒。
    let error = validate_watch_path("/system/Volumes/Preboot").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");
  }

  #[test]
  fn validate_rejects_etc_prefix_unix() {
    let error = validate_watch_path("/etc/passwd").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");

    // 大小写不敏感（macOS HFS+/APFS、Windows NTFS）：/ETC 等同 /etc。
    let error = validate_watch_path("/ETC/passwd").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");
  }

  #[test]
  fn validate_rejects_windows_root_case_insensitive() {
    let error = validate_watch_path("C:\\Windows\\System32").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");

    let error = validate_watch_path("c:\\windows\\System32").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");

    let error = validate_watch_path("C:\\$Recycle.Bin\\file").unwrap_err();
    assert!(error.contains("denied roots"), "got: {error}");
  }

  #[test]
  fn validate_rejects_nonexistent_path() {
    let error = validate_watch_path("/nonexistent/abc123-xyz").unwrap_err();
    assert!(error.contains("does not exist"), "got: {error}");
  }

  #[test]
  fn validate_accepts_existing_tmp_file() {
    let path = temp_path("watch-target.md");
    std::fs::write(&path, b"hi").unwrap();

    let result = validate_watch_path(&path.to_string_lossy());
    assert!(result.is_ok(), "expected ok, got: {:?}", result.err());

    let _ = std::fs::remove_file(path);
  }

  #[test]
  fn watch_state_releases_handles_after_unwatch_cycle() {
    // 关键不变量：100 次 watch + 100 次 unwatch 后 HashMap 必须回到基线，
    // 否则每次 watch 都泄漏一个 RecommendedWatcher 句柄（ISS-162）。
    let state = fresh_state();
    let baseline = state.watchers.lock().unwrap().len();
    assert_eq!(baseline, 0);

    for i in 0..100 {
      let key = temp_path(&format!("cycle-{i}"));
      push_watcher_for_test(&state, key.clone());
      assert_eq!(state.watchers.lock().unwrap().len(), baseline + 1);

      release_watch_owner(&state, &key, "main");
      assert_eq!(state.watchers.lock().unwrap().len(), baseline);
    }
  }

  #[test]
  fn watch_state_dedupes_duplicate_path() {
    // 同一路径重复注册：复用第一个 watcher，不应增加引用或泄漏句柄。
    let state = fresh_state();
    let key = temp_path("dedup.md");
    std::fs::write(&key, b"x").unwrap();

    push_watcher_for_test(&state, key.clone());
    push_watcher_for_test(&state, key.clone());

    assert_eq!(state.watchers.lock().unwrap().len(), 1);
    let _ = std::fs::remove_file(key);
  }

  #[test]
  fn unwatch_path_is_idempotent() {
    // unwatch_path 接受任意已 normalize 的字符串；
    // 对未注册 / 黑名单 / 相对路径都返回 Ok(())，便于前端在关闭 tab 时无脑调用。
    let state = fresh_state();
    let key = temp_path("idempotent.md");
    std::fs::write(&key, b"x").unwrap();
    push_watcher_for_test(&state, key.clone());

    release_watch_owner(&state, &key, "main");
    // 二次 unwatch 仍返回空。
    release_watch_owner(&state, &key, "main");
    assert_eq!(state.watchers.lock().unwrap().len(), 0);
    let _ = std::fs::remove_file(key);
  }

  #[test]
  fn watch_owners_keep_shared_path_until_last_window_leaves() {
    let state = fresh_state();
    let key = temp_path("shared.md");
    push_watcher_for_test(&state, key.clone());
    assert!(add_watch_owner(&state, &key, "tab-window-a"));
    assert!(add_watch_owner(&state, &key, "tab-window-a"));
    assert_eq!(state.watchers.lock().unwrap()[&key].owners.len(), 2);

    release_watch_owner(&state, &key, "main");
    release_watch_owner(&state, &key, "main");
    assert_eq!(state.watchers.lock().unwrap()[&key].owners, HashSet::from(["tab-window-a".to_owned()]));
    release_watch_owner(&state, &key, "tab-window-a");
    assert!(state.watchers.lock().unwrap().is_empty());
  }

  #[test]
  fn duplicate_entries_merge_window_owners_until_each_window_leaves() {
    let state = fresh_state();
    let key = temp_path("duplicate-window-entry.md");
    push_watcher_for_test(&state, key.clone());
    let second = WatchEntry {
      _watcher: notify::recommended_watcher(|_| {}).unwrap(),
      owners: HashSet::from(["tab-window-a".to_owned()]),
      last_event: Mutex::new(Instant::now()),
    };
    register_watch_entry(&state, key.clone(), second);
    assert_eq!(state.watchers.lock().unwrap()[&key].owners,
      HashSet::from(["main".to_owned(), "tab-window-a".to_owned()]));

    release_window_watches(&state, "tab-window-a");
    assert_eq!(state.watchers.lock().unwrap()[&key].owners, HashSet::from(["main".to_owned()]));
    release_watch_owner(&state, &key, "main");
    assert!(state.watchers.lock().unwrap().is_empty());
  }

  #[test]
  fn unwatch_releases_owner_after_file_has_been_removed() {
    let state = fresh_state();
    let path = temp_path("deleted-watch.md");
    std::fs::write(&path, b"x").unwrap();
    let raw = path.to_string_lossy();
    let key = validate_watch_path(&raw).unwrap();
    push_watcher_for_test(&state, key.clone());
    std::fs::remove_file(&path).unwrap();
    assert!(validate_watch_path(&raw).is_err());

    let removed_key = watch_path_key(&raw).unwrap();
    assert_eq!(removed_key, key);
    release_watch_owner(&state, &removed_key, "main");
    assert!(state.watchers.lock().unwrap().is_empty());
  }

  #[test]
  fn destroying_window_releases_its_exclusive_watches_and_keeps_shared_watches() {
    let state = fresh_state();
    let shared = temp_path("shared-window.md");
    let exclusive = temp_path("exclusive-window.md");
    push_watcher_for_test(&state, shared.clone());
    push_watcher_for_test(&state, exclusive.clone());
    assert!(add_watch_owner(&state, &shared, "tab-window-b"));

    release_window_watches(&state, "main");
    {
      let watchers = state.watchers.lock().unwrap();
      assert!(!watchers.contains_key(&exclusive));
      assert_eq!(watchers[&shared].owners, HashSet::from(["tab-window-b".to_owned()]));
    }
    release_window_watches(&state, "main");
    assert_eq!(state.watchers.lock().unwrap().len(), 1);
    release_window_watches(&state, "tab-window-b");
    assert!(state.watchers.lock().unwrap().is_empty());
  }

  #[test]
  fn last_event_timestamp_is_mutable() {
    // 保证 WatchEntry::last_event 可被 notify 回调写入，用于去重轮询。
    let state = fresh_state();
    let key = temp_path("stamp.md");
    push_watcher_for_test(&state, key.clone());

    let binding = state.watchers.lock().unwrap();
    let entry = binding.get(&key).expect("watcher should be present");
    let before = *entry.last_event.lock().unwrap();
    std::thread::sleep(Duration::from_millis(5));
    *entry.last_event.lock().unwrap() = Instant::now();
    let after = *entry.last_event.lock().unwrap();
    drop(binding);
    assert!(after > before, "expected timestamp to advance");
  }

  // ──────── ISS-164 tear-off tab 多窗口单测（DEC-102） ────────

  fn fresh_tab_state() -> AppState {
    AppState {
      watchers: Mutex::new(HashMap::new()),
      tab_windows: Mutex::new(HashMap::new()),
    }
  }

  #[test]
  fn label_validation_accepts_safe_ascii() {
    assert!(is_valid_tab_window_label("main"));
    assert!(is_valid_tab_window_label("tab-window-1"));
    assert!(is_valid_tab_window_label("TabWindow_42"));
    assert!(is_valid_tab_window_label("a"));
  }

  #[test]
  fn label_validation_rejects_empty_and_invalid() {
    assert!(!is_valid_tab_window_label(""));
    assert!(!is_valid_tab_window_label("has space"));
    assert!(!is_valid_tab_window_label("has/slash"));
    assert!(!is_valid_tab_window_label("中文"));
    assert!(!is_valid_tab_window_label("with.dot"));
    // 64 字符上限：boundary 测试。
    let long_64 = "a".repeat(64);
    let long_65 = "a".repeat(65);
    assert!(is_valid_tab_window_label(&long_64));
    assert!(!is_valid_tab_window_label(&long_65));
  }

  #[test]
  fn tab_window_state_inserts_and_takes() {
    // create_tab_window 插入 + take_tab_ids_for_window 弹出。
    let state = fresh_tab_state();
    state.tab_windows.lock().unwrap().insert(
      "tab-window-1".to_string(),
      TabWindowEntry {
        tab_ids: vec!["tab-a".to_string(), "tab-b".to_string()],
      },
    );

    // 模拟 handle_window_close 调用 take。
    let taken = state
      .tab_windows
      .lock()
      .unwrap()
      .remove("tab-window-1")
      .map(|e| e.tab_ids)
      .unwrap_or_default();
    assert_eq!(taken, vec!["tab-a".to_string(), "tab-b".to_string()]);

    // 二次 take 应返回空。
    let taken_again = state
      .tab_windows
      .lock()
      .unwrap()
      .remove("tab-window-1")
      .map(|e| e.tab_ids)
      .unwrap_or_default();
    assert!(taken_again.is_empty());
  }

  #[test]
  fn tab_window_state_dedupes_label_insert() {
    // 同一 label 重复 insert：后插入覆盖前一条，不留垃圾 entry。
    let state = fresh_tab_state();
    state.tab_windows.lock().unwrap().insert(
      "tab-window-1".to_string(),
      TabWindowEntry {
        tab_ids: vec!["old".to_string()],
      },
    );
    state.tab_windows.lock().unwrap().insert(
      "tab-window-1".to_string(),
      TabWindowEntry {
        tab_ids: vec!["new".to_string()],
      },
    );

    let entry = state
      .tab_windows
      .lock()
      .unwrap()
      .get("tab-window-1")
      .expect("entry should remain")
      .tab_ids
      .clone();
    assert_eq!(entry, vec!["new".to_string()]);
  }

  #[test]
  fn tab_window_state_supports_multiple_labels() {
    // 多个独立窗口并存：互不干扰。
    let state = fresh_tab_state();
    state.tab_windows.lock().unwrap().insert(
      "tab-window-1".to_string(),
      TabWindowEntry { tab_ids: vec!["a".into()] },
    );
    state.tab_windows.lock().unwrap().insert(
      "tab-window-2".to_string(),
      TabWindowEntry { tab_ids: vec!["b".into(), "c".into()] },
    );

    let guard = state.tab_windows.lock().unwrap();
    assert_eq!(guard.len(), 2);
    assert_eq!(guard.get("tab-window-1").unwrap().tab_ids, vec!["a".to_string()]);
    assert_eq!(
      guard.get("tab-window-2").unwrap().tab_ids,
      vec!["b".to_string(), "c".to_string()]
    );
  }

  #[test]
  fn urlencode_encodes_special_chars() {
    // tear-off 窗口 URL 用 urlencode 编码 label，避免空格 / 中文等破坏 URL。
    assert_eq!(urlencode("safe-label_1.0"), "safe-label_1.0");
    assert_eq!(urlencode("has space"), "has%20space");
    assert_eq!(urlencode("中文"), "%E4%B8%AD%E6%96%87");
    assert_eq!(urlencode("a&b=c"), "a%26b%3Dc");
  }

  #[test]
  fn tab_window_url_includes_initial_tab_ids() {
    let url = tab_window_url(
      "tab-window-1",
      &["tab-a".to_string(), "tab-b".to_string()],
    );

    assert_eq!(
      url,
      "index.html?mode=tab-window&label=tab-window-1&tabIds=tab-a,tab-b"
    );
  }

  /// write_managed_asset：正常落盘到 <doc>.assets/ 并自动创建目录。
  #[test]
  fn write_managed_asset_writes_bytes_into_assets_subdir() {
    let dir = temp_path("asset-normal");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("案件.md");
    std::fs::write(&doc, b"# doc").unwrap();

    let asset_rel = "案件.assets/pasted-1.png";
    let name = write_managed_asset(
      doc.to_string_lossy().to_string(),
      asset_rel.into(),
      b"\x89PNG\r\n".to_vec(),
    )
    .unwrap();
    assert_eq!(name, "pasted-1.png");

    let written = std::fs::read(dir.join(asset_rel)).unwrap();
    assert_eq!(written, b"\x89PNG\r\n");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// write_managed_asset：拒绝资源相对路径里的 `..` 段（路径遍历防护）。
  #[test]
  fn write_managed_asset_rejects_parent_traversal() {
    let dir = temp_path("asset-traversal");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("doc.md");
    std::fs::write(&doc, b"").unwrap();

    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "../evil.md".into(),
      b"x".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("parent references"), "got: {err}");

    // 目标文件不应被创建
    assert!(!dir.join("../evil.md").exists());
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// write_managed_asset：拒绝命中 denied-root 黑名单的文档路径。
  #[test]
  fn write_managed_asset_rejects_denied_root_document() {
    let err = write_managed_asset(
      "/etc/passwd".into(),
      "x.assets/y.png".into(),
      b"x".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("denied roots"), "got: {err}");
  }

  /// write_managed_asset：拒绝非绝对路径。
  #[test]
  fn write_managed_asset_rejects_relative_document_path() {
    let err = write_managed_asset(
      "relative.md".into(),
      "x.assets/y.png".into(),
      b"x".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("must be absolute"), "got: {err}");
  }

  /// 同名资源必须保留旧内容，并返回实际分配的文件名。
  #[test]
  fn write_managed_asset_preserves_existing_file_and_returns_allocated_name() {
    let dir = temp_path("asset-collision");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("doc.md");
    let doc_path = doc.to_string_lossy().to_string();
    let first = write_managed_asset(doc_path.clone(), "doc.assets/img.png".into(), b"v1".to_vec()).unwrap();
    let second = write_managed_asset(doc_path.clone(), "doc.assets/img.png".into(), b"v2".to_vec()).unwrap();
    let third = write_managed_asset(doc_path, "doc.assets/img.png".into(), b"v3".to_vec()).unwrap();
    assert_eq!((first.as_str(), second.as_str(), third.as_str()), ("img.png", "img-2.png", "img-3.png"));
    assert_eq!(std::fs::read(dir.join("doc.assets/img.png")).unwrap(), b"v1");
    assert_eq!(std::fs::read(dir.join("doc.assets/img-2.png")).unwrap(), b"v2");
    assert_eq!(std::fs::read(dir.join("doc.assets/img-3.png")).unwrap(), b"v3");
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn write_managed_asset_allocates_unique_names_concurrently() {
    let dir = temp_path("asset-concurrent");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("doc.md").to_string_lossy().to_string();
    let barrier = Arc::new(std::sync::Barrier::new(12));
    let threads: Vec<_> = (0..12u8).map(|value| {
      let doc = doc.clone();
      let barrier = barrier.clone();
      std::thread::spawn(move || {
        barrier.wait();
        (write_managed_asset(doc, "doc.assets/img.PNG".into(), vec![value]).unwrap(), value)
      })
    }).collect();
    let results: Vec<_> = threads.into_iter().map(|thread| thread.join().unwrap()).collect();
    let names: std::collections::HashSet<_> = results.iter().map(|(name, _)| name).collect();
    assert_eq!(names.len(), 12);
    for (name, value) in results {
      assert_eq!(std::fs::read(dir.join("doc.assets").join(name)).unwrap(), vec![value]);
    }
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn write_managed_asset_respects_volume_case_sensitivity() {
    let dir = temp_path("asset-case");
    let existing = dir.join("Report.assets");
    std::fs::create_dir_all(&existing).unwrap();
    std::fs::write(existing.join("image.png"), b"old").unwrap();
    let shared = dir.join("report.assets").is_dir();
    let name = write_managed_asset(
      dir.join("report.md").to_string_lossy().to_string(),
      "report.assets/image.png".into(), b"new".to_vec(),
    ).unwrap();
    assert_eq!(name, if shared { "image-2.png" } else { "image.png" });
    assert_eq!(std::fs::read(existing.join("image.png")).unwrap(), b"old");
    assert_eq!(std::fs::read(dir.join("report.assets").join(name)).unwrap(), b"new");
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[cfg(unix)]
  #[test]
  fn write_managed_asset_accepts_link_to_child_directory_only() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("asset-local-link");
    let images = dir.join("images");
    std::fs::create_dir_all(&images).unwrap();
    symlink("images", dir.join("doc.assets")).unwrap();
    let name = write_managed_asset(
      dir.join("doc.md").to_string_lossy().to_string(),
      "doc.assets/image.png".into(), b"new".to_vec(),
    ).unwrap();
    assert_eq!(std::fs::read(images.join(name)).unwrap(), b"new");
    symlink(".", dir.join("same.assets")).unwrap();
    assert!(write_managed_asset(
      dir.join("same.md").to_string_lossy().to_string(),
      "same.assets/root.png".into(), vec![1],
    ).is_err());
    assert!(!dir.join("root.png").exists());
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[cfg(unix)]
  #[test]
  fn write_managed_asset_rejects_link_outside_document_directory() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("asset-symlink");
    let _ = std::fs::remove_dir_all(&dir);
    let outside = dir.join("outside");
    let docs = dir.join("docs");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(&docs).unwrap();
    symlink(&outside, docs.join("doc.assets")).unwrap();
    let result = write_managed_asset(docs.join("doc.md").to_string_lossy().to_string(), "doc.assets/img.png".into(), b"payload".to_vec());
    assert!(result.is_err());
    assert!(!outside.join("img.png").exists());
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[cfg(unix)]
  #[test]
  fn write_managed_asset_does_not_follow_existing_file_symlink() {
    use std::os::unix::fs::symlink;
    let dir = temp_path("asset-file-symlink");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("doc.assets")).unwrap();
    let outside = dir.join("outside.png");
    std::fs::write(&outside, b"original").unwrap();
    symlink(&outside, dir.join("doc.assets/img.png")).unwrap();
    let name = write_managed_asset(dir.join("doc.md").to_string_lossy().to_string(), "doc.assets/img.png".into(), b"new".to_vec()).unwrap();
    assert_eq!(name, "img-2.png");
    assert_eq!(std::fs::read(&outside).unwrap(), b"original");
    assert_eq!(std::fs::read(dir.join("doc.assets/img-2.png")).unwrap(), b"new");
    let _ = std::fs::remove_dir_all(&dir);
  }

  // ──────── ISS-197 write_managed_asset / 绝对路径 / 黑名单补强 ────────

  #[test]
  fn derive_doc_base_name_matches_frontend_rule() {
    assert_eq!(derive_doc_base_name("案件.md"), "案件");
    assert_eq!(derive_doc_base_name("a.b.md"), "a.b");
    assert_eq!(derive_doc_base_name("README"), "README");
    assert_eq!(derive_doc_base_name(".gitignore"), ".gitignore");
  }

  #[test]
  fn managed_asset_extension_checks() {
    assert!(is_managed_asset_extension("pasted-1.png"));
    assert!(is_managed_asset_extension("图像.JPEG"));
    for allowed in ["gif", "webp", "svg", "avif", "ico", "heic"] {
      assert!(
        is_managed_asset_extension(&format!("a.{allowed}")),
        "{allowed} should be allowed"
      );
    }
    // 不在白名单：可执行 / 脚本 / 文档后缀一律拒。
    for denied in ["sh", "js", "exe", "md", "html", "" ] {
      let name = if denied.is_empty() { "noext" } else { &format!("a.{denied}") };
      assert!(!is_managed_asset_extension(name), "{name} should be denied");
    }
    // 隐藏文件形态 `.png`：点在首位不构成扩展名，拒绝。
    assert!(!is_managed_asset_extension(".png"));
    // 无扩展名直接拒。
    assert!(!is_managed_asset_extension("image"));
  }

  /// write_managed_asset：rel 第一段必须等于 `<doc_stem>.assets`，防覆盖文档
  /// 本体或写入任意命名文件（ISS-197）。
  #[test]
  fn write_managed_asset_rejects_non_assets_relative_paths() {
    let dir = temp_path("asset-segment");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("案件.md");
    std::fs::write(&doc, b"# doc").unwrap();

    // 直接覆盖文档本身：以前只靠「落在父目录下」拦不住。
    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "案件.md".into(),
      b"evil".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains(".assets/"), "got: {err}");
    assert_eq!(std::fs::read(&doc).unwrap(), b"# doc", "document must be untouched");

    // 目录名与文档基础名不符（借用别人文档的 assets 目录）也拒。
    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "别的文档.assets/x.png".into(),
      b"x".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("expected first segment"), "got: {err}");

    // 嵌套子目录（>2 段）拒：约束为平铺单文件。
    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "案件.assets/sub/x.png".into(),
      b"x".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("expected first segment"), "got: {err}");

    let _ = std::fs::remove_dir_all(&dir);
  }

  /// write_managed_asset：扩展名必须在图片白名单内（ISS-197）。
  #[test]
  fn write_managed_asset_rejects_non_image_extensions() {
    let dir = temp_path("asset-ext");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("doc.md");
    std::fs::write(&doc, b"").unwrap();

    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "doc.assets/payload.sh".into(),
      b"#!/bin/sh".to_vec(),
    )
    .unwrap_err();
    assert!(err.contains("managed image extension"), "got: {err}");
    assert!(!dir.join("doc.assets").exists(), "directory must not be created");

    let _ = std::fs::remove_dir_all(&dir);
  }

  /// write_managed_asset：字节数超上限时在写盘前拒绝（ISS-197）。
  #[test]
  fn write_managed_asset_rejects_oversized_bytes() {
    let dir = temp_path("asset-size");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("doc.md");
    std::fs::write(&doc, b"").unwrap();

    let oversized = vec![0u8; MAX_MANAGED_ASSET_BYTES + 1];
    let err = write_managed_asset(
      doc.to_string_lossy().to_string(),
      "doc.assets/big.png".into(),
      oversized,
    )
    .unwrap_err();
    assert!(err.contains("asset too large"), "got: {err}");

    let _ = std::fs::remove_dir_all(&dir);
  }

  /// read/write_opened_document 强制绝对路径（ISS-197）。
  #[test]
  fn read_write_opened_document_reject_relative_paths() {
    // Response 未实现 Debug，不能用 unwrap_err。
    let err = match read_opened_document("relative.md".into()) {
      Err(message) => message,
      Ok(_) => panic!("expected absolute-path denial"),
    };
    assert!(err.contains("must be absolute"), "got: {err}");

    let err = write_opened_document("relative.md".into(), "x".into()).unwrap_err();
    assert!(err.contains("must be absolute"), "got: {err}");
  }

  /// macOS /private/etc 真实挂载点补黑名单（ISS-197）。
  // ──────── ISS-201 write_binary_export（ISS-215 后校验链在 write_export_bytes）────────

  #[test]
  fn write_binary_export_accepts_docx_and_rejects_other_extensions() {
    let dir = std::env::temp_dir().join(format!("iss201-export-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("case.docx");

    write_export_bytes(&path, &[0x50, 0x4b]).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), vec![0x50, 0x4b]);

    // 非 .docx:保存对话框手键 .doc/.txt 时 Rust 直接拒绝,前端提示后不落盘
    let doc = dir.join("case.doc");
    let err = write_export_bytes(&doc, &[1]).unwrap_err();
    assert!(err.contains("unsupported export extension"), "{err}");
    assert!(!doc.exists(), "rejected export must not write the file");

    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn write_binary_export_rejects_relative_path_and_denied_root() {
    let err = write_export_bytes(Path::new("relative/case.docx"), &[1]).unwrap_err();
    assert!(err.contains("absolute"), "{err}");

    let err = write_export_bytes(Path::new("/etc/passwd.docx"), &[1]).unwrap_err();
    assert!(err.contains("denied roots list"), "{err}");
  }

  #[test]
  fn write_binary_export_enforces_max_export_bytes() {
    let dir = std::env::temp_dir().join(format!("iss201-export-max-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("huge.docx");

    let oversized = vec![0u8; MAX_EXPORT_BYTES + 1];
    let err = write_export_bytes(&path, &oversized).unwrap_err();
    assert!(err.contains("export payload too large"), "{err}");
    assert!(!path.exists());

    let _ = std::fs::remove_dir_all(&dir);
  }

  // ──────── ISS-215 raw request 通道 ────────

  /// `x-folia-export-path` header 解码：前端 `encodeURIComponent` 的逆。
  /// header 值保证 ASCII，路径可以是任意 UTF-8（法律文档目录常见中文）。
  #[test]
  fn decode_export_path_header_roundtrips_unicode_path() {
    // encodeURIComponent("案件 卷宗.docx") 的标准产出（中文三字节 UTF-8 +
    // 空格 %20；'.docx' 无保留字符原样保留）。
    let encoded = "%E6%A1%88%E4%BB%B6%20%E5%8D%B7%E5%AE%97.docx";
    assert_eq!(
      decode_export_path_header(encoded).unwrap(),
      PathBuf::from("案件 卷宗.docx")
    );

    // 纯 ASCII 路径 percent 编码不变（无保留字符），解码应原样还原。
    assert_eq!(
      decode_export_path_header("/tmp/case.docx").unwrap(),
      PathBuf::from("/tmp/case.docx")
    );

    // 非法 UTF-8 序列 fail-closed：header 被篡改成无法解码的字节串时拒绝，
    // 不猜测、不半解码。
    let err = decode_export_path_header("%FF%FE%80.docx").unwrap_err();
    assert!(err.contains("invalid x-folia-export-path header"), "{err}");
  }

  /// ISS-219 回归：真实 WKWebView 曾把二进制 invoke body 交付为 JSON array，
  /// 旧实现一律报 `expects a raw binary body ... got JSON`，Word 导出完全失败。
  #[test]
  fn write_binary_export_accepts_json_array_transport_fallback() {
    let dir = std::env::temp_dir().join(format!("iss218-export-json-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("案件 卷宗.docx");

    let mut headers = tauri::http::HeaderMap::new();
    let encoded = percent_encoding::utf8_percent_encode(
      path.to_string_lossy().as_ref(),
      percent_encoding::NON_ALPHANUMERIC,
    )
    .to_string();
    headers.insert(
      "x-folia-export-path",
      tauri::http::HeaderValue::from_str(&encoded).unwrap(),
    );
    let body = tauri::ipc::InvokeBody::Json(serde_json::json!([80, 75, 3, 4]));

    let (decoded_path, bytes) = decode_binary_export_request(&headers, &body).unwrap();
    write_export_bytes(&decoded_path, bytes.as_ref()).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), vec![80, 75, 3, 4]);

    let _ = std::fs::remove_dir_all(&dir);
  }

  /// 兼容已经发布过的 ISS-201 `{ path, bytes }` JSON 调用，避免前后端资源
  /// 版本短暂不一致时再次把导出功能整体打断。
  #[test]
  fn write_binary_export_accepts_legacy_json_object() {
    let body = tauri::ipc::InvokeBody::Json(serde_json::json!({
      "path": "/tmp/legacy.docx",
      "bytes": [80, 75]
    }));
    let (path, bytes) =
      decode_binary_export_request(&tauri::http::HeaderMap::new(), &body).unwrap();
    assert_eq!(path, PathBuf::from("/tmp/legacy.docx"));
    assert_eq!(bytes.as_ref(), &[80, 75]);
  }

  #[test]
  fn write_binary_export_rejects_invalid_json_bytes() {
    let body = tauri::ipc::InvokeBody::Json(serde_json::json!({
      "path": "/tmp/invalid.docx",
      "bytes": [80, 256, -1, "75"]
    }));
    let err = decode_binary_export_request(&tauri::http::HeaderMap::new(), &body).unwrap_err();
    assert!(err.contains("invalid export byte at index 1"), "{err}");
  }

  /// ISS-215 review MINOR-2：PRESENTATION_RESOURCE_EXTENSIONS 此前只经
  /// e2e / 手测间接覆盖，现锚定白名单内容——任何增删都必须显式修改本测试
  /// （新扩展需同步 presentation_resource_mime 映射与前端内联范围语义）。
  #[test]
  fn presentation_resource_whitelist_is_anchored_and_mime_covered() {
    assert_eq!(
      PRESENTATION_RESOURCE_EXTENSIONS,
      &[
        // 图片（与 media_mime_type 一致）
        "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif",
        // 样式 / 脚本
        "css", "js", "mjs",
        // 视频 / 音频
        "mp4", "webm", "ogv", "mp3", "wav", "ogg", "m4a", "aac",
        // 字体
        "woff", "woff2", "ttf", "otf", "eot",
        // 文本类演示资源
        "vtt", "json",
      ]
    );

    // 白名单内每个扩展都有 mime 映射（扩展-映射两表不允许漂移）。
    for ext in PRESENTATION_RESOURCE_EXTENSIONS {
      let path = PathBuf::from(format!("res.{ext}"));
      assert!(
        presentation_resource_mime(&path).is_some(),
        "whitelisted extension .{ext} must map to a mime"
      );
    }

    // 大小写折叠：扩展名大小写不敏感（与 denied-root 黑名单同一纪律）。
    assert_eq!(
      presentation_resource_mime(Path::new("POSTER.PNG")),
      Some("image/png")
    );
    assert_eq!(
      presentation_resource_mime(Path::new("clip.Mp4")),
      Some("video/mp4")
    );

    // 白名单外 fail-closed：可执行 / 文档 / 页面类扩展一律 None。
    for ext in ["exe", "html", "md", "zip", "bin"] {
      let path = PathBuf::from(format!("payload.{ext}"));
      assert!(
        presentation_resource_mime(&path).is_none(),
        "non-whitelisted extension .{ext} must be rejected"
      );
    }
    // 无扩展名 / 隐藏文件形态同样拒绝。
    assert!(presentation_resource_mime(Path::new("noext")).is_none());
    assert!(presentation_resource_mime(Path::new(".gitignore")).is_none());
  }

  #[test]
  fn deny_prefixes_cover_private_etc_and_private_dev() {
    assert!(is_denied_root(Path::new("/private/etc/passwd.md")));
    assert!(is_denied_root(Path::new("/PRIVATE/ETC/passwd.md")));
    assert!(is_denied_root(Path::new("/private/dev/null.md")));
    assert!(!is_denied_root(Path::new("/private/workspace/notes.md")));
  }

  // ──────── ISS-206 媒体 data URL 读取 ────────

  /// 媒体测试专用临时目录：固定 /tmp 直写。不能用 temp_path()——
  /// std::env::temp_dir() 在 macOS 是 /var/folders/...，会命中
  /// is_media_denied_path 的 /private/var 前缀（与前端 isSensitivePath
  /// 行为一致）；真实用户媒体也不会放在系统临时区。
  fn media_test_dir(name: &str) -> PathBuf {
    let dir = PathBuf::from(format!("/tmp/folia-media-test-{}-{}", std::process::id(), name));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
  }

  /// 正常 png：返回 data:image/png;base64, 前缀，base64 解码后逐字节还原。
  #[test]
  fn read_media_as_data_url_encodes_png_bytes() {
    use base64::Engine as _;
    let dir = media_test_dir("normal");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let png = dir.join("sample.png");
    let payload = b"\x89PNG\r\n\x1a\n-fake-png-bytes";
    std::fs::write(&png, payload).unwrap();

    let url = read_media_as_data_url(png.to_string_lossy().to_string()).unwrap();

    assert!(url.starts_with("data:image/png;base64,"), "unexpected url prefix: {url}");
    let decoded = base64::engine::general_purpose::STANDARD
      .decode(url.rsplit(',').next().unwrap())
      .unwrap();
    assert_eq!(decoded, payload);
    let _ = std::fs::remove_dir_all(&dir);
  }

  #[test]
  fn controlled_media_reads_preserve_unicode_and_literal_percent_paths() {
    use base64::Engine as _;
    use tauri::ipc::IpcResponse;
    let dir = media_test_dir("migrated-legacy-asset");
    let png = dir.join("示例%20图.png");
    let payload = b"\x89PNG\r\n\x1a\n-fake-png-bytes";
    std::fs::write(&png, payload).unwrap();
    // 上游兼容层将旧 asset URL 解码一次，这里的路径含字面量 %20。
    // 两条真实 native 读盘命令都必须保留文件名并返回原始字节。
    let path = png.to_string_lossy().into_owned();
    let url = read_media_as_data_url(path.clone()).unwrap();
    let decoded = base64::engine::general_purpose::STANDARD
      .decode(url.rsplit(',').next().unwrap()).unwrap();
    assert_eq!(decoded, payload);
    match read_presentation_resource(path, None).unwrap().body().unwrap() {
      tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, payload),
      _ => panic!("expected raw presentation resource bytes"),
    }
    std::fs::remove_dir_all(&dir).unwrap();
  }

  #[test]
  fn presentation_audio_video_media_only_preserves_limits_and_bytes() {
    use tauri::ipc::IpcResponse;
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/folia-test-media-241");
    std::fs::create_dir_all(&dir).unwrap();
    for (name, payload) in [
      ("clip.mp4", &include_bytes!("../../src/services/__fixtures__/media-241/clip.mp4")[..]),
      ("silence.wav", &include_bytes!("../../src/services/__fixtures__/media-241/silence.wav")[..]),
    ] {
      let path = dir.join(name);
      std::fs::write(&path, payload).unwrap();
      let path = path.to_string_lossy().into_owned();
      match read_presentation_resource(path.clone(), Some(true)).unwrap().body().unwrap() {
        tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, payload),
        _ => panic!("expected raw media bytes"),
      }
      assert!(read_media_as_data_url(path).is_err());
    }
    // 合成的普通 SVG 图片走相同的受控媒体通路。
    let image = dir.join("image.svg");
    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"></svg>"#;
    std::fs::write(&image, svg).unwrap();
    match read_presentation_resource(image.to_string_lossy().into_owned(), Some(true)).unwrap().body().unwrap() {
      tauri::ipc::InvokeResponseBody::Raw(bytes) => assert_eq!(bytes, svg),
      _ => panic!("expected image bytes"),
    }
    let unsupported = dir.join("notes.js");
    std::fs::write(&unsupported, b"ordinary text").unwrap();
    assert!(read_presentation_resource(unsupported.to_string_lossy().into_owned(), Some(true)).is_err());
    assert!(read_presentation_resource(unsupported.to_string_lossy().into_owned(), None).is_ok());
    let oversized = dir.join("large.mp4");
    std::fs::File::create(&oversized).unwrap().set_len(MAX_MEDIA_BYTES + 1).unwrap();
    let error = read_presentation_resource(oversized.to_string_lossy().into_owned(), Some(true)).err().expect("oversized media must be rejected");
    assert!(error.contains("exceeds the"));
  }

  /// 白名单外扩展名拒绝（任意二进制不可读出）。
  #[test]
  fn read_media_as_data_url_rejects_unsupported_extension() {
    let dir = media_test_dir("txt");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let txt = dir.join("secret.txt");
    std::fs::write(&txt, b"password").unwrap();

    let error = read_media_as_data_url(txt.to_string_lossy().to_string()).unwrap_err();
    assert!(error.contains("unsupported media extension"), "unexpected error: {error}");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// 相对路径拒绝（前端解析层保证绝对，纵深校验）。
  #[test]
  fn read_media_as_data_url_rejects_relative_path() {
    let error = read_media_as_data_url("relative/img.png".to_string()).unwrap_err();
    assert!(error.contains("must be absolute"), "unexpected error: {error}");
  }

  /// denied-root 黑名单（含 canonicalize 后二次校验路径命中场景）。
  #[test]
  fn read_media_as_data_url_rejects_denied_roots() {
    // /etc 在 macOS 上真实存在（/private/etc 的 symlink），canonicalize
    // 后仍是 denied root；不存在/不可读的 denied 路径至少在表层就被拦。
    let error = read_media_as_data_url("/etc/hosts.png".to_string()).unwrap_err();
    assert!(
      error.contains("denied roots list") || error.contains("failed to resolve"),
      "unexpected error: {error}"
    );
  }

  /// ISS-206 post-merge review：/private/etc 变体（共享 DENY_PATH_PREFIXES
  /// 没有的形态）必须被媒体专用黑名单拦截。
  #[test]
  fn read_media_as_data_url_rejects_private_etc_variant() {
    let error = read_media_as_data_url("/private/etc/hosts.png".to_string()).unwrap_err();
    assert!(
      error.contains("denied roots list") || error.contains("failed to resolve"),
      "unexpected error: {error}"
    );
  }

  /// 段级黑名单：路径任意一段命中（.ssh 等凭证目录）即拒。
  #[test]
  fn read_media_as_data_url_rejects_deny_segments() {
    let error = read_media_as_data_url("/Users/demo/.ssh/id_rsa.png".to_string()).unwrap_err();
    assert!(error.contains("denied roots list"), "unexpected error: {error}");
  }

  /// 近似前缀负例：黑名单是「段边界精确前缀」匹配（`prefix` 后必须紧跟
  /// `/` 或整路径相等），仅共享前缀字符串、不构成路径前缀的路径不应误拒
  /// （`/etcfoo` 不是 `/etc` 的子路径，`/etc/passwd` 才是）。
  #[test]
  fn is_media_denied_path_allows_near_prefix_lookalikes() {
    let allowed = [
      // 前缀字符串相同但不构成路径前缀
      "/etcfoo/pic.png",
      "/private/etcetera/pic.png",
      "/usrlocal/share/pic.png",
      "/system32/pic.png",
      "/varlog/app/pic.png",
      "/library/keychains-backup/pic.png",
      // Windows 形态（forward-slash 归一化后比较）
      "c:/windowsupdate/pic.png",
      "c:/programdata-backup/pic.png",
      // 段级黑名单要求整段相等：.sshfoo ≠ .ssh
      "/Users/demo/.sshfoo/id.png",
      "/Users/demo/.gnupg2/pubring.png",
      "/Users/demo/.awscli/config.png",
    ];
    for raw in allowed {
      assert!(
        !is_media_denied_path(Path::new(raw)),
        "near-prefix lookalike must not be denied: {raw}"
      );
    }
  }

  /// 超过 MAX_MEDIA_BYTES 拒绝（20MB+1 字节文件）。
  #[test]
  fn read_media_as_data_url_rejects_oversized_file() {
    let dir = media_test_dir("media-oversize");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let big = dir.join("big.png");
    std::fs::write(&big, vec![0u8; (MAX_MEDIA_BYTES + 1) as usize]).unwrap();

    let error = read_media_as_data_url(big.to_string_lossy().to_string()).unwrap_err();
    assert!(error.contains("byte limit"), "unexpected error: {error}");
    let _ = std::fs::remove_dir_all(&dir);
  }

  /// 大小写扩展名（.PNG / .WebP）同样进白名单映射。
  #[test]
  fn read_media_as_data_url_accepts_uppercase_extension() {
    let dir = media_test_dir("upper");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let webp = dir.join("pic.WEBP");
    std::fs::write(&webp, b"RIFF-fake-webp").unwrap();

    let url = read_media_as_data_url(webp.to_string_lossy().to_string()).unwrap();
    assert!(url.starts_with("data:image/webp;base64,"), "unexpected url: {url}");
    let _ = std::fs::remove_dir_all(&dir);
  }

  // ──────── ISS-192 设为默认 Markdown 应用 ────────

  /// 不支持自动设置平台的哨兵串必须稳定，前端据此判定走引导文案分支。
  #[test]
  fn set_default_app_sentinels_are_stable() {
    assert_eq!(SET_DEFAULT_APP_SUCCESS, "success");
    assert_eq!(SET_DEFAULT_APP_UNSUPPORTED, "unsupported");
    assert_ne!(SET_DEFAULT_APP_SUCCESS, SET_DEFAULT_APP_UNSUPPORTED);
  }

  /// 非 macOS 编译目标上命令返回 unsupported 哨兵串（走 cfg 分支）。
  ///
  /// 注意：在 macOS 开发机上 `#[cfg(not(target_os = "macos"))]` 分支不会被编译，
  /// 因此本测试只在非 macOS CI 目标上断言；macOS 目标上跳过，避免假阳性。
  #[cfg(not(target_os = "macos"))]
  #[test]
  fn set_default_app_returns_unsupported_off_macos() {
    // MARKDOWN_UTI 仍应是标准 Markdown UTI（跨平台常量）。
    assert_eq!(MARKDOWN_UTI, "net.daringfireball.markdown");
    // 哨兵串断言（与平台无关，保证前端映射稳定）。
    assert_eq!(SET_DEFAULT_APP_UNSUPPORTED, "unsupported");
  }

  /// macOS 上 JXA 脚本必须把 bundle id 与 Markdown UTI 正确注入，
  /// 并以 LSSetDefaultRoleHandlerForContentType 调用作为最后表达式（其返回值
  /// 作为 osascript 结果输出，供命令判定成功 / 失败）。
  #[cfg(target_os = "macos")]
  #[test]
  fn build_set_default_markdown_jxa_injects_bundle_and_uti() {
    let script = build_set_default_markdown_jxa("com.folia.reader");

    // 引入 CoreServices 框架（提供 LSSetDefaultRoleHandlerForContentType）。
    assert!(
      script.contains("ObjC.import('CoreServices')"),
      "script must import CoreServices, got: {script}"
    );
    // 调用正确的 LaunchServices C 函数。
    assert!(
      script.contains("LSSetDefaultRoleHandlerForContentType"),
      "script must call LSSetDefaultRoleHandlerForContentType, got: {script}"
    );
    // JXA 不会把 JS 字符串自动桥接为 C 函数的 CFStringRef 参数，必须显式构造，
    // 否则 LaunchServices 返回 -50（paramErr）。
    assert!(
      script.contains("CFStringCreateWithCString"),
      "script must build CFStringRef explicitly, got: {script}"
    );
    // bundle id 被注入（前端取自 tauri.conf.json identifier）。
    assert!(
      script.contains("'com.folia.reader'"),
      "script must embed bundle id, got: {script}"
    );
    // 标准 Markdown UTI 被注入（覆盖 .md / .markdown）。
    assert!(
      script.contains("net.daringfireball.markdown"),
      "script must embed Markdown UTI, got: {script}"
    );
    // 参数顺序回归断言：真实签名是 (contentType, role, handlerBundleID)——
    // role 第 2 参、bundle ID 第 3 参（与 LSSetDefaultHandlerForURLScheme 相反）。
    // 初版曾因传反 + 未构造 CFStringRef 导致 -50（paramErr），此处锁定正确形态。
    assert!(
      script.contains("LSSetDefaultRoleHandlerForContentType(uti, 0xFFFFFFFF, bundle)"),
      "script must pass (uti, role, bundle) in SDK order, got: {script}"
    );
    // 以函数调用作为最后表达式（无尾随分号），其返回值作为 osascript 结果。
    assert!(
      script.ends_with("bundle)"),
      "script must end with the LSSet call result, got: {script}"
    );
  }

  /// bundle id 含单引号时必须被转义，避免破坏 JXA 字符串字面量。
  /// （防御性：identifier 一般是合规反向域名，但转义保证健壮。）
  #[cfg(target_os = "macos")]
  #[test]
  fn build_set_default_markdown_jxa_escapes_single_quote_in_bundle_id() {
    let script = build_set_default_markdown_jxa("com.example'app");
    assert!(
      script.contains("'com.example\\'app'"),
      "single quote in bundle id must be escaped, got: {script}"
    );
  }

  /// bundle id 含反斜杠时同样必须被转义——且要先于单引号转义。
  ///
  /// 若只转义单引号，形如 `com.folia\` 的 id 会让末尾反斜杠吃掉收尾引号，
  /// 生成的 JXA 字符串字面量不再闭合，osascript 抛 SyntaxError（真机实证），
  /// 「设为默认」按钮整体失效。本测试锁定反斜杠也被转义。
  #[cfg(target_os = "macos")]
  #[test]
  fn build_set_default_markdown_jxa_escapes_backslash_in_bundle_id() {
    let script = build_set_default_markdown_jxa("com.folia\\");
    assert!(
      script.contains("'com.folia\\\\'"),
      "backslash in bundle id must be escaped, got: {script}"
    );
    // 未转义的反斜杠会紧跟收尾引号，破坏字面量闭合——确保这种形态不存在。
    assert!(
      !script.contains("com.folia\\'"),
      "unescaped backslash before closing quote must not appear, got: {script}"
    );
  }

  /// 反斜杠 + 单引号组合：转义顺序错误会把 `\'` 二次转义成语义错误的形态。
  /// 正确顺序（先反斜杠后单引号）下 `\'` 应产出 `\\\'`。
  #[cfg(target_os = "macos")]
  #[test]
  fn build_set_default_markdown_jxa_escapes_backslash_then_quote() {
    let script = build_set_default_markdown_jxa("com.fol\\'ia");
    assert!(
      script.contains("'com.fol\\\\\\'ia'"),
      "backslash+quote must both be escaped in order, got: {script}"
    );
  }

  /// MARKDOWN_UTI 常量在所有平台都应等于标准 Markdown UTI（前端文档引用）。
  #[test]
  fn markdown_uti_is_standard() {
    assert_eq!(MARKDOWN_UTI, "net.daringfireball.markdown");
  }
}
