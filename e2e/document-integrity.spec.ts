import { expect, test, type Page } from '@playwright/test';
import { Document, Packer, Paragraph } from 'docx';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';

// 只替代原生 IPC。实际编辑、存储、Mammoth 转换及纸张分页均在应用内执行。
async function openDocument(page: Page, content: string, options: {
  docx?: number[];
  missing?: boolean;
  untitled?: boolean;
  dirty?: boolean;
  legacyBaseline?: boolean;
  autoSave?: boolean;
  autoReloadExternalChanges?: boolean;
  defaultEncoding?: 'UTF-8' | 'GBK' | 'GB18030';
  pauseFirstAsset?: boolean;
  diskContent?: string;
  lastSavedContent?: string;
  wordPreview?: boolean;
  cancelSave?: boolean;
  failFirstWrite?: 'image' | 'text';
  editor?: 'source' | 'wysiwyg';
  pauseFirstRead?: boolean;
  pauseFirstReceipt?: boolean;
  pauseFirstWrite?: boolean;
  pauseSecondWrite?: boolean;
  sibling?: boolean;
  siblingPath?: string;
  cleanSibling?: boolean;
  backup?: { text: string; editor: 'source' | 'wysiwyg'; dirty: boolean };
  childLabel?: string;
  rejectTearOff?: boolean;
  assignedImage?: string;
} = {}) {
  await page.addInitScript(({ content, options }) => {
    const name = options.docx ? '样本.docx' : '样本.md';
    const path = options.untitled ? '' : '/synthetic/' + name;
    const label = options.childLabel ?? 'main';
    if (!options.childLabel && !sessionStorage.getItem('seeded')) {
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('folia-settings', JSON.stringify({
        autoSave: !!options.autoSave, autoReloadExternalChanges: options.autoReloadExternalChanges, defaultEncoding: options.defaultEncoding, autoUpdateCheck: false, reopenLastFile: true,
      }));
      localStorage.setItem('folia.session.v1', JSON.stringify({
        version: 1, recentFiles: [], activeTabId: 'sample',
        tabs: [{
          id: 'sample', isPlaceholder: false, draftPersisted: !options.missing,
          file: {
            path, name, content, dirty: !!options.dirty, fileType: options.docx ? 'docx' : 'markdown',
            lastSavedContent: options.lastSavedContent ?? (options.dirty ? '' : content),
            diskBaseline: options.legacyBaseline ? undefined : 'utf8',
          },
          editorMode: options.editor ?? (options.untitled && !options.dirty ? 'wysiwyg' : 'source'),
          rightPanelMode: options.wordPreview ? 'word' : 'none',
        }, ...(options.sibling ? [{
          id: 'sibling', isPlaceholder: false, draftPersisted: true,
          file: {
            path: options.siblingPath ?? '', name: '副本.md', content: '副本原文', fileType: 'markdown',
            dirty: !options.cleanSibling, lastSavedContent: options.cleanSibling ? '副本原文' : '', diskBaseline: 'utf8',
          },
          editorMode: 'source', rightPanelMode: 'none',
        }] : [])],
      }));
    }
    if (options.backup && !sessionStorage.getItem('backupSeeded')) {
      sessionStorage.setItem('backupSeeded', '1');
      const { text, editor, dirty } = options.backup;
      const original = '/synthetic/case/原稿.md';
      localStorage.setItem('folia-last-opened-file', original);
      localStorage.setItem('test-disk:' + original, '目标已修改原件');
      localStorage.setItem('folia.session.v1', JSON.stringify({
        version: 1, recentFiles: [], activeTabId: '', tabs: [],
        transferBackups: [{
          id: 'pending', isPlaceholder: false, draftPersisted: true, editorMode: editor, rightPanelMode: 'none',
          file: { path: original, name: '原稿.md', content: text, dirty, lastSavedContent: dirty ? '' : text, fileType: 'markdown' },
        }],
      }));
    }
    // 同一浏览器上下文中各个窗口的读、写和外部通知使用同一个按路径区分的文件。
    const initialPath = options.childLabel ? options.siblingPath ?? '/synthetic/副本.md' : path;
    if (options.diskContent !== undefined && localStorage.getItem('test-disk:' + initialPath) === null) {
      localStorage.setItem('test-disk:' + initialPath, options.diskContent);
    }
    const writes: unknown[] = [];
    let reads = 0;
    let callback = 0;
    const callbacks = new Map<number, (e: unknown) => void>();
    const listeners = new Map<number, string>();
    window.addEventListener('synthetic-event', (e) => {
      const event = (e as CustomEvent).detail;
      for (const [id, name] of listeners) {
        if (event.event === name) callbacks.get(id)?.({ id, ...event });
      }
    });
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label }, currentWebview: { label } },
        transformCallback: (fn: (e: unknown) => void) => {
          callbacks.set(++callback, fn);
          return callback;
        },
        unregisterCallback(id: number) { callbacks.delete(id); },
        convertFileSrc: () => 'about:blank',
        async invoke(cmd: string, args: Record<string, unknown>) {
          if (cmd === 'pending_opened_paths') return [];
          if (cmd === 'plugin:dialog|open') return path;
          if (cmd === 'plugin:event|listen') {
            listeners.set(Number(args.handler), String(args.event));
            return args.handler;
          }
          if (cmd === 'plugin:event|unlisten') listeners.delete(Number(args.eventId));
          if (cmd === 'plugin:event|emit' && args.event === 'tab:merge-back') {
            // 事件发送成功后由测试决定接收端何时收到，模拟窗口尚未监听、结束或延迟投递。
            sessionStorage.setItem('mergeRequest', JSON.stringify(args.payload));
          }
          if (cmd === 'close_tab_window') sessionStorage.setItem('childClosed', '1');
          if (cmd === 'plugin:window|get_all_windows') {
            return ['main', sessionStorage.getItem('detached')].filter(Boolean);
          }
          if (cmd === 'create_tab_window') {
            if (options.rejectTearOff) {
              sessionStorage.setItem('rejected', '1');
              throw new Error('模拟创建窗口失败');
            }
            sessionStorage.setItem('detached', String(args.label));
          }
          if (cmd === 'confirm_close') sessionStorage.setItem('closeConfirmed', '1');
          if (options.backup && (cmd === 'read_media_as_data_url' || cmd === 'read_presentation_resource')) {
            const imagePath = String(args.path).replaceAll('/./', '/');
            sessionStorage.setItem(cmd, imagePath);
            if (imagePath !== '/synthetic/case/原稿.assets/pic.png') throw new Error('图片路径不匹配');
            const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
            return cmd === 'read_media_as_data_url' ? 'data:image/png;base64,' + png
              : Uint8Array.from(atob(png), (c) => c.charCodeAt(0)).buffer;
          }
          if (cmd === 'plugin:dialog|message') sessionStorage.setItem('message', String(args.message));
          if (cmd === 'read_opened_document') {
            sessionStorage.setItem('reads', String(++reads));
            if (options.missing) throw new Error('missing');
            const bytes = options.docx ? new Uint8Array(options.docx).buffer
              : new TextEncoder().encode(localStorage.getItem('test-disk:' + args.path) ?? '').buffer;
            if (options.pauseFirstRead && reads === 1) {
              await new Promise<void>((resolve) => window.addEventListener('release-read', () => resolve(), { once: true }));
            }
            return bytes;
          }
          if (cmd === 'plugin:dialog|save') {
            sessionStorage.setItem('savePrompt', '1');
            if (String(args.defaultPath ?? (args.options as { defaultPath?: string })?.defaultPath).endsWith('.docx')) {
              return '/synthetic/一 审.docx';
            }
            return options.cancelSave ? null : '/synthetic/一 审.md';
          }
          if (cmd === 'write_binary_export') {
            const data = new Uint8Array(args as unknown as ArrayBuffer);
            sessionStorage.setItem('wordBytes', JSON.stringify(Array.from(data)));
          }
          if (cmd === 'write_opened_document' || cmd === 'write_managed_asset') {
            writes.push({ cmd, ...args });
            sessionStorage.setItem('writes', JSON.stringify(writes));
            const image = cmd === 'write_managed_asset';
            if (!image && options.pauseFirstWrite && writes.length === 1) {
              await new Promise<void>((resolve) => window.addEventListener('release-write', () => resolve(), { once: true }));
            }
            if (!image && options.pauseSecondWrite && writes.length === 2) {
              await new Promise<void>((resolve) => window.addEventListener('release-second', () => resolve(), { once: true }));
            }
            if (options.failFirstWrite === (image ? 'image' : 'text') && !sessionStorage.getItem('failed')) {
              sessionStorage.setItem('failed', '1');
              throw new Error('模拟写入失败');
            }
            if (image) {
              if (options.pauseFirstAsset && writes.length === 1) {
                await new Promise<void>((resolve) => window.addEventListener('release-asset', () => resolve(), { once: true }));
              }
              return options.assignedImage ?? 'exhibit.png';
            }
            localStorage.setItem('test-disk:' + args.path, String(args.content));
            sessionStorage.setItem('lastWrite', String(args.content));
            if (options.pauseFirstReceipt && writes.length === 1 && !sessionStorage.getItem('pausedReceipt')) {
              // 内容已落盘，只延迟回执，以便外部程序在此期间继续写入。
              sessionStorage.setItem('pausedReceipt', '1');
              await new Promise<void>((resolve) => window.addEventListener('release-receipt', () => resolve(), { once: true }));
            }
          }
        },
      },
    });
  }, { content, options });
  await page.goto(options.childLabel ? '/?mode=tab-window&label=' + options.childLabel + '&tabIds=sibling' : '/');
}

// 同时覆盖 Vite 开发入口与发布构建的分包。只拦截指定面板，不依赖打包哈希。
async function blockPane(page: Page, name: string) {
  let offline = true;
  let attempts = 0;
  await page.route(new RegExp('/' + name + '(?:-[\\w-]+\\.js|\\.tsx)(?:\\?.*)?$'), (route) => {
    attempts++;
    return offline ? route.abort('failed') : route.continue();
  });
  return { attempts: () => attempts, recover: () => { offline = false; } };
}

