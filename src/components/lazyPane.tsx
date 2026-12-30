import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';
import { PaneReloadRequired } from './paneReload';

type ManifestChunk = { file: string; isEntry?: boolean; isDynamicEntry?: boolean; imports?: string[]; css?: string[] };
type Manifest = Record<string, ManifestChunk>;

// 沿构建清单收集入口所需的全部静态脚本和样式，只读取本应用的清单键。
function collectAssets(manifest: Record<string, ManifestChunk>, entry: string) {
  const scripts = new Set<string>();
  const styles = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string) => {
    const chunk = manifest[key];
    if (!chunk || visited.has(key)) return;
    visited.add(key);
    chunk.css?.forEach((file) => styles.add(file));
    // 页面入口已经运行，不再导入，避免同一地址被当成新模块重复执行。
    // 入口自身用新的地址重试，静态依赖保持原地址。
    if (key !== entry && !chunk.isEntry) scripts.add(chunk.file);
    chunk.imports?.forEach(visit);
  };
  visit(entry);
  return { scripts: Array.from(scripts), styles: Array.from(styles) };
}

async function loadStyle(file: string, attempt: number) {
  const url = new URL(file, document.baseURI);
  // 预加载失败的 link 会留在文档里，并带有一张空样式表；按实际规则数判断。
  const loaded = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'));
  const hasRules = (link: HTMLLinkElement) => {
    try {
      return (link.sheet?.cssRules.length ?? 0) > 0;
    } catch {
      // 预加载器带 crossOrigin 加载；读不到规则且无内容时按未加载处理。
      return false;
    }
  };
  if (loaded.some((link) => link.href === url.href && hasRules(link))) return;
  url.searchParams.set('retry', String(attempt));
  await new Promise<void>((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = url.href;
    link.onload = () => resolve();
    link.onerror = () => { link.remove(); reject(new Error('Preview stylesheet unavailable')); };
    document.head.appendChild(link);
  });
}

// WebView 也可能记住失败的模块地址。只从本应用的构建清单取指定面板的路径，
// 从不使用异常消息、文档内容或外部 URL 作为 import 目标。
async function retryPane(name: string, attempt: number) {
  const source = `src/components/${name}.tsx`;
  let path = source;
  if (import.meta.env.PROD) {
    // 清单缺失或条目不符时，重试本身无法继续，只能提示重新载入。
    let manifest: Manifest;
    try {
      const response = await fetch('./build-manifest.json');
      if (!response.ok) throw new Error('Manifest unavailable');
      manifest = (await response.json()) as Manifest;
    } catch {
      throw new PaneReloadRequired();
    }
    const chunk = manifest[source];
    if (!chunk?.isDynamicEntry || typeof chunk.file !== 'string' || !new RegExp(`^assets/${name}-[\\w-]+\\.js$`).test(chunk.file)) {
      throw new PaneReloadRequired();
    }
    const assets = collectAssets(manifest, source);
    for (const file of assets.styles) await loadStyle(file, attempt);
    // 静态依赖仍用原地址。已失败的依赖不会被重新请求，只能提示重新载入。
    for (const file of assets.scripts) {
      try {
        await import(/* @vite-ignore */ new URL(file, document.baseURI).href);
      } catch {
        throw new PaneReloadRequired();
      }
    }
    path = chunk.file;
  }
  const url = new URL(path, window.location.href);
  url.searchParams.set('retry', String(attempt));
  return (await import(/* @vite-ignore */ url.href))[name];
}

// React.lazy 会缓存被拒绝的 Promise。仅跨挂载复用已加载的组件，重试会创建新的
// lazy 实例。普通渲染异常复用原模块，只有 import 失败才请求新的模块地址。
export function lazyPane<P extends object>(
  name: string,
  load: () => Promise<ComponentType<P>>,
  pending: ReactNode = null,
) {
  let failures = 0;
  // 同一模块尚在加载时切换标签，仍等同一个请求。已挂载的实例保留自己的
  // View，避免 React 回放失败渲染时偷偷重试，只有重新挂载才使用下一次请求。
  let nextView = lazy(loadView);
  async function loadView(): Promise<{ default: ComponentType<P> }> {
    try {
      const view = failures ? await retryPane(name, failures) : await load();
      return { default: view };
    } catch (error) {
      failures++;
      nextView = lazy(loadView);
      throw error;
    }
  }
  return function LazyPane(props: P) {
    const [View] = useState<ComponentType<P>>(() => nextView);
    return <Suspense fallback={pending}><View {...props} /></Suspense>;
  };
}
