import { expect, test } from '@playwright/test';

const targets = [
  { label: 'jump lowercase', fragment: '#appendix', title: 'Appendix', index: 1 },
  { label: 'jump Chinese', fragment: '#%E9%99%84%E5%BD%95', title: '附录', index: 2 },
  { label: 'jump formatted', fragment: '#bold-title', title: 'Title', index: 3 },
  { label: 'jump duplicate second', fragment: '#Duplicate-', title: 'Duplicate', index: 5 },
  { label: 'jump toc index', fragment: '#toc-1', title: 'Appendix', index: 1 },
];
const filler = Array.from({ length: 35 }, (_, i) => 'Synthetic filler paragraph ' + i).join('\n\n');
const source = [
  '# Start', '',
  ...targets.map(({ label, fragment }) => '[' + label + '](' + fragment + ')\n'),
  '[missing target](#not-present)', '',
  filler, '', '## Appendix', '', filler, '', '## 附录', '', filler, '',
  '## **Bold** Title', '', filler, '', '## Duplicate', '', filler, '', '## Duplicate', '', filler,
].join('\n');

test('same-document Markdown anchors scroll the current IR document without external navigation', async ({ page }) => {
  const externalRequests: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith('http://127.0.0.1:') || url.startsWith('data:')) return route.continue();
    externalRequests.push(url);
    return route.abort();
  });
  await page.addInitScript(({ markdown }) => {
    const file = { path: '/synthetic/anchors.md', name: 'anchors.md', content: markdown, lastSavedContent: markdown,
      dirty: false, fileType: 'markdown', diskBaseline: 'utf8' };
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: false, autoUpdateCheck: false, reopenLastFile: true }));
    localStorage.setItem('folia.session.v1', JSON.stringify({
      version: 1, recentFiles: [], activeTabId: 'sample', tabs: [{
        id: 'sample', isPlaceholder: false, draftPersisted: true, editorMode: 'wysiwyg', rightPanelMode: 'none', file,
      }],
    }));
    let callback = 0;
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: () => ++callback,
        unregisterCallback() {},
        convertFileSrc: () => 'about:blank',
        async invoke(cmd: string, args: Record<string, unknown>) {
          if (cmd === 'pending_opened_paths') return [];
          if (cmd === 'plugin:event|listen') return args.handler;
          if (cmd === 'plugin:window|get_all_windows') return ['main'];
          if (cmd === 'read_opened_document') return new TextEncoder().encode(markdown).buffer;
          if (cmd.includes('opener')) sessionStorage.setItem('externalOpen', '1');
          if (cmd === 'write_opened_document') sessionStorage.setItem('sourceWrite', '1');
        },
      },
    });
  }, { markdown: source });
  await page.goto('/');
  const editor = page.locator('.vditor-ir .vditor-reset');
  await expect(editor.locator('#toc-5')).toBeAttached();
  const before = page.url();
  for (const target of targets) {
    const heading = editor.locator('#toc-' + target.index);
    await editor.evaluate(el => { el.scrollTop = 0; });
    const y0 = await heading.evaluate(el => el.getBoundingClientRect().top);
    expect(y0).toBeGreaterThan(1000);
    await editor.getByText(target.label, { exact: true }).click();
    await expect.poll(() => heading.evaluate(el => el.getBoundingClientRect().top), { timeout: 3000 }).toBeLessThan(850);
    expect(await heading.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
    await expect(heading).toContainText(target.title);
    if (target.index === 3) await expect(heading.locator('strong')).toHaveText('Bold');
  }
  await editor.evaluate(el => { el.scrollTop = 0; });
  await editor.getByText('missing target', { exact: true }).click();
  expect(await editor.evaluate(el => el.scrollTop)).toBeLessThan(30);

  // Rebuild the visual editor through the real source-mode switch after a
  // heading change. The old anchor must not remain mapped to the new title.
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText(source.replace('## Appendix', '## Renamed').replace(
    '[missing target](#not-present)', '[jump renamed](#renamed)\n\n[missing target](#not-present)',
  ));
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(editor.locator('#toc-1')).toContainText('Renamed');
  await editor.evaluate(el => { el.scrollTop = 0; });
  await editor.getByText('jump lowercase', { exact: true }).click();
  expect(await editor.evaluate(el => el.scrollTop)).toBeLessThan(30);
  await editor.getByText('jump renamed', { exact: true }).click();
  await expect.poll(() => editor.locator('#toc-1').evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(850);
  expect(page.url()).toBe(before);
  expect(externalRequests).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem('externalOpen'))).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('sourceWrite'))).toBeNull();
});