test('面板隔离：预览加载失败不影响正文编辑，恢复后在原页重试', async ({ page }) => {
  const word = await blockPane(page, 'WordPaperPreviewPane');
  await openDocument(page, '原稿', { sibling: true, cleanSibling: true });
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('原稿');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补充');
  await page.getByRole('button', { name: 'Word 预览' }).click();
  const alert = page.locator('.pane-error');
  await expect(alert).toBeVisible();
  expect(word.attempts()).toBeGreaterThan(0);
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await expect(editor).toHaveText('原稿补充');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('再改');
  await expect(editor).toHaveText('原稿补充再改');
  const node = await editor.elementHandle();
  const attempts = word.attempts();
  word.recover();
  await alert.getByRole('button', { name: '重试' }).click();
  await expect(page.locator('.word-paper').first()).toContainText('原稿补充再改');
  expect(word.attempts()).toBeGreaterThan(attempts);
  expect(await node!.evaluate((el) => el.isConnected)).toBe(true);
  await expect(alert).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('面板隔离：源码加载持续失败可返回、切换标签，重新进入可恢复', async ({ page }) => {
  const source = await blockPane(page, 'EditorPane');
  await openDocument(page, '证据', { editor: 'wysiwyg', sibling: true, cleanSibling: true });
  const live = page.locator('.vditor-ir .vditor-reset');
  await expect(live).toContainText('证据');
  await live.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补正');
  await page.keyboard.press('Control+Alt+s');
  const alert = page.locator('.pane-error');
  await expect(alert).toBeVisible();
  const count = source.attempts();
  expect(count).toBeGreaterThan(0);
  await alert.getByRole('button', { name: '重试' }).click();
  await expect.poll(source.attempts).toBeGreaterThan(count);
  await expect(alert).toBeVisible();
  await alert.getByRole('button', { name: '返回所见即所得' }).click();
  await expect(live).toContainText('证据补正');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(alert).toBeVisible();
  source.recover();
  await page.locator('.tabbar-tab').nth(1).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  await page.locator('.tabbar-tab').first().click();
  await expect(page.locator('.cm-content')).toContainText('证据补正');
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

for (const entry of ['Meta+n', 'Control+n', '欢迎页']) {
  test('新建草稿放弃后回到发起标签：' + entry, async ({ page }) => {
    await openDocument(page, '原稿', { sibling: true, cleanSibling: true, siblingPath: '/synthetic/B.md' });
    const editor = page.locator('.cm-content');
    await expect(editor).toHaveText('原稿');
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('保留');
    if (entry === '欢迎页') {
      await page.locator('.tabbar-new').click();
      await page.locator('.recent-page-secondary').click();
    } else {
      await page.keyboard.press(entry);
    }
    await expect(page.locator('.tabbar-tab')).toHaveCount(3);
    await expect(page.locator('.recent-page')).toHaveCount(0);
    const live = page.locator('.vditor-ir .vditor-reset');
    await expect(live).toBeFocused();
    await page.keyboard.insertText('临时稿');
    await page.keyboard.press('Control+w');
    const dialog = page.locator('.confirm-close-dialog');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Control+n');
    await expect(page.locator('.tabbar-tab')).toHaveCount(3);
    await dialog.getByRole('button', { name: '取消' }).click();
    await expect(live).toContainText('临时稿');
    await page.keyboard.press('Control+w');
    await dialog.getByRole('button', { name: '不保存' }).click();
    await expect(page.locator('.tabbar-tab')).toHaveCount(2);
    await expect(page.locator('.tabbar-tab').first()).toHaveAttribute('aria-selected', 'true');
    await expect(editor).toHaveText('原稿保留');
    expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
  });
}

test('快捷新建会接收所见即所得最后输入，忽略组合输入、长按和修饰键变体', async ({ page }) => {
  await openDocument(page, '证据', { editor: 'wysiwyg' });
  const live = page.locator('.vditor-ir .vditor-reset');
  await expect(live).toContainText('证据');
  await live.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补正');
  await page.keyboard.press('Control+n');
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await page.evaluate(() => {
    for (const extra of [{ isComposing: true }, { repeat: true }, { shiftKey: true }, { altKey: true }]) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', ctrlKey: true, ...extra }));
    }
  });
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await page.locator('.tabbar-tab').first().click();
  await expect(live).toContainText('证据补正');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
});

test('快捷新建的草稿保存再关闭时写入一次，并按普通文档选择标签', async ({ page }) => {
  await openDocument(page, '原稿', { sibling: true, cleanSibling: true, siblingPath: '/synthetic/B.md' });
  await expect(page.locator('.cm-content')).toHaveText('原稿');
  await page.keyboard.press('Meta+n');
  const draft = page.locator('.vditor-ir .vditor-reset');
  await draft.click();
  await page.keyboard.insertText('应保存的草稿');
  await page.keyboard.press('Control+w');
  await page.locator('.confirm-close-dialog').getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await expect(page.locator('.tabbar-tab').nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  const writes = await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes') ?? '[]'));
  expect(writes).toHaveLength(1);
  expect(writes[0].content.trim()).toBe('应保存的草稿');
});

test('快捷新建在设置中不触发，关闭空草稿时保留来源标签后续的修改', async ({ page }) => {
  await openDocument(page, '原稿', { sibling: true, cleanSibling: true, siblingPath: '/synthetic/B.md' });
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('原稿');
  await page.getByRole('button', { name: '设置' }).click();
  await expect(page.locator('.settings-overlay')).toBeVisible();
  await page.keyboard.press('Control+n');
  const tabs = page.locator('.tabbar-tab');
  await expect(tabs).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-overlay')).toHaveCount(0);
  await page.keyboard.press('Control+n');
  await expect(tabs).toHaveCount(3);
  await tabs.first().click();
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('新内容');
  await tabs.last().click();
  await expect(page.locator('.vditor-ir .vditor-reset')).toBeVisible();
  await tabs.last().getByRole('button').click();
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await expect(editor).toHaveText('原稿新内容');
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('面板隔离：所见即所得加载失败仍可在源码编辑同一草稿，关闭异常预览保留修改', async ({ page }) => {
  const visual = await blockPane(page, 'WysiwygEditorPane');
  const word = await blockPane(page, 'WordPaperPreviewPane');
  await openDocument(page, '需要保留的草稿', { untitled: true, dirty: true, editor: 'wysiwyg' });
  const alert = page.locator('.pane-error');
  await alert.getByRole('button', { name: '切换到源码模式' }).click();
  expect(visual.attempts()).toBeGreaterThan(0);
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('需要保留的草稿');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('续写');
  await page.getByRole('button', { name: 'Word 预览' }).click();
  await alert.getByRole('button', { name: '关闭预览' }).click();
  expect(word.attempts()).toBeGreaterThan(0);
  await expect(alert).toHaveCount(0);
  await expect(editor).toHaveText('需要保留的草稿续写');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

for (const action of ['重试', '切换到源码模式']) {
  test('面板隔离：编辑器自身在输入后立即抛错，' + action + '保留最后输入', async ({ page }) => {
    // 代理仍执行原始 Vditor。测试在捕获阶段拦住这次 input，让 Vditor 的
    // 回调尚未上报，同时触发一次保持到错误边界接管的渲染故障。
    await page.route(/\/WysiwygEditorPane(?:-[\w-]+\.js|\.tsx)(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has('original')) return route.continue();
      url.searchParams.set('original', '1');
      await route.fulfill({
        contentType: 'text/javascript',
        body: `import { WysiwygEditorPane as Original } from ${JSON.stringify(url.href)};
          export function WysiwygEditorPane(props) {
            if (document.body.hasAttribute('data-fail-editor')) throw Error('synthetic render fault');
            return Original(props);
          }`,
      });
    });
    await openDocument(page, '甲稿', { editor: 'wysiwyg', sibling: true, cleanSibling: true, siblingPath: '/synthetic/B.md' });
    const editor = page.locator('.vditor-ir .vditor-reset');
    await expect(editor).toContainText('甲稿');
    await editor.locator('p').first().click();
    await page.keyboard.press('End');
    await page.locator('.wysiwyg-editor-host').evaluate((node) => {
      node.addEventListener('input', (event) => {
        event.stopPropagation();
        document.body.setAttribute('data-fail-editor', '');
        window.dispatchEvent(new Event('folia-settings-changed'));
      }, { once: true, capture: true });
    });
    await page.keyboard.insertText('最后输入');
    const failure = page.locator('.pane-error');
    await expect(failure).toBeVisible();
    await page.evaluate(() => document.body.removeAttribute('data-fail-editor'));
    await failure.getByRole('button', { name: action }).click();
    await expect(action === '重试' ? editor : page.locator('.cm-content')).toContainText('甲稿最后输入');
    await expect(page.locator('.tabbar-tab--active [data-dirty]')).toHaveCount(1);
    await page.locator('.tabbar-tab').nth(1).click();
    await expect(page.locator('.cm-content')).toHaveText('副本原文');
    await expect(page.locator('.tabbar-tab--active [data-dirty]')).toHaveCount(0);
    expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
  });
}

test('面板隔离：表格原貌加载失败可用 Esc 退出，恢复后仍能查看表格', async ({ page }) => {
  const viewer = await blockPane(page, 'HtmlTableViewerOverlay');
  await openDocument(page, '<table><tr><th colspan="2">证据</th></tr><tr><td>甲</td><td>乙</td></tr></table>', { editor: 'wysiwyg' });
  const table = page.locator('.wysiwyg-editor-pane table[data-folia-locked="table"]');
  const view = page.getByRole('button', { name: '查看表格原貌' });
  await table.hover();
  await view.click();
  const alert = page.getByRole('alertdialog');
  await expect(alert.getByRole('button', { name: '关闭' })).toBeFocused();
  await page.keyboard.press('Control+n');
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  const retry = alert.getByRole('button', { name: '重试' });
  await page.keyboard.press('Tab');
  await expect(retry).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(alert.getByRole('button', { name: '关闭' })).toBeFocused();
  await page.locator('.tabbar-new').focus();
  await expect(retry).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(alert).toHaveCount(0);
  await expect(table).toContainText('证据');
  viewer.recover();
  await table.hover();
  await view.click();
  await expect(page.getByRole('dialog', { name: '查看表格原貌' })).toContainText('甲');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

// 哈希分包和独立样式只存在于生产构建，开发入口直接跳过这两项。
async function hasProductionManifest(page: Page) {
  const response = await page.request.get('./build-manifest.json');
  // 开发服务器会把未知路径回退到 index.html，须按内容类型判断。
  if (!response.ok()) return false;
  // 开发服务器会把未知路径回退到 index.html，按能否解析为 JSON 判断。
  return response.json().then((value: unknown) => !!value && typeof value === 'object', () => false);
}

test('恢复生产分包：源码静态依赖失败时提示重新载入，载入后保留草稿', async ({ page }) => {
  test.skip(!(await hasProductionManifest(page)), '仅生产构建适用');
  const vendor = await blockPane(page, 'editor-ui-vendor');
  await openDocument(page, '待验证源码', { dirty: true });
  const alert = page.locator('.pane-error');
  await expect(alert).toBeVisible();
  expect(vendor.attempts()).toBeGreaterThan(0);
  vendor.recover();
  await alert.getByRole('button', { name: '重试' }).click();
  const reload = alert.getByRole('button', { name: '重新载入窗口' });
  await expect(reload).toBeVisible();
  await expect(page.locator('.cm-content')).toHaveCount(0);
  await reload.click();
  await expect(page.locator('.cm-content')).toHaveText('待验证源码');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('恢复生产分包：DOCX 样式再次加载后才显示预览', async ({ page }) => {
  test.skip(!(await hasProductionManifest(page)), '仅生产构建适用');
  let offline = true;
  let attempts = 0;
  await page.route(/\/DocxPreviewPane-[\w-]+\.css(?:\?.*)?$/, (route) => {
    attempts++;
    return offline ? route.abort('failed') : route.continue();
  });
  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('待恢复排版')] }] }));
  await openDocument(page, '', { docx: Array.from(docx) });
  const alert = page.locator('.pane-error');
  await expect(alert).toBeVisible();
  const count = attempts;
  expect(count).toBeGreaterThan(0);
  offline = false;
  await alert.getByRole('button', { name: '重试' }).click();
  const body = page.locator('.docx-preview-area .preview-content');
  await expect(body).toContainText('待恢复排版');
  await expect(body).toHaveCSS('padding-left', '40px');
  expect(attempts).toBeGreaterThan(count);
});

test('恢复生产分包：重试时读不到构建清单也提供重新载入', async ({ page }) => {
  test.skip(!(await hasProductionManifest(page)), '仅生产构建适用');
  let manifestMissing = true;
  await page.route('**/build-manifest.json', (route) => manifestMissing ? route.fulfill({ status: 404, body: '' }) : route.continue());
  const source = await blockPane(page, 'EditorPane');
  await openDocument(page, '清单缺失时保留');
  const alert = page.locator('.pane-error');
  await expect(alert).toBeVisible();
  source.recover();
  await alert.getByRole('button', { name: '重试' }).click();
  await expect(alert.getByRole('button', { name: '重新载入窗口' })).toBeVisible();
  await expect(page.locator('.pane-error')).toHaveCount(1);
  manifestMissing = false;
  await alert.getByRole('button', { name: '重试' }).click();
  await expect(page.locator('.cm-content')).toHaveText('清单缺失时保留');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

test('旧本地视频和相对路径音频经过受控读取，在编辑器中可解码且不改写源码', async ({ page }) => {
  const legacy = 'asset://localhost/' + encodeURIComponent('/synthetic/clip.webm');
  const markdown = '<video controls src="' + legacy + '"></video>\n\n<audio controls src="./silence.wav"></audio>';
  // Two uniform black frames, no audio track. The companion WAV is silent PCM.
  const video = Array.from(Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIMEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggH27AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAeQAAAAAAABZUrmvXrgEAAAAAAABO14EBc8WI0vTl/7jZbr6cgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QL68IA4JCwgSC6gSCagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WI0vTl/7jZbr5nyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuNDAwMDAwMDAwAB9DtnXA54EAo6SBAACAMAIAnQEqIAAgAABHCIWFiIWEiAICAAeQ88nA/v+rUICjlYEAyACxAQAFEKwAGAAYWC/0AAhwABxTu2uRu4+zgQC3iveBAfGCAbHwgQM=', 'base64'));
  const audio = Array.from(readFileSync(new URL('../src/services/__fixtures__/media-241/silence.wav', import.meta.url)));
  await openDocument(page, markdown);
  await expect(page.locator('.cm-content')).toContainText('silence.wav');
  await page.evaluate(({ video, audio }) => {
    const native = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> }
    }).__TAURI_INTERNALS__;
    const original = native.invoke.bind(native);
    native.invoke = async (cmd, args) => {
      if (cmd === 'read_presentation_resource' && args.mediaOnly === true) {
        if (args.path === '/synthetic/clip.webm') return Uint8Array.from(video).buffer;
        if (args.path === '/synthetic/silence.wav') return Uint8Array.from(audio).buffer;
      }
      return original(cmd, args);
    };
  }, { video, audio });
  await page.getByRole('button', { name: '源码模式' }).click();
  const videoElement = page.locator('.vditor-ir video').first();
  const audioElement = page.locator('.vditor-ir audio').first();
  await expect(videoElement).toHaveAttribute('src', /^data:video\/webm;base64,/);
  await expect(audioElement).toHaveAttribute('src', /^data:audio\/wav;base64,/);
  for (const media of [videoElement, audioElement]) {
    await expect.poll(() => media.evaluate((element: HTMLMediaElement) => element.readyState)).toBeGreaterThanOrEqual(1);
  }
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(page.locator('.cm-content')).toContainText(legacy);
  await expect(page.locator('.cm-content')).toContainText('./silence.wav');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('超过单标签阈值的未命名草稿在重新载入后保留正文与未保存状态', async ({ page }) => {
  const content = '草稿开头\n' + '法律文档段落\n'.repeat(40000) + '草稿末尾';
  await openDocument(page, content, { untitled: true, dirty: true });
  await expect(page.locator('.cm-content')).toContainText('草稿开头');
  await page.reload();
  await expect(page.locator('.cm-content')).toContainText('草稿开头');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('folia.session.v1')!).tabs[0].file.content ===
    '草稿开头\n' + '法律文档段落\n'.repeat(40000) + '草稿末尾')).toBe(true);
});

test('旧版 DOCX 标签恢复后实际转换并显示正文，再次启动仍能重读', async ({ page }) => {
  const docx = await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph('复核文书第十二条')] }] }));
  await openDocument(page, '', { docx: Array.from(docx) });
  for (let i = 0; i < 2; i++) {
    await expect(page.locator('.docx-preview-area .preview-content')).toContainText('复核文书第十二条');
    await expect(page.locator('.status-notice')).toHaveCount(0);
    if (i === 0) await page.reload();
  }
  expect(await page.evaluate(() => localStorage.getItem('folia.session.v1'))).not.toContain('复核文书第十二条');
});

