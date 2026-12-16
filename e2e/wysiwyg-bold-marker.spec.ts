import { expect, type Page, test } from '@playwright/test';

/**
 * 行内 marker 的折叠规则（对齐 Obsidian live preview）：
 * 光标或选区在粗体节点内时 `**` 保持可见，可直接编辑；选区离开节点后折叠。
 *
 * 本文件覆盖「输入 / 粘贴 / 退格」路径：这些操作完成后光标落在粗体节点之外
 * （紧跟闭合 `**` 之后或后续文本中），因此 marker 折叠。每条用例先断言
 * 「选区确实在粗体节点外」，再断言 marker 折叠，避免把结果误读成「输入停顿
 * 就折叠」。光标留在节点内保持展开的行为由
 * `iss-204-ir-marker-click-collapse.spec.ts` 覆盖。
 */

async function openWysiwygEditor(page: Page) {
  await page.goto('/');
  // 欢迎页没有编辑器——先经「新建」进入 WYSIWYG（ISS-88 起 TabBar「+」
  // 只新增占位标签，从欢迎页进入编辑器要点欢迎页内的「新建」按钮）。
  await expect(page.locator('.recent-page')).toBeVisible({ timeout: 30000 });
  await page.locator('.recent-page-secondary').click();
  const editor = page.locator('.wysiwyg-editor-pane .vditor-ir .vditor-reset');
  await expect(editor).toBeVisible({ timeout: 30000 });
  await editor.click();
  await page.keyboard.press('Meta+A');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(120);
  return editor;
}

async function expectBoldVisual(page: Page, expectedInnerText: string) {
  // 强标签必须存在
  const strongLocator = page.locator('.wysiwyg-editor-pane .vditor-ir strong').first();
  await expect(strongLocator, 'expected <strong> to exist for ** wrapped text').toHaveCount(1);

  // strong 文字必须命中
  await expect(strongLocator).toHaveText(expectedInnerText);

  // strong 必须真的"加粗"（font-weight >= 600）
  const fontWeight = await strongLocator.evaluate((el) => window.getComputedStyle(el).fontWeight);
  expect(Number(fontWeight), 'expected <strong> fontWeight to indicate bold').toBeGreaterThanOrEqual(600);
}

/** 光标/选区是否仍在第一个粗体节点内。 */
async function selectionInsideBold(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const strong = document.querySelector('.wysiwyg-editor-pane .vditor-ir strong');
    const selection = window.getSelection();
    if (!strong || !selection || selection.rangeCount === 0) return false;
    const range = selection.getRangeAt(0);
    return strong.contains(range.startContainer) || strong.contains(range.endContainer);
  });
}

async function expectNoExpandedMarker(page: Page) {
  // IR 节点展开 class 必须清除
  const expandCount = await page.locator('.vditor-ir__node--expand').count();
  expect(expandCount, 'expected no IR `vditor-ir__node--expand` markers after selection leaves').toBe(0);

  // 所有 `**` marker 视觉上必须折叠为 0 宽（CSS: width:0; overflow:hidden;）
  const visibleMarkerWidth = await page.evaluate(() => {
    const markers = document.querySelectorAll(
      '.wysiwyg-editor-pane .vditor-ir .vditor-ir__marker--bi'
    );
    for (const m of Array.from(markers)) {
      const rect = (m as HTMLElement).getBoundingClientRect();
      if (rect.width > 0.5 || rect.height > 0.5) {
        return { width: rect.width, height: rect.height, text: m.textContent };
      }
    }
    return null;
  });
  expect(visibleMarkerWidth, 'expected every `**` marker to be visually collapsed (0 width/height)').toBeNull();
}

test.describe('行内 marker：输入/粘贴后光标在粗体外，marker 折叠', () => {
  test('连续逐字符输入 `**foo**`：光标落在节点外，marker 折叠，加粗可见', async ({ page }) => {
    await openWysiwygEditor(page);
    await page.keyboard.type('**foo**', { delay: 40 });
    await page.waitForTimeout(350);
    expect(await selectionInsideBold(page), 'caret should sit outside the bold node').toBe(false);
    await expectBoldVisual(page, 'foo');
    await expectNoExpandedMarker(page);
  });

  test('一次性粘贴 `**foo**`：光标落在节点外，marker 折叠，加粗可见', async ({ page }) => {
    await openWysiwygEditor(page);
    await page.keyboard.insertText('**foo**');
    await page.waitForTimeout(350);
    expect(await selectionInsideBold(page), 'caret should sit outside the bold node').toBe(false);
    await expectBoldVisual(page, 'foo');
    await expectNoExpandedMarker(page);
  });

  test('在已有文本中粘贴 `**foo**` 后继续输入：光标在节点外，marker 折叠', async ({ page }) => {
    await openWysiwygEditor(page);
    await page.keyboard.insertText('hello ');
    await page.keyboard.insertText('**foo**');
    await page.keyboard.insertText(' world');
    await page.waitForTimeout(350);
    expect(await selectionInsideBold(page), 'caret should sit outside the bold node').toBe(false);
    await expectBoldVisual(page, 'foo');
    await expectNoExpandedMarker(page);
  });

  test('退格：加空格再退格后光标仍在节点外，marker 不回弹', async ({ page }) => {
    await openWysiwygEditor(page);
    await page.keyboard.type('**foo**', { delay: 40 });
    await page.keyboard.press('Space');
    await page.waitForTimeout(350);
    await expectBoldVisual(page, 'foo');
    await expectNoExpandedMarker(page);
    await page.keyboard.press('Backspace');
    await page.waitForTimeout(350);
    expect(await selectionInsideBold(page), 'caret should stay outside the bold node').toBe(false);
    // 退格后应该仍保持加粗、不出现 marker
    await expectNoExpandedMarker(page);
    const strong = page.locator('.wysiwyg-editor-pane .vditor-ir strong').first();
    await expect(strong).toHaveText('foo');
  });

  test('失焦时立即折叠 marker，无 220ms 延迟', async ({ page }) => {
    await openWysiwygEditor(page);
    await page.keyboard.insertText('**foo**');
    // 立即失焦：blur 钩子应同步折叠
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await page.waitForTimeout(80);
    await expectNoExpandedMarker(page);
    await expectBoldVisual(page, 'foo');
  });
});
