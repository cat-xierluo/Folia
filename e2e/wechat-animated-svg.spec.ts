// 动态 SVG（SMIL）公众号导出链路端到端验证：
// 主 IR 与 HTML 预览 article 必须保留 animate / animateTransform，
// 且动画时间轴真实推进（fade 组在一个周期内到达 opacity 1、
// animateTransform 目标位移随时间变化）。
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const FIXTURE_PATH = `${REPO_ROOT}/fixtures/rich-media/animated-svg.md`;

const MARKDOWN = readFileSync(FIXTURE_PATH, 'utf8');

// CI 保留 Chromium 的真实剪贴板回读。共享桌面上可显式使用页内替身。
const useMemoryClipboard = process.env.FOLIA_E2E_CLIPBOARD === 'memory';

function makeSession(markdown: string): string {
  return JSON.stringify({
    version: 1,
    activeTabId: 'tab-animated-svg',
    recentFiles: [],
    tabs: [{
      id: 'tab-animated-svg',
      editorMode: 'wysiwyg',
      rightPanelMode: 'wechat',
      draftPersisted: true,
      isPlaceholder: false,
      file: {
        path: '/tmp/animated-svg.md',
        name: 'animated-svg.md',
        content: markdown,
        dirty: false,
        lastSavedContent: markdown,
        fileType: 'markdown',
      },
    }],
  });
}

async function openArticle(page: Page, markdown: string) {
  if (useMemoryClipboard) {
    await page.addInitScript(() => {
      let items: ClipboardItem[] = [];
      Object.defineProperty(navigator, 'clipboard', { value: {
        write: async (data: ClipboardItem[]) => { items = data; },
        read: async () => items,
      } });
    });
  }
  await page.addInitScript((sessionJson) => {
    localStorage.setItem('folia.session.v1', sessionJson);
  }, makeSession(markdown));
  await page.goto('/');
  await expect(page.locator('.wechat-preview-article-shell svg')).toBeVisible({ timeout: 60_000 });
  await expect(page.locator('.vditor-ir #smil-fade')).toHaveCount(1, { timeout: 60_000 });
}

async function copyAndExport(page: Page) {
  if (!useMemoryClipboard) await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const copyButton = page.getByRole('button', { name: '复制到公众号编辑器', exact: true });
  await copyButton.click();
  await expect(copyButton).toHaveClass(/\bok\b/);
  const clipboardHtml = await page.evaluate(async () => {
    // 读取写入的原始 HTML 格式，避免 Chromium 的读取端清洗替代被测产物。
    for (const item of await navigator.clipboard.read({ unsanitized: ['text/html'] })) {
      if (item.types.includes('text/html')) return (await item.getType('text/html')).text();
    }
    throw new Error('Clipboard is missing text/html');
  });
  const pendingDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: '导出 HTML', exact: true }).click();
  const download = await pendingDownload;
  const path = await download.path();
  if (!path) throw new Error('HTML download is missing');
  return { clipboardHtml, exportedHtml: readFileSync(path, 'utf8') };
}

test('SMIL 动态 SVG 在主 IR 与公众号 HTML 预览保留并推进', async ({ page }) => {
  test.setTimeout(180_000);
  await openArticle(page, MARKDOWN);

  const sample = () => page.evaluate(() => {
    function readSurface(root: ParentNode | null) {
      if (!root) return null;
      const svg = root.querySelector<SVGSVGElement>('svg[viewBox="0 0 120 60"]');
      if (!svg) return null;
      const fade = svg.querySelector<SVGGElement>('#smil-fade');
      const rect = svg.querySelector<SVGRectElement>('#smil-rect');
      return {
        animateCount: svg.querySelectorAll('animate').length,
        animateTransformCount: svg.querySelectorAll('animateTransform').length,
        fadeOpacity: fade ? getComputedStyle(fade).opacity : null,
        rectLeft: rect?.getCTM()?.e ?? null,
        currentTime: svg.getCurrentTime(),
      };
    }
    return {
      ir: readSurface(document.querySelector('.vditor-ir')),
      article: readSurface(document.querySelector('.wechat-preview-article-shell')),
    };
  });

  // 节点保留断言
  await expect.poll(async () => (await sample()).article?.animateCount, {
    timeout: 60_000,
    message: '公众号 HTML 预览 article 必须保留 <animate>',
  }).toBe(1);
  const first = await sample();
  expect(first.article?.animateTransformCount).toBe(1);
  expect(first.ir?.animateCount).toBe(1);
  expect(first.ir?.animateTransformCount).toBe(1);

  // 动画推进断言：一个 2s 周期内 fade 组经过 opacity 0 与 1，
  // animateTransform 目标的水平位移随时间变化。
  const timeline = await page.evaluate(async () => {
    const svg = document.querySelector<SVGSVGElement>(
      '.wechat-preview-article-shell svg[viewBox="0 0 120 60"]',
    );
    if (!svg) return null;
    const fade = svg.querySelector<SVGGElement>('#smil-fade');
    const rect = svg.querySelector<SVGRectElement>('#smil-rect');
    const opacities = new Set<string>();
    const lefts: number[] = [];
    const start = performance.now();
    while (performance.now() - start < 2500) {
      await new Promise((resolve) => setTimeout(resolve, 120));
      if (fade) opacities.add(getComputedStyle(fade).opacity);
      const ctm = rect?.getCTM();
      if (ctm) lefts.push(ctm.e);
    }
    return {
      opacities: Array.from(opacities),
      minLeft: Math.min(...lefts),
      maxLeft: Math.max(...lefts),
    };
  });

  expect(timeline).not.toBeNull();
  expect(timeline!.opacities).toContain('1');
  expect(timeline!.maxLeft - timeline!.minLeft).toBeGreaterThan(40);

  // SMIL 时间轴在推进（而非静态首帧）
  const second = await sample();
  expect(second.article!.currentTime).toBeGreaterThan(first.article!.currentTime);
});

