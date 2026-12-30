/**
 * 兼容 ISS-206 之前 convertFileSrc() 生成的旧 asset URL。只接受已知内部
 * host 的绝对路径，返回尚未解码的路径供现有本地路径解析器统一解码与校验。
 * 不接受设备/网络路径、相对路径、凭据或自定义端口，也不扩展原生读类型。
 */
export function legacyAssetResourceUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return undefined;
  }
  const native = url.protocol === 'asset:' && url.hostname === 'localhost';
  const virtual = (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.hostname === 'asset.localhost';
  if ((!native && !virtual) || url.username || url.password || url.port) return undefined;

  const encodedPath = url.pathname.slice(1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedPath);
  } catch {
    return undefined;
  }
  if (decoded.includes('\0')) return undefined;
  const posix = decoded.startsWith('/') && !decoded.startsWith('//');
  const windowsDrive = /^[A-Za-z]:[\\/]/.test(decoded);
  return posix || windowsDrive ? encodedPath : undefined;
}
