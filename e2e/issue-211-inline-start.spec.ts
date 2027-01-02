import { expect, test, type Page } from '@playwright/test';

const editorSelector = '.wysiwyg-editor-pane .vditor-ir .vditor-reset';
const cases = [
  { kind: 'strong', marker: '**', text: '当事人：', suffix: '后续正文' },
  { kind: 'em', marker: '*', text: '《测试文档》', suffix: ' 后续正文' },
] as const;

async function openSample(page: Page, sample: typeof cases[number]) {
  const content = sample.marker + sample.text + sample.marker + sample.suffix + '\n\n第二段\n';
  await page.addInitScript((content) => {
    localStorage.setItem('folia.session.v1', JSON.stringify({
      version: 1, activeTabId: 'inline-211', recentFiles: [], tabs: [{
        id: 'inline-211', editorMode: 'wysiwyg', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false,
        file: { path: '', name: 'synthetic-inline.md', content, lastSavedContent: content, dirty: false, fileType: 'markdown' },
      }],
    }));
  }, content);
  await page.goto('/');
  const format = page.locator(editorSelector + ' ' + sample.kind).first();
  await expect(format).toHaveText(sample.text);
  return content;
}

async function placeAtHome(page: Page, kind: string) {
  await page.locator(editorSelector).evaluate((editor, kind) => {
    (editor as HTMLElement).focus();
    const format = editor.querySelector(kind)!;
    const walker = document.createTreeWalker(format, NodeFilter.SHOW_TEXT);
    let text: Node | null;
    do { text = walker.nextNode(); } while (text !== null && !text.textContent);
    if (!text) throw Error('missing visible text');
    const range = document.createRange();
    range.setStart(text, Math.min(2, text.textContent!.length));
    range.collapse(true);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, kind);
  await page.keyboard.press('Home');
  // Vditor may leave an empty text anchor when taking the undo snapshot.
  await page.waitForTimeout(450);
}

async function paragraphState(page: Page) {
  return page.locator(editorSelector).evaluate((editor) => {
    const para = editor.querySelector('p')!;
    const visible = para.cloneNode(true) as Element;
    visible.querySelectorAll('.vditor-ir__marker').forEach((marker) => marker.remove());
    const sel = document.getSelection()!;
    const range = sel.getRangeAt(0);
    const prefixRange = document.createRange();
    prefixRange.selectNodeContents(para);
    prefixRange.setEnd(sel.anchorNode!, sel.anchorOffset);
    const prefix = prefixRange.cloneContents();
    prefix.querySelectorAll('.vditor-ir__marker').forEach((marker) => marker.remove());
    const node = sel.anchorNode!;
    const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    return {
      text: visible.textContent,
      prefix: prefix.textContent,
      caretHeight: range.getClientRects()[0]?.height ?? 0,
      inMarker: Boolean(element?.closest('.vditor-ir__marker')),
    };
  });
}

async function persistedSource(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('folia.session.v1') ?? '{}').tabs?.[0]?.file.content);
}

for (const sample of cases) {
  test('#211 ' + sample.kind + ' Home followed by two Chromium composition commits retains visible order and saved Markdown', async ({ page, context }) => {
    await openSample(page, sample);
    await placeAtHome(page, sample.kind);
    const before = await paragraphState(page);
    expect.soft(before.prefix).toBe('');
    expect.soft(before.inMarker).toBe(false);
    expect.soft(before.caretHeight).toBeGreaterThan(10);
    const cdp = await context.newCDPSession(page);
    for (const [input, prefix] of [['甲', '甲'], ['乙', '甲乙']]) {
      await cdp.send('Input.imeSetComposition', { text: input, selectionStart: 1, selectionEnd: 1 });
      await cdp.send('Input.insertText', { text: input });
      const state = await paragraphState(page);
      expect.soft(state.text).toBe(prefix + sample.text + sample.suffix);
      expect.soft(state.prefix).toBe(prefix);
    }
    await page.getByRole('button', { name: '源码模式', exact: true }).focus();
    const expected = sample.marker + '甲乙' + sample.text + sample.marker + sample.suffix + '\n\n第二段\n';
    await expect.poll(() => persistedSource(page)).toBe(expected);
    await expect(page.locator(editorSelector + ' .vditor-ir__marker--bi[contenteditable="false"]')).toHaveCount(0);
    await page.getByRole('button', { name: '源码模式', exact: true }).click();
    await expect(page.locator('.cm-content')).toContainText(sample.marker + '甲乙' + sample.text + sample.marker);
  });

  test('#211 ' + sample.kind + ' Home composition cancellation retains original source and edit position', async ({ page, context }) => {
    const original = await openSample(page, sample);
    await placeAtHome(page, sample.kind);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '甲', selectionStart: 1, selectionEnd: 1 });
    await expect.poll(async () => (await paragraphState(page)).text).toBe('甲' + sample.text + sample.suffix);
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await expect.poll(async () => (await paragraphState(page)).text).toBe(sample.text + sample.suffix);
    await page.getByRole('button', { name: '源码模式', exact: true }).focus();
    await expect.poll(() => persistedSource(page)).toBe(original);
    await expect(page.locator(editorSelector + ' .vditor-ir__marker--bi[contenteditable="false"]')).toHaveCount(0);
  });

  test('#211 ' + sample.kind + ' intentional click entry and visible marker remain editable', async ({ page, context }) => {
    await openSample(page, sample);
    const paragraph = page.locator(editorSelector + ' p').first();
    const box = (await paragraph.boundingBox())!;
    await paragraph.click({ position: { x: 1, y: box.height / 2 } });
    await expect.poll(() => paragraph.locator('.vditor-ir__node--expand').count()).toBe(1);
    const marker = paragraph.locator('.vditor-ir__marker--bi').first();
    expect((await marker.boundingBox())?.width).toBeGreaterThan(0.5);
    const cdp = await context.newCDPSession(page);
    await cdp.send('Input.imeSetComposition', { text: '甲', selectionStart: 1, selectionEnd: 1 });
    await cdp.send('Input.insertText', { text: '甲' });
    await expect.poll(async () => (await paragraphState(page)).text).toBe('甲' + sample.text + sample.suffix);
    await page.getByRole('button', { name: '源码模式', exact: true }).focus();
    await expect.poll(() => persistedSource(page)).toBe(sample.marker + '甲' + sample.text + sample.marker + sample.suffix + '\n\n第二段\n');
  });
}