test('keyPoints 在剪贴板、下载 HTML 和预览中保留路径中点位置', async ({ page }) => {
  await openArticle(page, MARKDOWN);
  const { clipboardHtml, exportedHtml } = await copyAndExport(page);
  const samples = await page.evaluate(async ({ clipboardHtml, exportedHtml, originalSvg }) => {
    async function midpoint(root: ParentNode) {
      const svg = root.querySelector<SVGSVGElement>('svg[viewBox="0 0 120 60"]');
      if (!svg) throw new Error('Motion SVG is missing');
      svg.pauseAnimations();
      svg.setCurrentTime(1);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const motion = svg.querySelector<SVGCircleElement>('#smil-motion');
      if (!motion) throw new Error('Motion target is missing');
      const ctm = motion.getCTM();
      const scale = svg.getCTM()?.a;
      if (!ctm || !scale) throw new Error('Motion matrix is missing');
      return {
        keyPoints: motion.querySelector('animateMotion')?.getAttribute('keyPoints'),
        x: ctm.e / scale,
      };
    }

    const ir = document.querySelector('.vditor-ir');
    const preview = document.querySelector('.wechat-preview-article-shell');
    if (!ir || !preview) throw new Error('Article surfaces are missing');
    const result = [await midpoint(ir), await midpoint(preview)];
    for (const html of [originalSvg, clipboardHtml, exportedHtml]) {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.srcdoc = html;
      const loaded = new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
      document.body.append(iframe);
      await loaded;
      if (!iframe.contentDocument) throw new Error('HTML consumer is missing');
      result.push(await midpoint(iframe.contentDocument));
      iframe.remove();
    }
    return result;
  }, { clipboardHtml, exportedHtml, originalSvg: MARKDOWN.match(/<svg[\s\S]*<\/svg>/)?.[0] ?? '' });

  for (const sample of samples) {
    expect(sample.keyPoints, JSON.stringify(samples)).toBe('0;0.2;1');
    expect(sample.x, JSON.stringify(samples)).toBeCloseTo(20, 1);
  }
  const source = await page.evaluate(() => JSON.parse(localStorage.getItem('folia.session.v1') ?? '{}').tabs[0].file);
  expect(source.lastSavedContent).toBe(MARKDOWN);
  expect(source.content).toBe(MARKDOWN);
  expect(source.dirty).toBe(false);
});

test('危险动画在清洗前整节点拒绝，预览、复制和导出均不请求外部 SVG', async ({ page, context }) => {
  const externalRequests: string[] = [];
  await context.route('**/smil-probe/**', (route) => {
    externalRequests.push(route.request().url());
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  });
  const url = 'http://127.0.0.1:5173/smil-probe/resource.svg#target';
  const attacks = `
    <rect id="smil-protected" width="10" height="10" opacity="1">
      <set attributeName="filter" to="url(${url})" begin="0s" dur="5s"/>
      <animate attributeName="fill" values="#fff;url(${url})" begin="0s" dur="1s"/>
      <animate attributeName="stroke" from="url(${url})" to="#176D61" begin="0s" dur="1s"/>
      <set attributeName="opacity" to="0" href="javascript:alert(1)" begin="0s"/>
      <set attributeName="opacity" to="0" xlink:href="javascript:alert(1)" begin="0s"/>
      <animate attributeName="href" values="${url};javascript:alert(1)" begin="0s" dur="1s"/>
    </rect>
  `;
  const markdown = MARKDOWN.replace('</svg>', `${attacks}</svg>`);
  await openArticle(page, markdown);
  for (const selector of ['.vditor-ir', '.wechat-preview-article-shell']) {
    await expect(page.locator(`${selector} #smil-protected > *`)).toHaveCount(0);
    await expect(page.locator(`${selector} #smil-protected`)).toHaveCSS('opacity', '1');
  }
  const { clipboardHtml, exportedHtml } = await copyAndExport(page);
  const consumers = await page.evaluate(async (outputs) => {
    const results = [];
    for (const html of outputs) {
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-same-origin');
      iframe.srcdoc = html;
      const loaded = new Promise((resolve) => iframe.addEventListener('load', resolve, { once: true }));
      document.body.append(iframe);
      await loaded;
      await new Promise((resolve) => setTimeout(resolve, 120));
      const rect = iframe.contentDocument?.querySelector('#smil-protected');
      results.push({
        animationCount: rect?.children.length,
        opacity: rect ? iframe.contentWindow?.getComputedStyle(rect).opacity : null,
      });
      iframe.remove();
    }
    return results;
  }, [clipboardHtml, exportedHtml]);
  expect(consumers).toEqual([
    { animationCount: 0, opacity: '1' },
    { animationCount: 0, opacity: '1' },
  ]);
  expect(externalRequests).toEqual([]);
});