test('文件重读失败停止重试，快捷键和关闭确认都不能用空占位覆盖原文件', async ({ page }) => {
  await openDocument(page, '', { missing: true, dirty: true });
  await expect(page.locator('.status-notice')).toContainText('文件已丢失');
  const reads = await page.evaluate(() => sessionStorage.getItem('reads'));
  expect(Number(reads)).toBeGreaterThan(0);
  await page.keyboard.press('Control+s');
  await page.locator('.tabbar-close').click();
  await page.locator('.confirm-close-dialog .primary-action-button').click();
  await expect(page.locator('.confirm-close-dialog')).toHaveCount(0);
  await expect(page.locator('.status-notice')).toContainText('文件已丢失');
  await expect(page.getByRole('button', { name: '保存当前文件' })).toBeDisabled();
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe(reads);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('跨行表格按行组分页，超界跨度后仍保留表尾及后文', async ({ page }) => {
  const content = [
    '证据清单', '',
    '<table><tbody><tr><td rowspan="0">甲组</td><td>合同</td></tr><tr><td>附件</td></tr></tbody>' +
    '<tbody><tr><td rowspan="7">乙组</td><td>收据</td></tr></tbody></table>',
    '', '表格之后仍有正文。',
  ].join('\n');
  await openDocument(page, content, { wordPreview: true });
  const pages = page.locator('.word-preview-pages');
  await expect(pages).toContainText('表格之后仍有正文');
  await expect(pages.locator('tbody')).toHaveCount(2);
  await expect(pages.locator('tr')).toHaveText(['甲组合同', '附件', '乙组收据']);
  const aligned = await pages.locator('td').evaluateAll((cells) => {
    const [a, b, c, d] = cells.map((cell) => cell.getBoundingClientRect());
    return Math.abs(a.left - d.left) < 1 && Math.abs(b.left - c.left) < 1 && a.height > b.height;
  });
  expect(aligned).toBe(true);
});

async function pasteImage(page: Page) {
  const editor = page.locator('.vditor-ir .vditor-reset');
  await expect(editor).toContainText('插图案例');
  await editor.click();
  await page.keyboard.press('End');
  await page.locator('.wysiwyg-editor-host').evaluate((host) => {
    const data = new DataTransfer();
    const canvas = document.createElement('canvas');
    const bytes = Uint8Array.from(atob(canvas.toDataURL().split(',')[1]), (c) => c.charCodeAt(0));
    data.items.add(new File([bytes], 'exhibit.png', { type: 'image/png' }));
    host.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole('tab', { selected: true }).locator('[data-dirty]')).toHaveCount(1);
}

test('未命名文档首次保存先写图片，正文只写一次且使用选定目录', async ({ page }) => {
  await openDocument(page, '插图案例', { untitled: true });
  await pasteImage(page);
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect(page.locator('.tabbar-tab')).toContainText('一 审.md');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
  const writes = await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes') ?? '[]'));
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatchObject({ cmd: 'write_managed_asset', assetRelativePath: '一 审.assets/exhibit.png' });
  expect(writes[1]).toMatchObject({ cmd: 'write_opened_document', path: '/synthetic/一 审.md' });
  expect(writes[1].content).toContain('./一%20审.assets/exhibit.png');
  expect(writes[1].content).not.toMatch(/blob:|待落盘/);
});

test('源码模式切换标签后，撤销不能把另一篇文档的内容带进来', async ({ page }) => {
  await openDocument(page, '第一篇的私有正文', { sibling: true });
  await expect(page.locator('.cm-content')).toContainText('第一篇的私有正文');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('甲改动');
  await page.locator('.tabbar-tab').last().click();
  await expect(page.locator('.cm-content')).toContainText('副本原文');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('改动');
  await expect(page.locator('.cm-content')).toHaveText('副本原文改动');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  await page.locator('.tabbar-tab').first().click();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文甲改动');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文');
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文甲改动');
  await page.locator('.tabbar-tab').last().click();
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文改动');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  await page.locator('.tabbar-tab').first().click();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文甲改动');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('folia.session.v1'))).toContain('第一篇的私有正文甲改动');
  await page.reload();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文甲改动');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('第一篇的私有正文甲改动');
});

function diskText(page: Page, path = '/synthetic/样本.md') {
  return page.evaluate((path) => localStorage.getItem('test-disk:' + path), path);
}

async function externalEdit(page: Page, path: string, content = '磁盘新内容') {
  await page.evaluate(({ path, content }) => {
    localStorage.setItem('test-disk:' + path, content);
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'watch:changed', payload: { path, kind: 'modify' } },
    }));
  }, { path, content });
}

async function expectAutoSaveBlocked(page: Page) {
  const reload = page.getByRole('button', { name: '放弃本地并重载' });
  await expect(reload).toBeVisible();
  // 跨过 800ms 自动保存周期，再检查实际 IPC 调用，不能只看提示。
  await page.waitForTimeout(1100);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
  await expect(page.locator('.tabbar-tab--active [data-dirty]')).toHaveCount(1);
}

