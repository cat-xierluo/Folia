import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lazyPane } from './lazyPane';
import { PaneBoundary } from './PaneBoundary';

describe('面板局部恢复', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    root = createRoot(host, { onCaughtError: () => {} });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it('渲染异常不泄露原始错误，持续失败、重试和换标签均保留另一栏的输入', () => {
    let broken = false;
    const close = vi.fn();
    function Preview() {
      if (broken) throw new Error('合成文档的私密正文');
      return <p>预览正常</p>;
    }
    const render = (tab: string) => act(() => root.render(
      <>
        <input />
        <PaneBoundary key={tab} className="preview" message="预览失败" action={{ label: '关闭', run: close }}>
          <Preview />
        </PaneBoundary>
      </>,
    ));
    render('a');
    const input = host.querySelector('input')!;
    input.value = '尚未持久化';
    broken = true;
    render('a');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('预览失败');
    expect(host.innerHTML).not.toContain('私密正文');
    act(() => host.querySelectorAll('button')[1].click());
    expect(close).toHaveBeenCalledOnce();
    act(() => host.querySelector('button')!.click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    broken = false;
    act(() => host.querySelector('button')!.click());
    expect(host.textContent).toBe('预览正常');

    broken = true;
    render('a');
    broken = false;
    render('b');
    expect(host.textContent).toBe('预览正常');
    expect(host.querySelector('input')).toBe(input);
    expect(input.value).toBe('尚未持久化');
  });

  it('加载中切换文档复用请求，模块就绪时只显示最后选中的文档', async () => {
    const View = ({ title }: { title: string }) => <p>{title}</p>;
    let resolve!: (view: typeof View) => void;
    const pending = new Promise<typeof View>((done) => { resolve = done; });
    const load = vi.fn(() => pending);
    const Pane = lazyPane('View', load, '等待预览');
    const render = (tab: string) => act(async () => root.render(
      <PaneBoundary key={tab} className="preview" message="预览失败">
        <Pane title={tab} />
      </PaneBoundary>,
    ));
    await render('甲');
    await render('乙');
    expect(host.textContent).toBe('等待预览');
    await act(async () => resolve(View));
    expect(host.textContent).toBe('乙');
    await render('丙');
    expect(host.textContent).toBe('丙');
    expect(load).toHaveBeenCalledOnce();
  });
});
