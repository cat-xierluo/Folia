import { expect, test, type Page } from '@playwright/test';

const MARKDOWN = [
  '# 证据索引', '',
  '第一行  ', '第二行', '',
  '段落二 **金额**', '',
  '| 证据 | 金额 |', '| --- | --- |', '| 合同 | 100 |', '| 发票 | 200 |', '',
  '```text', 'if ready:', '    review()', '    archive()', '```', '',
  '结束正文',
].join('\n');

const EXPECTED = [
  '证据索引', '第一行', '第二行', '段落二 金额',
  '证据\t金额', '合同\t100', '发票\t200',
  'if ready:', '    review()', '    archive()', '结束正文',
].join('\n');

const memoryClipboard = process.env.FOLIA_E2E_CLIPBOARD === 'memory';

async function openArticle(page: Page, fallback: boolean) {
  if (!memoryClipboard) await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(({ markdown, fallback, memory }) => {
    localStorage.setItem('folia.session.v1', JSON.stringify({
      version: 1, activeTabId: 'clip', recentFiles: [], tabs: [{
        id: 'clip', editorMode: 'wysiwyg', rightPanelMode: 'wechat', draftPersisted: true, isPlaceholder: false,
        file: { path: '', name: 'synthetic-clipboard.md', content: markdown, dirty: false, lastSavedContent: markdown, fileType: 'markdown' },
      }],
    }));
    if (memory) {
      let items: ClipboardItem[] = [];
      let text = '';
      Object.defineProperty(navigator, 'clipboard', { value: {
        write: async (data: ClipboardItem[]) => {
          if (fallback) throw new Error('synthetic rich clipboard unavailable');
          items = data;
          text = await (await data[0].getType('text/plain')).text();
        },
        writeText: async (data: string) => {
          text = data;
          items = [new ClipboardItem({ 'text/plain': new Blob([data], { type: 'text/plain' }) })];
        },
        read: async () => items,
        readText: async () => text,
      } });
    } else if (fallback) {
      // Fail only the rich write; the actual virtual Chromium clipboard receives the fallback.
      Object.defineProperty(navigator.clipboard, 'write', {
        value: async () => { throw new Error('synthetic rich clipboard unavailable'); },
      });
    }
  }, { markdown: MARKDOWN, fallback, memory: memoryClipboard });
  await page.goto('/');
  const article = page.locator('.wechat-preview-article-shell');
  await expect(article.locator('table')).toBeVisible();
  await expect(article.locator('pre')).toBeVisible();
  await expect(article.locator('p').first().locator('br')).toHaveCount(1);
}

for (const fallback of [false, true]) {
  test('HTML preview plain text preserves document structure: ' + (fallback ? 'fallback' : 'rich clipboard alternative'), async ({ page }) => {
    await openArticle(page, fallback);
    const copyButton = page.getByRole('button', { name: '复制到公众号编辑器', exact: true });
    await copyButton.click();
    await expect(copyButton).toHaveClass(/\bok\b/);
    const result = await page.evaluate(async () => {
      const items = await navigator.clipboard.read({ unsanitized: ['text/html'] });
      const rich = items.find((item) => item.types.includes('text/html'));
      return {
        plain: await navigator.clipboard.readText(),
        rich: rich ? await (await rich.getType('text/html')).text() : null,
      };
    });
    expect(result.plain).toBe(EXPECTED);
    if (fallback) {
      expect(result.rich).toBeNull();
      await expect(page.getByText('已复制纯文本', { exact: true })).toBeVisible();
    } else {
      expect(result.rich).not.toBeNull();
      const structure = await page.evaluate((html) => {
        const doc = new DOMParser().parseFromString(html!, 'text/html');
        return {
          rows: doc.querySelectorAll('tr').length,
          code: doc.querySelector('pre > code')?.textContent,
          br: doc.querySelectorAll('p br').length,
        };
      }, result.rich);
      expect(structure).toEqual({ rows: 3, code: 'if ready:\n    review()\n    archive()\n', br: 1 });
      await expect(page.getByText('已复制富文本', { exact: true })).toBeVisible();
    }
  });
}