test('验收：普通新打开文档手动重新载入编码不匹配文件后继续编辑应保护原件', async ({ page }) => {
  await openDocument(page, '第一份', { autoSave: true, diskContent: '原稿' });
  await expect(page.locator('.cm-content')).toHaveText('第一份');
  await page.getByRole('button', { name: '打开文件', exact: true }).click();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await page.getByRole('button', { name: '源码模式' }).click();
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('原稿');
  await expect.poll(() => page.evaluate(() => {
    const session = JSON.parse(localStorage.getItem('folia.session.v1')!);
    return session.tabs.find((tab: { id: string }) => tab.id === session.activeTabId)?.autoSaveGuard ?? null;
  })).toBeNull();
  await page.evaluate(() => {
    const native = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> }
    }).__TAURI_INTERNALS__;
    const original = native.invoke.bind(native);
    native.invoke = async (cmd, args) => {
      if (cmd === 'read_opened_document' && args.path === '/synthetic/样本.md') {
        return Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]).buffer;
      }
      return original(cmd, args);
    };
  });
  await page.locator('.tabbar-tab[aria-selected="true"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: '重新载入' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('message'))).toContain('编码');
  await expect(editor).toHaveText('原稿');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('本地补充');
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('外部文件变成当前编码无法解码的字节时保留原稿并阻止自动保存', async ({ page }) => {
  await openDocument(page, '原稿', { autoSave: true, diskContent: '原稿' });
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('原稿');
  const path = '/synthetic/样本.md';
  await page.evaluate((path) => {
    const native = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> }
    }).__TAURI_INTERNALS__;
    const originalInvoke = native.invoke.bind(native);
    native.invoke = async (cmd, args) => {
      if (cmd === 'read_opened_document' && args.path === path) {
        sessionStorage.setItem('binaryRead', '1');
        // Ordinary valid GBK bytes for 中文, invalid under the selected UTF-8.
        return Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]).buffer;
      }
      return originalInvoke(cmd, args);
    };
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'watch:changed', payload: { path, kind: 'modify' } },
    }));
  }, path);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('binaryRead'))).toBe('1');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('message'))).toContain('编码');
  await expect(editor).toHaveText('原稿');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('保留修改');
  await expectAutoSaveBlocked(page);
  await expect(editor).toHaveText('原稿保留修改');

  // Choose the correct encoding through the actual settings UI, then
  // explicitly discard the local draft and reload the original file.
  await page.getByRole('button', { name: '设置' }).click();
  await page.locator('.settings-row').filter({ hasText: '默认编码' }).locator('select').selectOption('GBK');
  await page.keyboard.press('Escape');
  await expect(page.locator('.settings-modal')).toHaveCount(0);
  await page.getByRole('button', { name: '放弃本地并重载' }).click();
  await expect(editor).toHaveText('中文');
  await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('同路径重复打开时干净标签重读，第二个标签的未保存稿阻止自动保存', async ({ page }) => {
  await openDocument(page, '原稿', { autoSave: true, diskContent: '原稿' });
  await expect(page.locator('.cm-content')).toHaveText('原稿');
  await page.getByRole('button', { name: '打开文件', exact: true }).click();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(page.locator('.cm-content')).toHaveText('原稿');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('新增');
  await externalEdit(page, '/synthetic/样本.md');
  await expectAutoSaveBlocked(page);
  await expect(page.locator('.cm-content')).toHaveText('原稿新增');
  await page.locator('.tabbar-tab').first().click();
  await expect(page.locator('.cm-content')).toHaveText('磁盘新内容');
  await page.locator('.tabbar-tab').last().click();
  await page.getByRole('button', { name: '放弃本地并重载' }).click();
  await expect(page.locator('.cm-content')).toHaveText('磁盘新内容');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

for (const mode of ['新窗口', '会话恢复', '子窗口回收']) {
  test(`外部冲突随标签进入${mode}，明确保存后才恢复自动保存`, async ({ page, context }) => {
    const path = '/synthetic/副本.md';
    await openDocument(page, '主标签', { sibling: true, siblingPath: path, autoSave: true });
    await expect(page.locator('.cm-content')).toHaveText('主标签');
    await externalEdit(page, path);
    await page.locator('.tabbar-tab').last().click();
    await expect(page.getByRole('button', { name: '放弃本地并重载' })).toBeVisible();

    let target = page;
    if (mode !== '会话恢复') {
      await page.getByRole('button', { name: '忽略', exact: true }).click();
      await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
      await dragOut(page);
      await expect(page.locator('.tabbar-tab')).toHaveCount(1);
      const childLabel = await detachedLabel(page);
      target = await context.newPage();
      await openDocument(target, '', { childLabel, diskContent: '磁盘新内容' });
      if (mode === '子窗口回收') {
        await expectAutoSaveBlocked(target);
        await target.evaluate(() => window.dispatchEvent(new Event('pagehide')));
        await target.close();
        await page.evaluate((label) => {
          sessionStorage.removeItem('detached');
          window.dispatchEvent(new CustomEvent('synthetic-event', {
            detail: { event: 'window:closed', payload: { label, remainingTabIds: ['sibling'] } },
          }));
        }, childLabel);
        target = page;
      }
    } else {
      await page.reload();
    }
    await expect(target.locator('.cm-content')).toHaveText('副本原文');
    await expectAutoSaveBlocked(target);
    // 已知冲突必须直接随会话移交，不能靠启动后再次读盘偶然找回。
    expect(await target.evaluate(() => sessionStorage.getItem('reads'))).toBeNull();
    await target.getByRole('button', { name: '保存当前文件' }).click();
    await expect.poll(() => diskText(target, path)).toBe('副本原文');
    await expect(target.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
    await target.locator('.cm-content').click();
    await target.keyboard.press('End');
    await target.keyboard.insertText('再编辑');
    await expect.poll(() => diskText(target, path)).toBe('副本原文再编辑');
  });
}

for (const autoReloadExternalChanges of [true, false]) {
  test(`普通新打开标签自动保存前核对未通知的外部修改（自动重载=${autoReloadExternalChanges}）`, async ({ page }) => {
    await openDocument(page, '第一份', { autoSave: true, autoReloadExternalChanges, diskContent: '原稿' });
    await expect(page.locator('.cm-content')).toHaveText('第一份');
    await page.getByRole('button', { name: '打开文件', exact: true }).click();
    await expect(page.locator('.tabbar-tab')).toHaveCount(2);
    await page.getByRole('button', { name: '源码模式' }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toHaveText('原稿');
    await expect.poll(() => page.evaluate(() => {
      const session = JSON.parse(localStorage.getItem('folia.session.v1')!);
      return session.tabs.find((tab: { id: string }) => tab.id === session.activeTabId)?.autoSaveGuard ?? null;
    })).toBeNull();

    // A normal external program changes the disk copy without a delivered
    // watcher event (also relevant with automatic reload disabled).
    await page.evaluate(() => localStorage.setItem('test-disk:/synthetic/样本.md', '外部新稿'));
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('本地补充');
    await page.waitForTimeout(1250);
    expect(await diskText(page)).toBe('外部新稿');
    expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
    await expect(editor).toHaveText('原稿本地补充');
    await expectAutoSaveBlocked(page);

    // Explicit user Save continues to mean deliberate overwrite, not autosave.
    await page.keyboard.press('Control+s');
    await expect.poll(() => diskText(page)).toBe('原稿本地补充');
    await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
  });
}

test('普通新打开标签的磁盘基线未变时自动保存仍正常写入', async ({ page }) => {
  await openDocument(page, '第一份', { autoSave: true, diskContent: '原稿' });
  await expect(page.locator('.cm-content')).toHaveText('第一份');
  await page.getByRole('button', { name: '打开文件', exact: true }).click();
  await page.getByRole('button', { name: '源码模式' }).click();
  const editor = page.locator('.cm-content');
  await expect(editor).toHaveText('原稿');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('正常修改');
  await expect.poll(() => diskText(page)).toBe('原稿正常修改');
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('2');
  await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
});

test('冲突后撤销到保存基线，再次修改通知不能自动放弃当前内容', async ({ page }) => {
  await openDocument(page, '基线', { autoSave: true, diskContent: '基线' });
  const editor = page.locator('.cm-content');
  const path = '/synthetic/样本.md';
  await expect(editor).toHaveText('基线');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补充');
  await externalEdit(page, path, '外部第一次');
  await expect(page.getByRole('button', { name: '放弃本地并重载' })).toBeVisible();
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(editor).toHaveText('基线');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
  await externalEdit(page, path, '外部第二次');
  // 等待超过自动重读防抖时间，再做下一次编辑。
  await page.waitForTimeout(300);
  await expect(editor).toHaveText('基线');
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBeNull();
  await editor.click();
  await page.keyboard.insertText('继续编辑');
  await expectAutoSaveBlocked(page);
});

test('关闭启动恢复也要从异常退出的窗口收回未裁决的干净冲突', async ({ page }) => {
  await openDocument(page, '不需要重开');
  await expect(page.locator('.cm-content')).toHaveText('不需要重开');
  await page.evaluate(() => {
    localStorage.setItem('folia-settings', JSON.stringify({ reopenLastFile: false, autoSave: true, autoUpdateCheck: false }));
    localStorage.setItem('folia.session.v1.window.tab-window-orphan', JSON.stringify({
      version: 1, recentFiles: [], activeTabId: 'orphan',
      tabs: [{
        id: 'orphan', draftPersisted: true, isPlaceholder: false, autoSaveGuard: 'dismissed',
        file: {
          path: '/synthetic/失联.md', name: '失联.md', content: '保留的版本',
          dirty: false, lastSavedContent: '保留的版本', fileType: 'markdown',
        },
        editorMode: 'source', rightPanelMode: 'none',
      }],
    }));
  });
  await page.reload();
  await expect(page.locator('.cm-content')).toHaveText('保留的版本');
  await expect(page.getByRole('button', { name: '放弃本地并重载' })).toBeVisible();
  await page.locator('.cm-content').click();
  await page.keyboard.insertText('再编辑');
  await expectAutoSaveBlocked(page);
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBeNull();
});

test('干净标签移交间隙漏掉通知，接管后的首次编辑不能覆盖磁盘', async ({ page, context }) => {
  await openDocument(page, '主窗口', {
    sibling: true, siblingPath: '/synthetic/副本.md', cleanSibling: true, autoSave: true,
  });
  await expect(page.locator('.cm-content')).toHaveText('主窗口');
  await dragOut(page);
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  const childLabel = await detachedLabel(page);
  const child = await context.newPage();
  await openDocument(child, '', { childLabel, diskContent: '在交接时被改过' });
  const editor = child.locator('.cm-content');
  await expect(editor).toHaveText('副本原文');
  await editor.click();
  await child.keyboard.press('End');
  await child.keyboard.insertText('修改');
  await expectAutoSaveBlocked(child);
  await expect(editor).toHaveText('副本原文修改');
  expect(await child.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
});

test('手动重载时有更新的通知，保留原稿和提示，重试才能采用最新内容', async ({ page }) => {
  await openDocument(page, '本地', { dirty: true, pauseFirstRead: true });
  await expect(page.locator('.cm-content')).toHaveText('本地');
  const path = '/synthetic/样本.md';
  await externalEdit(page, path, '旧磁盘版本');
  const reload = page.getByRole('button', { name: '放弃本地并重载' });
  await reload.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  await externalEdit(page, path, '新磁盘版本');
  await page.evaluate(() => window.dispatchEvent(new Event('release-read')));
  await expectAutoSaveBlocked(page);
  await expect(page.locator('.cm-content')).toHaveText('本地');
  await reload.click();
  await expect(page.locator('.cm-content')).toHaveText('新磁盘版本');
  await expect(reload).toHaveCount(0);
});

for (const sameContent of [false, true]) {
  test(`自动保存收到${sameContent ? '自身写入通知后可以连续保存' : '更新的外部修改后保留冲突'}`, async ({ page }) => {
    await openDocument(page, '原文', { diskContent: '原文', autoSave: true, pauseFirstReceipt: true });
    const editor = page.locator('.cm-content');
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('甲');
    await expect.poll(() => diskText(page)).toBe('原文甲');
    await externalEdit(page, '/synthetic/样本.md', sameContent ? '原文甲' : '外部修改');
    await page.evaluate(() => window.dispatchEvent(new Event('release-receipt')));
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('2');
    await expect(page.locator('[data-dirty]')).toHaveCount(sameContent ? 0 : 1);
    await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(sameContent ? 0 : 1);
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('乙');
    if (sameContent) {
      await expect.poll(() => diskText(page)).toBe('原文甲乙');
    } else {
      await page.waitForTimeout(1100);
      expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!).length)).toBe(1);
      await expect(editor).toHaveText('原文甲乙');
      expect(await diskText(page)).toBe('外部修改');
    }
  });

  test(`已写入、回执未到时收到${sameContent ? '自身通知可正常完成保存' : '外部修改，旧回执和排队保存均不能解除冲突'}`, async ({ page }) => {
    await openDocument(page, '手动保存稿', { dirty: true, pauseFirstReceipt: true });
    const path = '/synthetic/样本.md';
    const reload = page.getByRole('button', { name: '放弃本地并重载' });
    const save = page.getByRole('button', { name: '保存当前文件' });
    await expect(page.locator('.cm-content')).toHaveText('手动保存稿');
    await externalEdit(page, path, '原先的冲突');
    await expect(reload).toBeVisible();
    await save.click();
    await expect.poll(() => diskText(page)).toBe('手动保存稿');
    if (!sameContent) await save.click();
    await externalEdit(page, path, sameContent ? '手动保存稿' : '外部新版本');
    await page.evaluate(() => window.dispatchEvent(new Event('release-receipt')));
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
    await expect(reload).toHaveCount(sameContent ? 0 : 1);
    await expect(page.locator('[data-dirty]')).toHaveCount(sameContent ? 0 : 1);
    expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!).length)).toBe(1);
    if (!sameContent) {
      expect(await diskText(page)).toBe('外部新版本');
      await reload.click();
      await expect(page.locator('.cm-content')).toHaveText('外部新版本');
    }
  });
}

