// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { sanitizeForVditor, sanitizeHtml } from './sanitizeService';

describe('sanitizeHtml', () => {
  it('removes executable tags and event handlers from preview HTML', () => {
    const html = `
      <p onclick="alert(1)">正文</p>
      <img src="x" onerror="alert(2)" />
      <script>alert(3)</script>
    `;

    const sanitized = sanitizeHtml(html);

    expect(sanitized).toContain('<p>正文</p>');
    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('onerror');
    expect(sanitized).not.toContain('<script');
  });

  it('removes unsafe URLs and inline styles from imported documents', () => {
    const sanitized = sanitizeHtml(`
      <a href="javascript:alert(1)" style="color:red">链接</a>
      <span style="position:fixed">批注</span>
    `);

    expect(sanitized).toContain('<a>链接</a>');
    expect(sanitized).toContain('<span>批注</span>');
    expect(sanitized).not.toContain('javascript:');
    expect(sanitized).not.toContain('style=');
  });
});

describe('sanitizeForVditor', () => {
  it('保留内联 svg 及其子元素和 viewBox 属性 (ISS-168)', () => {
    // 模拟 Vditor(sanitize:false) 渲染后输出的内联 SVG HTML
    const rendered = `<svg viewBox="0 0 100 50"><rect x="0" y="0" width="100" height="50"/><text x="10" y="30">标签</text><path d="M0 0 L10 10"/></svg>`;

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized.toLowerCase()).toContain('<svg');
    expect(sanitized).toContain('viewBox="0 0 100 50"');
    expect(sanitized.toLowerCase()).toContain('<rect');
    expect(sanitized.toLowerCase()).toContain('<text');
    expect(sanitized.toLowerCase()).toContain('<path');
    expect(sanitized).toContain('标签');
  });

  it('移除 <script> 块，防止 CSP 允许 unsafe-inline 时执行 (ISS-168)', () => {
    const rendered = `<h1>标题</h1><script>alert('xss')</script>`;

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('alert');
    expect(sanitized).toContain('<h1>标题</h1>');
  });

  it('剥离事件处理器属性 (ISS-168)', () => {
    const rendered = `<img src="x" onclick="alert(1)" onerror="alert(2)" />`;

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('onerror');
    expect(sanitized).toContain('<img');
  });

  it('保留 mermaid foreignObject 标签（DEC-119 §9.2，防「有框无字」)', () => {
    // mermaid flowchart htmlLabels:true 把节点文字放在 <foreignObject> 内。
    // DOMPurify svg profile 默认不保留 foreignObject，会整块剥掉。
    // 本用例在 jsdom 下验证 foreignObject 标签被保留；
    // foreignObject 内的 HTML 节点文字在真实浏览器（Chromium）下保留、
    // 在 jsdom 下因 namespace 切换限制会被剥——文字保留由
    // e2e/mermaid-fidelity.spec.ts 在真实浏览器验证。
    const rendered = [
      '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg">',
      '<foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml">',
      '<span class="nodeLabel">开始</span>',
      '</div></foreignObject>',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized.toLowerCase()).toContain('<foreignobject');
    expect(sanitized.toLowerCase()).toContain('<svg');
  });

  it('foreignObject 配置下 script / on* 仍被剥离（DEC-119 §9.2 安全不降级）', () => {
    const rendered = [
      '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg">',
      '<foreignObject width="100" height="40"></foreignObject>',
      '<script>alert(1)</script>',
      '<rect onclick="alert(2)" />',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized.toLowerCase()).toContain('<foreignobject');
    expect(sanitized).not.toContain('<script');
    expect(sanitized).not.toContain('onclick');
  });

  it('不破坏代码块与 autolink 文本（Lute 已转义 &lt; 不被双重转义）', () => {
    // Vditor/Lute 渲染后，代码块 a < b 已转义为 &lt;，autolink 文本同理
    const rendered = [
      '<h1>标题</h1>',
      '<pre><code>a &lt; b &amp;&amp; c &gt; d</code></pre>',
      '<p>see &lt;https://example.com&gt;</p>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).toContain('<h1>标题</h1>');
    // &lt; 不被二次转义成 &amp;lt;，代码块文本保持可读
    expect(sanitized).toContain('a &lt; b &amp;&amp; c &gt; d');
    expect(sanitized).not.toContain('&amp;lt;');
    expect(sanitized).toContain('&lt;https://example.com&gt;');
  });

  it('保留 SMIL animate / animateTransform 节点及其时间属性（动态 SVG）', () => {
    const rendered = [
      '<svg viewBox="0 0 100 50">',
      '<g opacity="0"><rect width="10" height="10"/><animate attributeName="opacity" begin="0s" dur="2s" repeatCount="indefinite" calcMode="discrete" values="0;1;0" keyTimes="0;0.5;1" fill="freeze"/></g>',
      '<g opacity="1"><animateTransform attributeName="transform" type="translate" values="0 0;20 0" dur="3s" repeatCount="indefinite"/></g>',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).toContain('<animate attributeName="opacity"');
    expect(sanitized).toContain('keyTimes="0;0.5;1"');
    expect(sanitized).toContain('calcMode="discrete"');
    expect(sanitized).toContain('<animateTransform');
    expect(sanitized).toContain('type="translate"');
  });

  it('运动路径仅保留本地片段，同时检查 href 和 xlink:href', () => {
    const html = sanitizeForVditor([
      '<svg><path id="轨迹" d="M0 0 L80 0"/><circle><animateMotion dur="3s">',
      '<mpath href="#轨迹"/><mpath xlink:href="#p"/>',
      '<mpath href="route.svg#p"/><mpath xlink:href="https://example.invalid/map.svg#p"/>',
      '<mpath href="#p" xlink:href="//example.invalid/map.svg#p"/>',
      '</animateMotion></circle></svg>',
    ].join(''));
    const template = document.createElement('template');
    template.innerHTML = html;
    const paths = Array.from(template.content.querySelectorAll('mpath'));
    expect(paths.map((p) => p.getAttribute('href') ?? p.getAttribute('xlink:href'))).toEqual(['#轨迹', '#p']);
  });

  it('保留安全的 set / animateMotion 节点', () => {
    const rendered = [
      '<svg viewBox="0 0 100 50">',
      '<rect width="10" height="10"><set attributeName="opacity" to="1" begin="1s" dur="2s" fill="freeze"/></rect>',
      '<circle r="4"><animateMotion path="M0 0 L40 40" dur="3s" repeatCount="indefinite"/></circle>',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).toContain('<set attributeName="opacity"');
    expect(sanitized).toContain('<animateMotion');
    expect(sanitized).toContain('path="M0 0 L40 40"');
  });

  it('剥离以事件属性为目标的 SMIL 动画（回写即事件注入）', () => {
    const rendered = [
      '<svg viewBox="0 0 100 50">',
      '<rect width="10" height="10"/>',
      '<animate attributeName="onclick" to="alert(1)" begin="0s" dur="1s" fill="freeze"/>',
      '<set attributeName="onmouseover" to="alert(2)"/>',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).not.toContain('onclick');
    expect(sanitized).not.toContain('onmouseover');
    expect(sanitized).not.toContain('alert');
    expect(sanitized).toContain('<rect');
  });

  it('拒绝整个 href 目标或外链引用动画，保留本地引用', () => {
    const rendered = [
      '<svg viewBox="0 0 100 50">',
      '<a><animate attributeName="href" to="javascript:alert(1)"/></a>',
      '<animate attributeName="opacity" values="0;1" dur="1s" href="https://evil.example/other.svg"/>',
      '<animate attributeName="opacity" values="0;1" dur="1s" href="#local"/>',
      '</svg>',
    ].join('');

    const sanitized = sanitizeForVditor(rendered);

    expect(sanitized).not.toContain('javascript:');
    expect(sanitized).not.toContain('attributeName="href"');
    expect(sanitized).not.toContain('evil.example');

    const template = document.createElement('template');
    template.innerHTML = sanitized;
    const animations = template.content.querySelectorAll('animate');
    expect(animations).toHaveLength(1);
    expect(animations[0].getAttribute('href')).toBe('#local');
  });

  it('仅允许绘图目标，拒绝缺失目标或命名空间目标', () => {
    const template = document.createElement('template');
    template.innerHTML = sanitizeForVditor([
      '<svg>',
      '<animate id="a1" attributeName="opacity" values="0;1"/>',
      '<animate id="a2" attributeName="src" values="a.png"/>',
      '<animate id="a3" attributeName="style" values="color:red"/>',
      '<animate id="a4" attributeName="bad name" values="0;1"/>',
      '<animateTransform id="a5" attributeName="transform" type="translate"/>',
      '<set id="a6" attributeName="id" to="changed"/>',
      '<set id="a7" attributeName="class" to="app-toolbar"/>',
      '<set id="a8" attributeName="xml:base" to="https://example.invalid/"/>',
      '<set id="a9" attributeName="unknown" to="value"/>',
      '<set id="a10" to="0"/>',
      '</svg>',
    ].join(''));

    const kept = Array.from(template.content.querySelectorAll('[id]')).map((el) => el.id);
    expect(kept).toEqual(['a1', 'a5']);
  });

  it.each([
    ['set', 'filter', 'to', 'url(https://example.invalid/filter.svg#x)'],
    ['animate', 'filter', 'from', 'url(https://example.invalid/filter.svg#x)'],
    ['animate', 'fill', 'by', 'url(https://example.invalid/paint.svg#x)'],
    ['animate', 'stroke', 'values', '#176D61;url(https://example.invalid/paint.svg#x);#ffffff'],
    ['set', 'clip-path', 'to', 'url(//example.invalid/clip.svg#x)'],
    ['set', 'mask', 'to', 'url(data:image/svg+xml,external)'],
    ['animate', 'marker-end', 'values', 'url(#local);url(https://example.invalid/marker.svg#x)'],
    ['set', 'filter', 'to', 'u\\72l(https://example.invalid/filter.svg#x)'],
    ['set', 'fill', 'to', 'var(--external-paint)'],
  ])('拒绝 %s 通过 %s 的 %s 写入外部或间接资源', (tag, target, attribute, value) => {
    const template = document.createElement('template');
    template.innerHTML = sanitizeForVditor(
      `<svg><rect><${tag} attributeName="${target}" ${attribute}="${value}" dur="2s"/></rect></svg>`,
    );
    expect(template.content.querySelector(tag)).toBeNull();
    expect(template.content.querySelector('rect')).not.toBeNull();
  });

  it('保留本地绘图引用、颜色插值与 keyPoints', () => {
    const template = document.createElement('template');
    template.innerHTML = sanitizeForVditor(`
      <svg xmlns:xlink="http://www.w3.org/1999/xlink">
        <rect id="target" width="20" height="20"/>
        <animate attributeName="fill" values="#176D61;rgb(100, 50, 25);url(#local)" href="#target"/>
        <set attributeName="filter" to="url(#local)" xlink:href="#target"/>
        <circle><animateMotion path="M0 0 L100 0" keyTimes="0;0.5;1" keyPoints="0;0.2;1" dur="2s" calcMode="linear"/></circle>
      </svg>
    `);
    expect(template.content.querySelectorAll('animate, set, animateMotion')).toHaveLength(3);
    expect(template.content.querySelector('animateMotion')?.getAttribute('keyPoints')).toBe('0;0.2;1');
  });

  it.each([
    'href="javascript:alert(1)"',
    'href="&#106;avascript:alert(1)"',
    'href="data:image/svg+xml,external"',
    'xlink:href="javascript:alert(1)"',
    'href=""',
    'href="#"',
  ])('在 DOMPurify 剥除 %s 之前拒绝整个动画，避免隐式父目标', (reference) => {
    const template = document.createElement('template');
    template.innerHTML = sanitizeForVditor(
      `<svg xmlns:xlink="http://www.w3.org/1999/xlink"><g id="parent"><set attributeName="opacity" to="0" ${reference}/></g></svg>`,
    );
    expect(template.content.querySelector('set')).toBeNull();
    expect(template.content.querySelector('#parent')).not.toBeNull();
  });
});
