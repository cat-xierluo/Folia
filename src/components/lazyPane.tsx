import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react';

// WebView 也可能记住失败的模块地址。只从本应用的构建清单取指定面板的路径，
// 从不使用异常消息、文档内容或外部 URL 作为 import 目标。
async function retryPane(name: string, attempt: number) {
  const source = `src/components/${name}.tsx`;
  let path = source;
  if (import.meta.env.PROD) {
    const response = await fetch('./build-manifest.json');
    const chunk = (await response.json())[source];
    if (!chunk?.isDynamicEntry || typeof chunk.file !== 'string' || !new RegExp(`^assets/${name}-[\\w-]+\\.js$`).test(chunk.file)) {
      throw new Error('Missing pane entry');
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
