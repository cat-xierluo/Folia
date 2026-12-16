import { expect, type Page, test } from '@playwright/test';

/**
 * 行内 marker 的折叠规则（对齐 Obsidian live preview）：
 * 光标或选区在行内格式节点内时，`**` / `*` / `~~` / `` ` `` 保持可见，
 * 用户可以直接编辑这些标记；选区离开节点后才折叠。
 *
 * 历史：ISS-204 最初要求「点击进入后 220ms 内自动折叠」，因为当时 marker
 * 会永久展开，用户误以为 Markdown 没生效。现在改为按选区判断：光标在内
 * 一直展开（可编辑），点走或移出光标立即折叠，不再依赖输入停顿定时器。
 */

const DOC_WITH_BOLD = '前文段落\n\n**应当加粗的文字**\n\n结尾\n';

async function seedOpenedDocument(page: Page, markdown: string): Promise<void> {
  await page.addInitScript((text) => {
    if (sessionStorage.getItem('iss-204-seeded')) return;
    sessionStorage.setItem('iss-204-seeded', 'true');
    localStorage.setItem('folia-settings', JSON.stringify({ reopenLastFile: true, autoSave: false }));
    localStorage.setItem('folia.session.v1', JSON.stringify({
      version: 1,
      activeTabId: 't1',
      tabs: [{
        id: 't1',
        file: {
          path: '/synthetic/iss-204.md',
          name: 'iss-204.md',
          content: text,
          lastSavedContent: text,
          dirty: false,
          fileType: 'markdown',
        },
        editorMode: 'wysiwyg',
        rightPanelMode: 'none',
        draftPersisted: true,
        isPlaceholder: false,
      }],
      recentFiles: [{ path: '/synthetic/iss-204.md', name: 'iss-204.md', openedAt: 1 }],
    }));
  }, markdown);
}

/** 可见宽度 > 0.5px 的 IR marker（即用户实际看得见的 `**`）。 */
async function visibleMarkerWidths(page: Page): Promise<number[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('.wysiwyg-editor-pane .vditor-ir .vditor-ir__marker'))
      .map((m) => (m as HTMLElement).getBoundingClientRect().width)
      .filter((w) => w > 0.5));
}

async function expandedNodeCount(page: Page): Promise<number> {
  return page.locator('.wysiwyg-editor-pane .vditor-ir__node--expand').count();
}

test.describe('行内 marker：光标在内保持展开，离开后折叠', () => {
  test('点击粗体块：marker 保持可见且加粗真实生效', async ({ page }) => {
    await seedOpenedDocument(page, DOC_WITH_BOLD);
    await page.goto('/');

    const strong = page.locator('.wysiwyg-editor-pane .vditor-ir strong').first();
    await expect(strong).toBeVisible({ timeout: 20_000 });
    await expect(strong).toHaveText('应当加粗的文字');

    // 打开文件时 marker 处于折叠态（无 --expand）。
    expect(await expandedNodeCount(page)).toBe(0);
    expect(await visibleMarkerWidths(page)).toEqual([]);

    await strong.click();
    await expect
      .poll(() => visibleMarkerWidths(page).then((widths) => widths.length), { timeout: 3_000 })
      .toBeGreaterThan(0);
    expect(await expandedNodeCount(page)).toBe(1);

    // 加粗本身必须真实生效（font-weight >= 600），marker 可见只是编辑态。
    const fontWeight = await strong.evaluate((el) => window.getComputedStyle(el).fontWeight);
    expect(Number(fontWeight)).toBeGreaterThanOrEqual(600);
  });

  test('光标停在粗体内静置：marker 持续可见', async ({ page }) => {
    await seedOpenedDocument(page, DOC_WITH_BOLD);
    await page.goto('/');

    const strong = page.locator('.wysiwyg-editor-pane .vditor-ir strong').first();
    await expect(strong).toBeVisible({ timeout: 20_000 });
    await strong.click();

    // 静置 3 秒（远超原 220ms 折叠窗口）：光标仍在节点内，marker 不应折叠。
    await page.waitForTimeout(3_000);
    expect((await visibleMarkerWidths(page)).length).toBeGreaterThan(0);
    expect(await expandedNodeCount(page)).toBe(1);
  });

  test('点击其他段落后：marker 折叠', async ({ page }) => {
    await seedOpenedDocument(page, DOC_WITH_BOLD);
    await page.goto('/');

    const strong = page.locator('.wysiwyg-editor-pane .vditor-ir strong').first();
    await expect(strong).toBeVisible({ timeout: 20_000 });
    await strong.click();
    await expect
      .poll(() => visibleMarkerWidths(page).then((widths) => widths.length), { timeout: 3_000 })
      .toBeGreaterThan(0);

    // 点到前面的普通段落：选区离开粗体节点，marker 立即折叠。
    await page.getByText('前文段落').click();
    await expect
      .poll(() => visibleMarkerWidths(page), { timeout: 3_000 })
      .toEqual([]);
    expect(await expandedNodeCount(page)).toBe(0);
  });

  test('斜体 / 删除线 / 行内代码同样适用', async ({ page }) => {
    const doc = '前文段落\n\n*斜体文字*\n\n~~删除文字~~\n\n`行内代码`\n';
    await seedOpenedDocument(page, doc);
    await page.goto('/');

    const cases: Array<{ selector: string; text: string }> = [
      { selector: '.vditor-ir em', text: '斜体文字' },
      { selector: '.vditor-ir s', text: '删除文字' },
      { selector: '.vditor-ir code', text: '行内代码' },
    ];

    await expect(page.locator('.vditor-ir em')).toBeVisible({ timeout: 20_000 });
    for (const { selector, text } of cases) {
      const target = page.locator(`.wysiwyg-editor-pane ${selector}`).first();
      await expect(target).toHaveText(text);
      await target.click();
      await expect
        .poll(() => visibleMarkerWidths(page).then((widths) => widths.length), { timeout: 3_000 })
        .toBeGreaterThan(0);

      // 点走：选区离开该节点，marker 折叠。
      await page.getByText('前文段落').click();
      await expect
        .poll(() => visibleMarkerWidths(page), { timeout: 3_000 })
        .toEqual([]);
      expect(await expandedNodeCount(page)).toBe(0);
    }
  });

  test('代码块：点进去保持源码可编辑，点走后折叠', async ({ page }) => {
    await seedOpenedDocument(page, '**前文**\n\n```js\nconst value = 1;\n```\n');
    await page.goto('/');

    const block = page.locator('.vditor-ir [data-type="code-block"]').first();
    await expect(block.locator('.vditor-ir__preview')).toBeVisible({ timeout: 20_000 });

    // 先点粗体留下一个待触发的折叠定时器，再进入代码块源码：
    // 选区落在代码块内时必须保持展开，源码可编辑。
    await page.locator('.vditor-ir strong').first().click();
    await block.locator('.vditor-ir__preview').click();
    await expect(block).toHaveClass(/vditor-ir__node--expand/);
    await page.waitForTimeout(600);
    await expect(block).toHaveClass(/vditor-ir__node--expand/);
    await expect(block.locator('.vditor-ir__marker--pre')).toBeVisible();

    // 点到其他段落：选区离开代码块，源码折叠。
    await page.locator('.vditor-ir strong').first().click();
    await expect(block).not.toHaveClass(/vditor-ir__node--expand/, { timeout: 3_000 });
  });
});