for (const phase of ['准备图片', '等待回执']) {
  test(`另存为已打开文件，${phase}时目标有新改动，保留源标签和目标版本`, async ({ page }) => {
    const target = '/synthetic/一 审.md';
    const preparing = phase === '准备图片';
    await openDocument(page, '插图案例', {
      dirty: !preparing, editor: preparing ? 'wysiwyg' : 'source', sibling: true, siblingPath: target,
      cleanSibling: true, pauseFirstAsset: preparing, pauseFirstReceipt: !preparing,
    });
    if (preparing) await pasteImage(page);
    else await expect(page.locator('.cm-content')).toHaveText('插图案例');
    await page.keyboard.press('Control+Shift+KeyS');
    if (preparing) {
      await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('write_managed_asset');
    } else {
      await expect.poll(() => diskText(page, target)).toBe('插图案例');
    }
    await externalEdit(page, target, '目标文件更新');
    await page.evaluate((event) => window.dispatchEvent(new Event(event)), preparing ? 'release-asset' : 'release-receipt');
    // 目标标签实际完成防抖重读后，源标签仍须保留原路径和草稿。
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).not.toBeNull();
    await expect(page.getByRole('tab', { selected: true })).toContainText('样本.md');
    await expect(page.locator('.tabbar-tab--active [data-dirty]')).toHaveCount(1);
    await page.locator('.tabbar-tab').last().click();
    await expect(page.locator('.cm-content')).toHaveText('目标文件更新');
    expect(await diskText(page, target)).toBe('目标文件更新');
    const commands = await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!).map((w: {cmd: string}) => w.cmd));
    expect(commands).toEqual([preparing ? 'write_managed_asset' : 'write_opened_document']);
  });
}

async function recoverConflict(page: Page, id: string, content: string) {
  await page.evaluate(({ id, content }) => {
    const label = 'tab-window-collision';
    const cached = JSON.parse(localStorage.getItem('folia.session.v1')!);
    const tab = cached.tabs.find((item: {id: string}) => item.id === id);
    tab.autoSaveGuard = 'conflict';
    localStorage.setItem('test-disk:' + tab.file.path, content);
    localStorage.setItem('folia.session.v1.window.' + label, JSON.stringify({ ...cached, tabs: [tab], activeTabId: id }));
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'window:closed', payload: { label, remainingTabIds: [id] } },
    }));
  }, { id, content });
}

test('旧回执不能清掉同 ID 标签从另一窗口带回的冲突', async ({ page }) => {
  await openDocument(page, '手动保存稿', { dirty: true, pauseFirstReceipt: true });
  await expect(page.locator('.cm-content')).toHaveText('手动保存稿');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => diskText(page)).toBe('手动保存稿');
  await recoverConflict(page, 'sample', '来自外部的新版本');
  const reload = page.getByRole('button', { name: '放弃本地并重载' });
  await expect(reload).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('release-receipt')));
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  await expect(reload).toBeVisible();
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  expect(await diskText(page)).toBe('来自外部的新版本');
  await reload.click();
  await expect(page.locator('.cm-content')).toHaveText('来自外部的新版本');
});

for (const encoding of ['UTF-8', 'GBK', 'GB18030'] as const) {
  test(`默认编码 ${encoding} 时按原始字节确认写入回执，不改写图片地址`, async ({ page }) => {
    const content = '证据 ![图](./图 片.png)';
    await openDocument(page, content, { dirty: true, pauseFirstReceipt: true, defaultEncoding: encoding });
    await expect(page.locator('.cm-content')).toHaveText(content);
    await page.getByRole('button', { name: '保存当前文件' }).click();
    await expect.poll(() => diskText(page)).toBe(content);
    await externalEdit(page, '/synthetic/样本.md', content);
    await page.evaluate(() => window.dispatchEvent(new Event('release-receipt')));
    await expect(page.locator('[data-dirty]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '放弃本地并重载' })).toHaveCount(0);
    await expect(page.locator('.cm-content')).toHaveText(content);
    expect(await diskText(page)).toBe(content);
    // 保存生成的基线在下次恢复时也要按写出的字节核对，不受阅读偏好影响。
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem('folia-settings')!);
      localStorage.setItem('folia-settings', JSON.stringify({ ...settings, autoSave: true }));
    });
    await page.reload();
    const editor = page.locator('.cm-content');
    await expect(editor).toHaveText(content);
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('补充');
    await expect.poll(() => diskText(page)).toBe(content + '补充');
    await expect(page.locator('[data-dirty]')).toHaveCount(0);
  });
}

test('外部程序改成未转义空格，装载后图片地址等价也不能接受旧回执', async ({ page }) => {
  const source = '![图](./图%20片.png)';
  await openDocument(page, source, { dirty: true, pauseFirstReceipt: true });
  await expect(page.locator('.cm-content')).toHaveText(source);
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => diskText(page)).toBe(source);
  await externalEdit(page, '/synthetic/样本.md', '![图](./图 片.png)');
  await page.evaluate(() => window.dispatchEvent(new Event('release-receipt')));
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  await expect(page.getByRole('button', { name: '放弃本地并重载' })).toBeVisible();
  expect(await diskText(page)).toBe('![图](./图 片.png)');
});

for (const changed of [true, false]) {
  test(`核对被同路径回收通知打断后重新读取，${changed ? '原件变化则拦截' : '版本一致则保存'}`, async ({ page }) => {
    await openDocument(page, '活动草稿', {
      dirty: true, autoSave: true, diskContent: '原件', lastSavedContent: '原件',
      sibling: true, siblingPath: '/synthetic/样本.md', pauseFirstRead: true,
    });
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
    await recoverConflict(page, 'sibling', changed ? '新的外部版本' : '原件');
    await page.evaluate(() => window.dispatchEvent(new Event('release-read')));
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('2');
    await expect(page.locator('.cm-content')).toHaveText('活动草稿');
    if (changed) {
      await expectAutoSaveBlocked(page);
      expect(await diskText(page)).toBe('新的外部版本');
    } else {
      await expect.poll(() => diskText(page)).toBe('活动草稿');
      expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!).length)).toBe(1);
    }
  });
}

const escaped = '![图](./图%20片.png)';
const unescaped = '![图](./图 片.png)';
for (const [mode, before, after] of [
  ['外部添加 BOM', escaped, '\uFEFF' + escaped],
  ['外部移除 BOM', '\uFEFF' + escaped, escaped],
  ['外部改为空格', escaped, unescaped],
  ['外部改为转义', unescaped, escaped],
  ['原始字节未变', unescaped, unescaped],
] as const) {
  test(`打开文件后收到其他标签带回的冲突，按磁盘字节核对：${mode}`, async ({ page }) => {
    await openDocument(page, '第一份', { autoSave: true, diskContent: before });
    await expect(page.locator('.cm-content')).toHaveText('第一份');
    await page.getByRole('button', { name: '打开文件', exact: true }).click();
    await expect(page.locator('.tabbar-tab')).toHaveCount(2);
    await page.getByRole('button', { name: '源码模式' }).click();
    const editor = page.locator('.cm-content');
    await expect(editor).toHaveText(escaped);
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText('补充');
    await recoverConflict(page, 'sample', after);
    await expect(editor).toHaveText(escaped + '补充');
    if (before === after) {
      await expect.poll(() => diskText(page)).toBe(escaped + '补充');
    } else {
      await expectAutoSaveBlocked(page);
      expect(await diskText(page)).toBe(after);
    }
  });
}

test('旧会话缺少可核验的字节基线时保留草稿，明确保存后恢复自动写入', async ({ page }) => {
  await openDocument(page, '旧草稿', {
    dirty: true, autoSave: true, lastSavedContent: '原件', diskContent: '原件', legacyBaseline: true,
  });
  await expectAutoSaveBlocked(page);
  await expect(page.locator('.status-notice')).toContainText('版本无法核对');
  expect(await diskText(page)).toBe('原件');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => diskText(page)).toBe('旧草稿');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('继续');
  await expect.poll(() => diskText(page)).toBe('旧草稿继续');
});

for (const reason of ['外部已修改', '无法读盘']) {
  test(`恢复的未保存稿首次自动保存时${reason}，保留草稿并拦截写入`, async ({ page }) => {
    await openDocument(page, '本地旧稿', {
      dirty: true, autoSave: true, lastSavedContent: '之前保存', diskContent: '外部新稿', missing: reason === '无法读盘',
    });
    await expect(page.locator('.cm-content')).toHaveText('本地旧稿');
    await expectAutoSaveBlocked(page);
    expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  });
}

test('恢复草稿基线与磁盘一致时每次实际自动写入各核对一次，闲置不读盘', async ({ page }) => {
  await openDocument(page, '本地编辑', {
    dirty: true, autoSave: true, lastSavedContent: '原稿', diskContent: '原稿',
  });
  await expect.poll(() => diskText(page)).toBe('本地编辑');
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  await page.waitForTimeout(900);
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('再编辑');
  await expect.poll(() => diskText(page)).toBe('本地编辑再编辑');
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('2');
});

