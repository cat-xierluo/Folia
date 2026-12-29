// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { registerImageAsset } from './mediaInsertionService';
import { ImageAssetStore } from './imageAssetService';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);

describe('registerImageAsset (ISS-211 跨文档重插路径)', () => {
  it('pending 资产:插入 blob: URL 且不依赖 docPath', async () => {
    const store = new ImageAssetStore();
    const { markdown } = await registerImageAsset(store, {
      bytes: PNG_BYTES,
      desiredName: 'screenshot.png',
      mime: 'image/png',
    });
    expect(markdown).toContain('blob:');
  });

  it('跨文档重插的图片在目标路径确认前使用原始临时地址', async () => {
    const store = new ImageAssetStore();
    const first = await registerImageAsset(store, {
      bytes: PNG_BYTES,
      desiredName: 'screenshot.png',
      mime: 'image/png',
    });
    store.markPersisted(first.asset.hash, '/tmp/A/报告.md');

    const again = await registerImageAsset(
      store,
      { bytes: PNG_BYTES, desiredName: 'screenshot.png', mime: 'image/png' },
      { docPath: '/tmp/B/minutes.md' },
    );
    expect(again.markdown).toContain(first.asset.objectUrl);
    expect(again.markdown).not.toContain('.assets/');
  });

  it('未命名文档重用已保存的图片时，保留可供首次保存替换的地址', async () => {
    const store = new ImageAssetStore();
    const first = await registerImageAsset(store, {
      bytes: PNG_BYTES,
      desiredName: 'a.png',
      mime: 'image/png',
    });
    store.markPersisted(first.asset.hash, '/tmp/A/报告.md');

    const again = await registerImageAsset(store, {
      bytes: PNG_BYTES,
      desiredName: 'a.png',
      mime: 'image/png',
    });
    expect(again.markdown).toContain(first.asset.objectUrl);
    expect(again.markdown).not.toContain('./.assets/');
  });
});
