import { useEffect, useState, type RefObject } from 'react';
const LOCAL_MEDIA_FAILURE_EVENT = 'folia-local-media-failure';

/** 提示位于编辑 DOM 外，避免展示态诊断进入正文。 */
export function useLocalMediaWarning(ref: RefObject<HTMLElement | null>, documentKey: string | undefined) {
  const [state, setState] = useState<{ key: string | undefined; warning: string } | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const handle = (event: Event) => {
      const reason = (event as CustomEvent<string>).detail;
      setState({ key: documentKey, warning: reason === 'oversize'
        ? '本地媒体超过 20 MiB，无法加载；请缩小文件后重试。'
        : reason ? '部分本地媒体无法加载或迁移；请检查文件位置、格式和访问权限。' : '' });
    };
    element.addEventListener(LOCAL_MEDIA_FAILURE_EVENT, handle);
    return () => element.removeEventListener(LOCAL_MEDIA_FAILURE_EVENT, handle);
  }, [ref, documentKey]);
  return state !== null && state.key === documentKey ? state.warning : '';
}