test('源码模式外部重载和关闭标签后不复用旧撤销历史', async ({ page }) => {
  await openDocument(page, '外部修改前', { sibling: true });
  await expect(page.locator('.cm-content')).toHaveText('外部修改前');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('本地编辑');
  await externalEdit(page, '/synthetic/样本.md');
  await page.getByRole('button', { name: '放弃本地并重载' }).click();
  await expect(page.locator('.cm-content')).toHaveText('磁盘新内容');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('磁盘新内容');
  await page.locator('.tabbar-tab').first().locator('.tabbar-close').click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
});

test('保存原文件时撤销到旧正文，写入完成后仍需保存这次撤销', async ({ page }) => {
  await openDocument(page, '原稿', { pauseFirstWrite: true });
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('增补');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('原稿增补');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(editor).toHaveText('原稿');
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('原稿增补');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('原稿');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

test('两次写盘与撤销重做交错时，未保存标记按最后实际落盘的正文计算', async ({ page }) => {
  await openDocument(page, '甲', { pauseFirstWrite: true, pauseSecondWrite: true });
  const editor = page.locator('.cm-content');
  const save = page.getByRole('button', { name: '保存当前文件' });
  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('乙');
  await save.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('甲乙');
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  await expect(editor).toHaveText('甲');
  await save.click();
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expect.poll(() => page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!).length)).toBe(2);
  await page.getByRole('button', { name: '重做', exact: true }).click();
  await expect(editor).toHaveText('甲乙');
  await page.evaluate(() => window.dispatchEvent(new Event('release-second')));
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('甲');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  await save.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('甲乙');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

test('首次保存尚未完成时继续在所见即所得中输入，返回的旧结果不能抹去新文字', async ({ page }) => {
  await openDocument(page, '原始正文', { untitled: true, pauseFirstWrite: true });
  const editor = page.locator('.vditor-ir .vditor-reset');
  await expect(editor).toContainText('原始正文');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('原始正文');
  await editor.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('新增文字');
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toContain('原始正文');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  await expect(editor).toContainText('原始正文新增文字');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toContain('原始正文新增文字');
});

test('失焦前立即按保存快捷键也会写入最后一次输入', async ({ page }) => {
  await openDocument(page, '证据', { editor: 'wysiwyg' });
  const editor = page.locator('.vditor-ir .vditor-reset');
  await expect(editor).toContainText('证据');
  await editor.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补正');
  await page.keyboard.press('Control+s');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('证据补正\n');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

test('大写 Shift 快捷键另存为当前文件时仅写入新路径', async ({ page }) => {
  await openDocument(page, '保留原件');
  await expect(page.locator('.cm-content')).toContainText('保留原件');
  await page.keyboard.press('Control+Shift+KeyS');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('保留原件');
  const writes = await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!));
  expect(writes).toEqual([{ cmd: 'write_opened_document', path: '/synthetic/一 审.md', content: '保留原件' }]);
});

test('刚输入就按 Shift 快捷键导出，DOCX 正文包含最后一次修改', async ({ page }) => {
  await openDocument(page, '第一段', { editor: 'wysiwyg' });
  const paragraph = page.locator('.vditor-ir .vditor-reset p').first();
  await expect(paragraph).toContainText('第一段');
  await paragraph.click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('修订');
  await page.keyboard.press('Control+Shift+KeyE');
  await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('wordBytes'))).toBe(true);
  const data = await page.evaluate(() => JSON.parse(sessionStorage.getItem('wordBytes')!) as number[]);
  const zip = await JSZip.loadAsync(Uint8Array.from(data));
  const xml = await zip.file('word/document.xml')!.async('text');
  expect(xml.replace(/<[^>]+>/g, '')).toContain('第一段修订');
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

test('输入后立即关标签仍须确认，取消后最新正文不丢失', async ({ page }) => {
  await openDocument(page, '证据', { editor: 'wysiwyg' });
  const editor = page.locator('.vditor-ir .vditor-reset');
  await expect(editor).toContainText('证据');
  await editor.locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('补正');
  await page.keyboard.press('Control+w');
  const confirm = page.locator('.confirm-close-dialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: '取消' }).click();
  await page.getByRole('button', { name: '源码模式' }).click();
  await expect(page.locator('.cm-content')).toContainText('证据补正');
});

test('未命名插图文档关闭时取消另存，保留待保存标签且不写入', async ({ page }) => {
  await openDocument(page, '插图案例', { untitled: true, cancelSave: true });
  await pasteImage(page);
  await page.locator('.tabbar-close').click();
  await page.locator('.confirm-close-dialog .primary-action-button').click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('savePrompt'))).toBe('1');
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
});

for (const failFirstWrite of ['image', 'text'] as const) {
  test(`插图保存遇到${failFirstWrite === 'image' ? '图片' : '正文'}写入失败，重试不重复写已成功的图片`, async ({ page }) => {
    await openDocument(page, '插图案例', { untitled: true, failFirstWrite });
    await pasteImage(page);
    const save = page.getByRole('button', { name: '保存当前文件' });
    await save.click();
    await expect.poll(() => page.evaluate(() => sessionStorage.getItem('failed'))).toBe('1');
    await expect(page.locator('[data-dirty]')).toHaveCount(1);
    expect(await page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBeNull();
    await save.click();
    await expect(page.locator('[data-dirty]')).toHaveCount(0);
    const writes = await page.evaluate(() => JSON.parse(sessionStorage.getItem('writes')!));
    expect(writes.map((w: {cmd: string}) => w.cmd)).toEqual(failFirstWrite === 'image'
      ? ['write_managed_asset', 'write_managed_asset', 'write_opened_document']
      : ['write_managed_asset', 'write_opened_document', 'write_opened_document']);
    expect(writes.at(-1).content).toContain('./一%20审.assets/exhibit.png');
    expect(writes.at(-1).content).not.toMatch(/blob:|待落盘/);
  });
}

test('前一次写入尚未完成时再次编辑保存，完成顺序不会倒置磁盘正文', async ({ page }) => {
  await openDocument(page, '第一稿', { dirty: true, pauseFirstWrite: true });
  const save = page.getByRole('button', { name: '保存当前文件' });
  await expect(page.locator('.cm-content')).toContainText('第一稿');
  await save.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('第一稿');
  await page.locator('.cm-content').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('已修订');
  await save.click();
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe('第一稿已修订');
});

// 源标签先从界面撤下，随后异步创建窗口。用创建命令的实参确认交接已开始。
async function detachedLabel(page: Page) {
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('detached'))).toMatch(/^tab-window-/);
  return page.evaluate(() => sessionStorage.getItem('detached')!);
}

async function dragOut(page: Page, name = '副本.md') {
  await page.locator('.tabbar-tab').filter({ hasText: name }).evaluate((tab) => {
    const dataTransfer = new DataTransfer();
    tab.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true, cancelable: true }));
    tab.dispatchEvent(new DragEvent('dragend', { dataTransfer, bubbles: true, cancelable: true }));
  });
}

test('拖出和关闭独立窗口不会覆盖主窗口草稿，回收时保留副本的最新编辑', async ({ page, context }) => {
  await openDocument(page, '主窗口草稿', { sibling: true, dirty: true });
  await expect(page.locator('.cm-content')).toContainText('主窗口草稿');
  await dragOut(page);
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  const label = await detachedLabel(page);
  // 主窗口先写入自身快照，独立窗口稍后才启动。
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  const child = await context.newPage();
  await openDocument(child, '', { childLabel: label });
  await expect(child.locator('.cm-content')).toContainText('副本原文');
  await child.locator('.cm-content').click();
  await child.keyboard.press('End');
  await child.keyboard.insertText('新改动');
  await child.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await expect(page.locator('.cm-content')).toContainText('主窗口草稿');
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  await child.close();
  await page.evaluate((label) => {
    sessionStorage.removeItem('detached');
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'window:closed', payload: { label, remainingTabIds: ['sibling'] } },
    }));
  }, label);
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await expect(page.locator('.cm-content')).toContainText('副本原文新改动');
  await page.reload();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await expect(page.locator('.cm-content')).toContainText('副本原文新改动');
});

async function startMergeBack(page: Page, child: Page, siblingPath?: string) {
  await openDocument(page, '主窗口草稿', { sibling: true, dirty: true, siblingPath });
  await expect(page.locator('.cm-content')).toContainText('主窗口草稿');
  await dragOut(page);
  const label = await detachedLabel(page);
  await openDocument(child, '', { childLabel: label });
  await expect(child.locator('.cm-content')).toContainText('副本原文');
  await child.locator('.cm-content').click();
  await child.keyboard.press('End');
  await child.keyboard.insertText('待移交');
  await child.evaluate((sourceLabel) => {
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'tab:drop-requested', payload: { tabId: 'sibling', sourceLabel, targetLabel: 'main' } },
    }));
  }, label);
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('mergeRequest'))).toContain('待移交');
  return label;
}

async function deliverMerge(page: Page, child: Page) {
  const payload = await child.evaluate(() => JSON.parse(sessionStorage.getItem('mergeRequest')!));
  await page.evaluate((payload) => {
    window.dispatchEvent(new CustomEvent('synthetic-event', { detail: { event: 'tab:merge-back', payload } }));
  }, payload);
}

test('窗口交接在目标窗口保存新草稿后才关闭源窗口', async ({ page, context }) => {
  const child = await context.newPage();
  const label = await startMergeBack(page, child);
  await child.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await child.evaluate(() => sessionStorage.getItem('childClosed'))).toBeNull();
  expect(await page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), label))
    .toContain('副本原文待移交');
  await deliverMerge(page, child);
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('childClosed'))).toBe('1');
  expect(await page.evaluate(() => localStorage.getItem('folia.session.v1'))).toContain('副本原文待移交');
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await page.reload();
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
});

test('窗口交接回信丢失且标记清理失败时，普通备份和重载后仍只有一个可写副本', async ({ page, context }) => {
  const child = await context.newPage();
  await child.addInitScript(() => {
    // 丢弃通知，让源窗口在超时后主动核对目标快照。
    window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true);
    const removeItem = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      if (this === localStorage && key.startsWith('folia.transfer.')) {
        sessionStorage.setItem('cleanupRejected', '1');
        throw new DOMException('cleanup blocked', 'SecurityError');
      }
      removeItem.call(this, key);
    };
  });
  await startMergeBack(page, child);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('folia.transfer.') && value === 'ok') {
        throw new DOMException('ack blocked', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    };
  });
  await deliverMerge(page, child);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('cleanupRejected')), { timeout: 9000 }).toBe('1');
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('childClosed')), { timeout: 3000 }).toBe('1');
  await expect(child.locator('.cm-content')).toHaveCount(0);
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
});

