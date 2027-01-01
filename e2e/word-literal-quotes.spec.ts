import { expect, test } from '@playwright/test';
import JSZip from 'jszip';

const source = [
  '正文 "甲方" 与 `status = \'ready\'`。', '',
  '调用 `document.getElementById("case")`。', '',
  '链接 ["协议"](https://example.invalid/party\'s-agreement)。', '',
  '数学 $f\'(x)$。', '',
  '"跨**强调**文字"。', '',
  '"前 `token \'one` 后"。', '',
  '<table><tr><td><code>value = "A"</code></td><td><pre>  status = \'ready\'</pre></td></tr></table>',
].join('\n');

const expected = [
  '正文 “甲方” 与 status = \'ready\'。',
  '调用 document.getElementById("case")。',
  '链接 “协议”。',
  "数学 f'(x)。",
  '“跨强调文字”。',
  '“前 token \'one 后”。',
  'value = "A"',
  "  status = 'ready'",
];

for (const mode of ['source', 'wysiwyg']) {
  test('Word export preserves literal quotation marks and exact hyperlink target from ' + mode, async ({ page }) => {
    let externalRequests = 0;
    await page.route('https://example.invalid/**', (route) => {
      externalRequests++;
      return route.abort();
    });
    await page.addInitScript(({ markdown, mode }) => {
      const file = { path: '/synthetic/quote.md', name: 'quote.md', content: markdown, lastSavedContent: markdown,
        dirty: false, fileType: 'markdown', diskBaseline: 'utf8' };
      localStorage.setItem('folia-settings', JSON.stringify({ autoSave: false, autoUpdateCheck: false, reopenLastFile: true }));
      localStorage.setItem('folia.session.v1', JSON.stringify({
        version: 1, recentFiles: [], activeTabId: 'a', tabs: [{
          id: 'a', isPlaceholder: false, draftPersisted: true, editorMode: mode, rightPanelMode: 'none', file,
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
            if (cmd === 'plugin:dialog|save') return '/synthetic/quote.docx';
            if (cmd === 'write_binary_export') {
              sessionStorage.setItem('wordBytes', JSON.stringify(Array.from(new Uint8Array(args as unknown as ArrayBuffer))));
            }
            if (cmd === 'write_opened_document') sessionStorage.setItem('sourceWrite', '1');
          },
        },
      });
    }, { markdown: source, mode });

    await page.goto('/');
    const editor = page.locator(mode === 'source' ? '.cm-content' : '.vditor-ir .vditor-reset');
    await expect(editor).toContainText('正文');
    await page.keyboard.press('Control+Shift+KeyE');
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('wordBytes'))).not.toBeNull();
    const bytes = await page.evaluate(() => JSON.parse(sessionStorage.getItem('wordBytes')!) as number[]);
    const zip = await JSZip.loadAsync(Uint8Array.from(bytes));
    const xml = await zip.file('word/document.xml')!.async('string');
    const relationships = await zip.file('word/_rels/document.xml.rels')!.async('string');
    const result = await page.evaluate(({ xml, relationships }) => {
      const parser = new DOMParser();
      const doc = parser.parseFromString(xml, 'application/xml');
      const rels = parser.parseFromString(relationships, 'application/xml');
      return {
        paragraphs: Array.from(doc.getElementsByTagNameNS('*', 'p'), (p) =>
          Array.from(p.getElementsByTagNameNS('*', 't'), (text) => text.textContent).join('')),
        links: Array.from(rels.getElementsByTagNameNS('*', 'Relationship'))
          .filter((r) => r.getAttribute('Type')?.endsWith('/hyperlink'))
          .map((r) => r.getAttribute('Target')),
        tables: doc.getElementsByTagNameNS('*', 'tbl').length,
      };
    }, { xml, relationships });
    expect(result.paragraphs).toEqual(expected);
    expect(result.links).toEqual(["https://example.invalid/party's-agreement"]);
    expect(result.tables).toBe(1);
    expect(externalRequests).toBe(0);
    expect(await page.evaluate(() => sessionStorage.getItem('sourceWrite'))).toBeNull();
  });
}