test('运动路径只加载文档内引用，切到源码再返回仍然生效', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/motion-probe.svg*', async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  const paths = `
    <path id="route-local" d="M0 0 L80 0" fill="none"/>
    <circle id="dot-local" r="2"><animateMotion dur="2s" repeatCount="indefinite"><mpath href="#route-local"/></animateMotion></circle>
    <circle id="dot-remote" r="2"><animateMotion dur="2s"><mpath href="/motion-probe.svg#p"/></animateMotion></circle>
  `;
  await openArticle(page, MARKDOWN.replace('</svg>', paths + '</svg>'));
  const local = page.locator('.vditor-ir #dot-local mpath');
  await expect(local).toHaveAttribute('href', '#route-local');
  await expect(page.locator('.vditor-ir #dot-remote mpath')).toHaveCount(0);
  await expect(page.locator('.wechat-preview-article-shell mpath')).toHaveCount(0);
  const source = page.getByRole('button', { name: '源码模式', exact: true });
  await source.click();
  await expect(page.locator('.cm-content')).toContainText('#route-local');
  await source.click();
  await expect(local).toHaveAttribute('href', '#route-local');
  await expect(page.locator('.vditor-ir #dot-remote mpath')).toHaveCount(0);
  const distance = await local.evaluate((node) => {
    const svg = node.closest('svg')!;
    const dot = node.closest('circle')!;
    svg.pauseAnimations();
    svg.setCurrentTime(0);
    const start = dot.getCTM()!.e;
    svg.setCurrentTime(1);
    return dot.getCTM()!.e - start;
  });
  expect(distance).toBeGreaterThan(20);
  expect(requests).toEqual([]);
});

for (const [name, reference, expectedId] of [
  ['href', 'href="#smil-destination"', 'smil-destination'],
  ['xlink:href', 'xlink:href="#smil-destination"', 'smil-destination'],
  ['both', 'href="#smil-preferred" xlink:href="#smil-destination"', 'smil-preferred'],
] as const) {
  test(`本地动画目标 ${name} 在预览、复制和导出中不作用于父组`, async ({ page }) => {
    const input = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="220" height="90">
  <g id="smil-origin">
    <rect width="80" height="60"/>
    <set id="smil-fade" attributeName="opacity" to="0" begin="0s" dur="20s" fill="freeze" ${reference}/>
  </g>
  <rect id="smil-destination" x="120" width="40" height="60"/>
  <rect id="smil-preferred" x="170" width="40" height="60"/>
</svg>`;
    await openArticle(page, `# 动画目标\n\n${input}\n`);
    const { clipboardHtml, exportedHtml } = await copyAndExport(page);
    const surfaces = await page.evaluate(() => ({
      ir: document.querySelector('.vditor-ir #smil-fade')!.closest('svg')!.outerHTML,
      preview: document.querySelector('.wechat-preview-article-shell svg')!.outerHTML,
    }));
    const samples: Record<string, unknown> = {};
    for (const [surface, html] of Object.entries({ original: input, ...surfaces, copy: clipboardHtml, export: exportedHtml })) {
      const isolated = await page.context().newPage();
      await isolated.setContent(html);
      samples[surface] = await isolated.evaluate(async () => {
        const svg = document.querySelector('svg') as SVGSVGElement;
        svg.pauseAnimations();
        svg.setCurrentTime(1);
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const animation = svg.querySelector('set') as SVGSetElement;
        return {
          target: animation.targetElement?.id,
          destination: getComputedStyle(svg.querySelector('#smil-destination')!).opacity,
          preferred: getComputedStyle(svg.querySelector('#smil-preferred')!).opacity,
          parent: getComputedStyle(svg.querySelector('#smil-origin')!).opacity,
        };
      });
      await isolated.close();
    }
    for (const [surface, sample] of Object.entries(samples)) {
      expect(sample, surface).toEqual({
        target: expectedId,
        destination: expectedId === 'smil-destination' ? '0' : '1',
        preferred: expectedId === 'smil-preferred' ? '0' : '1',
        parent: '1',
      });
    }
  });
}