test('窗口交接读取回执临时失败时，保留备份等待再次确认', async ({ page, context }) => {
  const child = await context.newPage();
  await child.addInitScript(() => window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true));
  const label = await startMergeBack(page, child);
  await child.evaluate(() => {
    const get = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (this === localStorage && key === 'folia.session.v1' && !sessionStorage.getItem('canRead')) {
        sessionStorage.setItem('readFailed', '1');
        throw new DOMException('read blocked', 'SecurityError');
      }
      return get.call(this, key);
    };
  });
  await deliverMerge(page, child);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('readFailed')), { timeout: 9000 }).toBe('1');
  await expect(child.locator('.cm-content')).toHaveCount(0);
  expect(await page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), label)).toContain('待移交');
  await child.evaluate(() => sessionStorage.setItem('canRead', '1'));
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('childClosed'))).toBe('1');
  await expect(child.locator('.cm-content')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
});

test('窗口交接失去锁且通知丢失，重载后只允许手动打开无原路径的备份', async ({ page, context }) => {
  const child = await context.newPage();
  await child.addInitScript(() => {
    window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true);
    const request = navigator.locks.request.bind(navigator.locks);
    Object.defineProperty(navigator.locks, 'request', {
      value: (name: string, work: LockGrantedCallback) => name.startsWith('folia.transfer.')
        ? Promise.reject(new DOMException('lock blocked', 'SecurityError')) : request(name, work),
    });
  });
  await startMergeBack(page, child, '/synthetic/副本.md');
  await deliverMerge(page, child);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  const recover = child.getByRole('button', { name: '打开备份副本' });
  await expect(recover).toBeVisible({ timeout: 15000 });
  await expect(child.locator('.cm-content')).toHaveCount(0);
  await child.reload();
  await expect(recover).toBeVisible();
  await expect(child.locator('.cm-content')).toHaveCount(0);
  await recover.click();
  await expect(child.locator('.cm-content')).toHaveText('副本原文待移交');
  await expect(recover).toHaveCount(0);
  await child.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  const recovered = await child.evaluate(() => {
    const label = new URLSearchParams(location.search).get('label');
    const session = JSON.parse(localStorage.getItem('folia.session.v1.window.' + label)!);
    return session.tabs.find((tab: { id: string }) => tab.id === session.activeTabId);
  });
  expect(recovered.id).not.toBe('sibling');
  expect(recovered.file).toMatchObject({ path: '', dirty: true, content: '副本原文待移交' });
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
});

test('窗口交接接收方关闭并被主窗口回收，丢失通知的源窗口仍能确认移交', async ({ page, context }) => {
  const child = await context.newPage();
  const receiver = await context.newPage();
  await openDocument(page, '主窗口原稿', { dirty: true });
  await expect(page.locator('.cm-content')).toHaveText('主窗口原稿');
  const a = 'tab-window-a';
  const b = 'tab-window-b';
  await page.evaluate(([a, b]) => {
    const first = JSON.parse(localStorage.getItem('folia.session.v1')!);
    for (const label of [a, b]) {
      const tab = first.tabs[0];
      tab.id = label === a ? 'sibling' : 'second';
      tab.file.name = tab.id + '.md';
      tab.file.path = '/synthetic/' + tab.id + '.md';
      tab.file.content = label === a ? '三窗移交稿' : '接收方原稿';
      localStorage.setItem('folia.session.v1.window.' + label, JSON.stringify({ ...first, activeTabId: tab.id }));
    }
  }, [a, b]);
  await child.addInitScript(() => window.addEventListener('storage', (event) => event.stopImmediatePropagation(), true));
  await openDocument(receiver, '', { childLabel: b });
  await expect(receiver.locator('.cm-content')).toHaveText('接收方原稿');
  await openDocument(child, '', { childLabel: a });
  await expect(child.locator('.cm-content')).toHaveText('三窗移交稿');
  await child.evaluate(([sourceLabel, targetLabel]) => {
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'tab:drop-requested', payload: { tabId: 'sibling', sourceLabel, targetLabel } },
    }));
  }, [a, b]);
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('mergeRequest'))).toContain('三窗移交稿');
  await deliverMerge(receiver, child);
  await expect(receiver.locator('.cm-content')).toHaveText('三窗移交稿');
  await receiver.close();
  await page.evaluate((label) => {
    window.dispatchEvent(new CustomEvent('synthetic-event', {
      detail: { event: 'window:closed', payload: { label, remainingTabIds: ['second', 'sibling'] } },
    }));
  }, b);
  expect(await page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), b)).toBeNull();
  await expect(page.locator('.tabbar-tab')).toHaveCount(3);
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('childClosed')), { timeout: 9000 }).toBe('1');
  await expect(child.locator('.cm-content')).toHaveCount(0);
  // 关闭窗口时按列表顺序激活第一个回收标签，逐个确认三份稿件都只有一份。
  await expect(page.locator('.cm-content')).toHaveText('接收方原稿');
  await page.locator('.tabbar-tab').filter({ hasText: 'sibling.md' }).click();
  await expect(page.locator('.cm-content')).toHaveText('三窗移交稿');
  await page.locator('.tabbar-tab').first().click();
  await expect(page.locator('.cm-content')).toHaveText('主窗口原稿');
  await expect(page.locator('.tabbar-tab')).toHaveCount(3);
});

test('窗口交接的干净大文件备份重载后保留当时正文，不重读目标窗口的新版本', async ({ page }) => {
  const text = '旧版开始' + '草'.repeat(270000) + '旧版结束';
  await openDocument(page, '', { backup: { text, editor: 'source', dirty: false } });
  const recover = page.getByRole('button', { name: '打开备份副本' });
  await expect(recover).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.reload();
  await recover.click();
  await expect(page.locator('.cm-content')).toContainText('旧版开始');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  expect(await page.evaluate((expected) => {
    const session = JSON.parse(localStorage.getItem('folia.session.v1')!);
    return session.tabs.length === 1 && session.tabs[0].file.content === expected && !session.tabs[0].file.path;
  }, text)).toBe(true);
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBeNull();
});

test('窗口交接恢复副本沿用原目录预览图片，异目录保存后 Word 仍嵌入原图', async ({ page }) => {
  const text = '图片证据\n\n![证据](./原稿.assets/pic.png)\n';
  await openDocument(page, '', { backup: { text, editor: 'wysiwyg', dirty: true } });
  await page.getByRole('button', { name: '打开备份副本' }).click();
  const image = page.locator('.vditor-ir .vditor-reset img').first();
  await expect(image).toHaveAttribute('src', /^data:image\/png/);
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
  await page.keyboard.press('Control+s');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toMatch(/case\/(?:\.\/)?原稿\.assets\/pic\.png/);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('writes'))).toContain('/synthetic/一 审.md');
  await page.keyboard.press('Control+Shift+KeyE');
  await expect.poll(() => page.evaluate(() => !!sessionStorage.getItem('wordBytes'))).toBe(true);
  const data = await page.evaluate(() => JSON.parse(sessionStorage.getItem('wordBytes')!) as number[]);
  const zip = await JSZip.loadAsync(Uint8Array.from(data));
  expect(await page.evaluate(() => sessionStorage.getItem('read_presentation_resource'))).toBe('/synthetic/case/原稿.assets/pic.png');
  const media = zip.file(/^word\/media\/.+\.png$/);
  expect(media).toHaveLength(1);
  expect(await media[0].async('base64')).toBe('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
});

test('窗口交接恢复副本异目录另存后，重开仍可读取列表续行的图片和样式中的相对地址', async ({ page }) => {
  const formula = '$[x](./a)$';
  const text = [
    formula,
    '',
    '- 证据',
    '    ![证物](./原稿.assets/pic.png)',
    '',
    '<div style="background:url(./cover.png)">封面</div>',
    '<style>.证据 { background:url("./bg.png") }</style>',
  ].join('\n');
  await openDocument(page, '', { backup: { text, editor: 'source', dirty: true } });
  await page.getByRole('button', { name: '打开备份副本' }).click();
  await expect(page.locator('.cm-content')).toContainText('证物');
  await page.keyboard.press('Control+s');
  const saved = formula + text.slice(formula.length).replaceAll('./', 'case/./');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toBe(saved);
  // 模拟从磁盘重新打开，确保测试不依赖内存中的旧路径或已缓存的图片。
  await page.evaluate(() => {
    sessionStorage.removeItem('read_media_as_data_url');
  });
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('folia.session.v1')!).tabs[0]?.file.path))
    .toBe('/synthetic/一 审.md');
  await page.addInitScript(() => {
    const root = JSON.parse(localStorage.getItem('folia.session.v1')!);
    const tab = root.tabs[0];
    tab.draftPersisted = false;
    tab.file.content = tab.file.lastSavedContent = '';
    tab.editorMode = 'wysiwyg';
    localStorage.setItem('folia.session.v1', JSON.stringify(root));
  });
  await page.reload();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
  const image = page.locator('.vditor-ir .vditor-reset li img').first();
  await expect(image).toHaveAttribute('src', /^data:image\/png/);
  await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(1);
  expect(await page.evaluate(() => sessionStorage.getItem('reads'))).toBe('1');
});

test('窗口交接未被接收时恢复源标签并拒绝迟到的旧请求', async ({ page, context }) => {
  const child = await context.newPage();
  await startMergeBack(page, child);
  await expect(child.locator('.cm-content')).toHaveText('副本原文待移交', { timeout: 9000 });
  expect(await child.evaluate(() => sessionStorage.getItem('childClosed'))).toBeNull();
  await deliverMerge(page, child);
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  await child.reload();
  await expect(child.locator('.cm-content')).toHaveText('副本原文待移交');
});

test('窗口交接已在接收端取得锁时，源端超时不能同时恢复可写副本', async ({ page, context }) => {
  const child = await context.newPage();
  // 接收方的时钟停在有效期内，真实 Web Lock 持有到源窗口超时，模拟接收提交中途暂停。
  await page.clock.setFixedTime(new Date());
  await page.addInitScript(() => {
    const request = navigator.locks.request.bind(navigator.locks);
    Object.defineProperty(navigator.locks, 'request', {
      value: (name: string, work: LockGrantedCallback) => request(name, async (lock) => {
        if (name.startsWith('folia.transfer.')) {
          sessionStorage.setItem('holding', name);
          await new Promise<void>((resolve) => window.addEventListener('commit-transfer', () => resolve(), { once: true }));
        }
        return work(lock);
      }),
    });
  });
  await startMergeBack(page, child);
  await deliverMerge(page, child);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('holding'))).toMatch(/^folia\.transfer\./);
  await expect.poll(() => page.evaluate(async () => {
    const { pending } = await navigator.locks.query();
    return pending?.some((lock) => lock.name === sessionStorage.getItem('holding'));
  }), { timeout: 9000 }).toBe(true);
  await expect(child.locator('.cm-content')).toHaveCount(0);
  expect(await child.evaluate(() => sessionStorage.getItem('childClosed'))).toBeNull();
  await page.evaluate(() => window.dispatchEvent(new Event('commit-transfer')));
  await expect.poll(() => child.evaluate(() => sessionStorage.getItem('childClosed'))).toBe('1');
  await expect(child.locator('.cm-content')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toHaveText('副本原文待移交');
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
});

test('窗口交接时目标存储写入失败，双方原有草稿均可恢复', async ({ page, context }) => {
  const child = await context.newPage();
  const label = await startMergeBack(page, child);
  await page.evaluate(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key === 'folia.session.v1' && value.includes('待移交')) {
        sessionStorage.setItem('storageRejected', '1');
        throw new DOMException('quota', 'QuotaExceededError');
      }
      setItem.call(this, key, value);
    };
  });
  await deliverMerge(page, child);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('storageRejected'))).toBe('1');
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  await expect(child.locator('.cm-content')).toHaveText('副本原文待移交', { timeout: 9000 });
  expect(await child.evaluate(() => sessionStorage.getItem('childClosed'))).toBeNull();
  expect(await page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), label))
    .toContain('副本原文待移交');
  await page.reload();
  await expect(page.locator('.cm-content')).toHaveText('主窗口草稿');
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
});

test('创建独立窗口失败时原窗口两个草稿都能重新打开', async ({ page }) => {
  await openDocument(page, '主窗口草稿', { sibling: true, dirty: true, rejectTearOff: true });
  await dragOut(page);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('rejected'))).toBe('1');
  await page.reload();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  await page.locator('.tabbar-tab').last().click();
  await expect(page.locator('.cm-content')).toContainText('副本原文');
});

test('独立窗口未通知关闭时下次启动回收副本，后续重启不重复恢复', async ({ page, context }) => {
  await openDocument(page, '主窗口草稿', { sibling: true, dirty: true });
  await dragOut(page);
  const label = await detachedLabel(page);
  const child = await context.newPage();
  await openDocument(child, '', { childLabel: label });
  await expect(child.locator('.cm-content')).toContainText('副本原文');
  await child.locator('.cm-content').click();
  await child.keyboard.press('End');
  await child.keyboard.insertText('失联前');
  await expect.poll(() => page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), label))
    .toContain('副本原文失联前');
  await child.close();
  await page.evaluate(() => sessionStorage.removeItem('detached'));
  await page.reload();
  await expect(page.locator('.cm-content')).toContainText('副本原文失联前');
  expect(await page.evaluate((label) => localStorage.getItem('folia.session.v1.window.' + label), label)).toBeNull();
  expect(await page.evaluate(() => localStorage.getItem('folia.session.v1'))).toContain('主窗口草稿');
  await page.reload();
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
});

test('窗口关闭确认显示时再次按关闭快捷键，取消后仍可重新关闭窗口', async ({ page }) => {
  await openDocument(page, '保留草稿', { untitled: true, dirty: true });
  await expect(page.locator('.cm-content')).toHaveText('保留草稿');
  const requestClose = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('synthetic-event', {
    detail: { event: 'request:confirm-close', payload: { label: 'main' } },
  })));
  const dialog = page.locator('.confirm-close-dialog');
  await requestClose();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Control+w');
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.cm-content')).toHaveText('保留草稿');
  expect(await page.evaluate(() => sessionStorage.getItem('closeConfirmed'))).toBeNull();

  await requestClose();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '不保存' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('closeConfirmed'))).toBe('1');
});

test('标签关闭确认显示时收到原生关窗请求，不把放弃标签改成放弃整个窗口', async ({ page }) => {
  await openDocument(page, '只关闭此标签', { untitled: true, dirty: true, sibling: true });
  await expect(page.locator('.cm-content')).toHaveText('只关闭此标签');
  const dialog = page.locator('.confirm-close-dialog');
  await page.keyboard.press('Control+w');
  await expect(dialog).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('synthetic-event', {
    detail: { event: 'request:confirm-close', payload: { label: 'main' } },
  })));
  await dialog.getByRole('button', { name: '不保存' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
  await expect(page.locator('.cm-content')).toHaveText('副本原文');
  expect(await page.evaluate(() => sessionStorage.getItem('closeConfirmed'))).toBeNull();
});

test('窗口关闭明确放弃未命名草稿后，退出事件不会把它重新写回', async ({ page }) => {
  await openDocument(page, '仅本次可见', { untitled: true, dirty: true });
  await expect(page.locator('.cm-content')).toContainText('仅本次可见');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('synthetic-event', {
    detail: { event: 'request:confirm-close', payload: { label: 'main' } },
  })));
  await page.locator('.confirm-close-dialog').getByRole('button', { name: '不保存' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('closeConfirmed'))).toBe('1');
  await page.reload();
  await expect(page.locator('.recent-page')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('folia.session.v1'))).not.toContain('仅本次可见');
});

test('拖出带临时图片的标签前需要保存，保存后可正常移交', async ({ page }) => {
  await openDocument(page, '插图案例', { untitled: true, sibling: true });
  await pasteImage(page);
  await expect(page.locator('.tabbar-tab [data-dirty]')).toHaveCount(2);
  await dragOut(page, '样本.md');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('message'))).toContain('先保存文档');
  await expect(page.locator('.tabbar-tab')).toHaveCount(2);
  expect(await page.evaluate(() => sessionStorage.getItem('detached'))).toBeNull();
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect(page.locator('.tabbar-tab').first()).toContainText('一 审.md');
  await expect(page.locator('.tabbar-tab [data-dirty]')).toHaveCount(1);
  await expect(page.locator('.tabbar-tab').last().locator('[data-dirty]')).toHaveCount(1);
  await dragOut(page, '一 审.md');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('detached'))).toMatch(/^tab-window-/);
  await expect(page.locator('.tabbar-tab')).toHaveCount(1);
});

test('草稿恢复后不把失效的临时图片地址写入磁盘', async ({ page }) => {
  await openDocument(page, '插图案例', { untitled: true });
  await pasteImage(page);
  await page.reload();
  await expect(page.locator('.vditor-ir .vditor-reset')).toContainText('插图案例');
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('message'))).toContain('临时图片已失效');
  expect(await page.evaluate(() => sessionStorage.getItem('writes'))).toBeNull();
  await expect(page.locator('[data-dirty]')).toHaveCount(1);
});

test('重名图片写入的实际文件名用于最终正文', async ({ page }) => {
  await openDocument(page, '插图案例', { untitled: true, assignedImage: 'exhibit-2.png' });
  await pasteImage(page);
  await page.getByRole('button', { name: '保存当前文件' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('lastWrite'))).toContain('./一%20审.assets/exhibit-2.png');
  await expect(page.locator('[data-dirty]')).toHaveCount(0);
});

test('同窗口交错导出两份 Word 保持各自的相对图像与输出内容', async ({ page }) => {
  const images: Record<string, string> = {
    '/synthetic/a/one.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    '/synthetic/a/two.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC',
    '/synthetic/b/one.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
    '/synthetic/b/two.png': 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4/58BAAT/Af9dfQKHAAAAAElFTkSuQmCC',
  };
  await page.addInitScript((images) => {
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: false, autoUpdateCheck: false, reopenLastFile: true }));
    const tabs = ['a', 'b'].map((id) => {
      const text = `文档 ${id}\n\n![第一张](./one.png)\n\n![第二张](./two.png)`
        + (id === 'a' ? '\n\n![缺失图](./absent.png)' : '');
      return {
        id, isPlaceholder: false, draftPersisted: true, editorMode: 'source', rightPanelMode: 'none',
        file: { path: `/synthetic/${id}/${id}.md`, name: `${id}.md`, content: text, lastSavedContent: text, dirty: false, fileType: 'markdown', diskBaseline: 'utf8' },
      };
    });
    localStorage.setItem('folia.session.v1', JSON.stringify({ version: 1, recentFiles: [], activeTabId: 'a', tabs }));
    let callback = 0;
    const reads: string[] = [];
    const exports: Record<string, number[]> = {};
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
        transformCallback: () => ++callback,
        unregisterCallback() {},
        convertFileSrc: () => 'about:blank',
        async invoke(cmd: string, args: Record<string, unknown>, options?: { headers?: Record<string, string> }) {
          if (cmd === 'pending_opened_paths') return [];
          if (cmd === 'plugin:event|listen') return args.handler;
          if (cmd === 'plugin:window|get_all_windows') return ['main'];
          if (cmd === 'read_presentation_resource') {
            const path = String(args.path);
            reads.push(path);
            sessionStorage.setItem('wordReads', JSON.stringify(reads));
            if (path.endsWith('/one.png')) {
              const id = path.includes('/a/') ? 'a' : 'b';
              await new Promise<void>((resolve) => window.addEventListener(`release-word-${id}`, () => resolve(), { once: true }));
            }
            const png = images[path];
            if (!png) throw new Error('合成图片不在此目录');
            return Uint8Array.from(atob(png), (c) => c.charCodeAt(0)).buffer;
          }
          if (cmd === 'plugin:dialog|save') {
            const name = String(args.defaultPath ?? (args.options as { defaultPath?: string })?.defaultPath);
            return '/synthetic/' + name;
          }
          if (cmd === 'write_binary_export') {
            const path = decodeURIComponent(options?.headers?.['x-folia-export-path'] ?? '');
            exports[path] = Array.from(new Uint8Array(args as unknown as ArrayBuffer));
            sessionStorage.setItem('wordExports', JSON.stringify(exports));
          }
        },
      },
    });
  }, images);
  await page.goto('/');
  await expect(page.locator('.cm-content')).toContainText('文档 a');
  await page.keyboard.press('Control+Shift+KeyE');
  const readPaths = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('wordReads') ?? '[]') as string[]);
  await expect.poll(readPaths).toEqual(['/synthetic/a/one.png']);
  // 用户可以在第一份尚在读慢图、未出现保存框时切到另一标签并再次导出。
  await page.locator('.tabbar-tab').last().click();
  await expect(page.locator('.cm-content')).toContainText('文档 b');
  await page.keyboard.press('Control+Shift+KeyE');
  await expect.poll(readPaths).toEqual(['/synthetic/a/one.png', '/synthetic/b/one.png']);
  await page.evaluate(() => window.dispatchEvent(new Event('release-word-a')));
  const output = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('wordExports') ?? '{}') as Record<string, number[]>);
  await expect.poll(async () => Object.keys(await output())).toContain('/synthetic/a.docx');
  await page.evaluate(() => window.dispatchEvent(new Event('release-word-b')));
  await expect.poll(async () => Object.keys(await output())).toContain('/synthetic/b.docx');
  expect.soft(await readPaths()).toEqual(['/synthetic/a/one.png', '/synthetic/b/one.png', '/synthetic/a/two.png', '/synthetic/a/absent.png', '/synthetic/b/two.png']);
  const exports = await output();
  for (const id of ['a', 'b']) {
    const zip = await JSZip.loadAsync(Uint8Array.from(exports[`/synthetic/${id}.docx`]));
    const media = await Promise.all(zip.file(/^word\/media\/.+\.png$/).map((part) => part.async('base64')));
    expect.soft(media.sort(), `文档 ${id} 只嵌入该目录原始图像`).toEqual([images[`/synthetic/${id}/one.png`], images[`/synthetic/${id}/two.png`]].sort());
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain(`文档 ${id}`);
    if (id === 'a') expect(xml).toContain('[图片: 缺失图]');
    else expect(xml).not.toContain('[图片:');
  }
});
