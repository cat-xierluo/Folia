// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Tauri capabilities', () => {
  const readCapability = (): { permissions?: Array<string | Record<string, unknown>> } =>
    JSON.parse(
      readFileSync(join(process.cwd(), 'src-tauri/capabilities/default.json'), 'utf8'),
    );

  it('allows custom titlebar window interactions used by the toolbar', () => {
    const capability = readCapability();

    expect(capability.permissions).toEqual(expect.arrayContaining([
      'core:window:allow-set-title',
      'core:window:allow-start-dragging',
      'core:window:allow-toggle-maximize',
    ]));
  });

  it('keeps the native macOS shell icon catalog alongside the legacy icon', () => {
    const tauriRoot = join(process.cwd(), 'src-tauri');
    const base = JSON.parse(readFileSync(join(tauriRoot, 'tauri.conf.json'), 'utf8')) as { bundle: { icon: string[] } };
    const macos = JSON.parse(readFileSync(join(tauriRoot, 'tauri.macos.conf.json'), 'utf8')) as { bundle: { icon: string[] } };
    const catalog = 'icons/macos/Assets.car';

    expect(base.bundle.icon).toContain('icons/icon.icns');
    expect(base.bundle.icon).not.toContain(catalog);
    expect(macos.bundle.icon).toEqual([...base.bundle.icon, catalog]);
    for (const icon of macos.bundle.icon) {
      expect(existsSync(join(tauriRoot, icon))).toBe(true);
    }

    const iconSource = join(tauriRoot, 'icons/macos/Icon.icon');
    const definition = JSON.parse(readFileSync(join(iconSource, 'icon.json'), 'utf8')) as {
      'supported-platforms': { squares: string[] };
      groups: Array<{ layers: Array<{ 'image-name': string }> }>;
    };
    expect(definition['supported-platforms'].squares).toContain('macOS');
    expect(definition.groups.flatMap((group) =>
      group.layers.map((layer) => layer['image-name']),
    )).toEqual(['Folia.png']);
    expect(existsSync(join(iconSource, 'Assets/Folia.png'))).toBe(true);
  });

  it('uses the same centered macOS traffic-light inset for main and detached windows', () => {
    const config = JSON.parse(readFileSync(join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8')) as {
      app: { windows: Array<{ trafficLightPosition: { x: number; y: number } }> };
    };
    const position = config.app.windows[0].trafficLightPosition;
    expect(position).toEqual({ x: 16, y: 24 });
    const native = readFileSync(join(process.cwd(), 'src-tauri/src/lib.rs'), 'utf8');
    expect(native).toContain(`.traffic_light_position(LogicalPosition::new(${position.x}.0, ${position.y}.0))`);
  });

  it('ISS-201 契约：fs 插件面整体退场，持久 IO 只走自定义命令', () => {
    // 演进路线：ISS-197 先以 deny-only scope 补位（插件层拒绝敏感根目录），
    // ISS-201 把全部持久 IO 收口到 Rust 自定义命令（read_opened_document /
    // write_opened_document / write_binary_export / read_presentation_resource /
    // write_managed_asset / read_media_as_data_url——各自带扩展名白名单 +
    // denied-root 黑名单），随后 capabilities 移除 fs 插件全部权限。本测试
    // 锚定「插件面零残留」：任何 fs:* 权限重新出现都应触发人工评估。
    const capability = readCapability();
    const fsEntries = (capability.permissions ?? []).filter(
      (entry) => typeof entry === 'string'
        ? entry.startsWith('fs:')
        : typeof (entry as { identifier?: unknown }).identifier === 'string'
          && (entry as { identifier: string }).identifier.startsWith('fs:'),
    );

    expect(fsEntries).toEqual([]);
  });

  it('keeps local HTML presentation resources inside the desktop CSP', () => {
    const config = JSON.parse(
      readFileSync(join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'),
    ) as { app?: { security?: { csp?: string } } };

    const csp = config.app?.security?.csp ?? '';

    // ISS-202 试验结论:unsafe-eval 暂缓摘除。预研低估了一处——echarts
    // (V.chartRender 经 .language-echarts 显式接线)在 xlsx 依赖链上有裸
    // Function("'use strict';return (…)"),渲染路径真实可达,摘除会击穿
    // echarts 图表渲染。Vditor 主库/KaTeX/Mermaid 仍为零 eval。摘除需先
    // 替换 echarts 的 xlsx 解析或锁定其内联序列化路径,另行立卡。
    expect(csp).toContain("script-src 'self' 'unsafe-eval' 'unsafe-inline'");
    // DEC-143 replaced convertFileSrc with the bounded native media reader.
    // The legacy protocol is retired after migrating known local media URLs.
    expect(csp).not.toContain('asset:');
    expect(csp).not.toContain('asset.localhost');
    expect(csp).toMatch(/img-src [^;]*\bdata:/);
    expect(csp).toMatch(/img-src [^;]*\bfile:/);
    // ISS-178: img-src / media-src must also include https: so external HTTPS
    // images (e.g. WebP hosted on Tencent COS / S3 / CDN) are not blocked by
    // CSP. connect-src / frame-src / font-src remain restrictive on purpose.
    expect(csp).toMatch(/img-src [^;]*\bhttps:/);
    expect(csp).toMatch(/media-src [^;]*\bhttps:/);
    expect(csp).toMatch(/media-src [^;]*\bdata:/);
    // ISS-110: img-src / media-src 必须含独立的 http: token，让 HTTP 图片
    // （如 RSS 文章经 http:// 镜像图床代理）不被 CSP 拦截。
    // connect-src / script-src / frame-src / font-src 仍保持严格、不放 http。
    expect(csp).toMatch(/img-src [^;]*\bhttp: /);
    expect(csp).toMatch(/media-src [^;]*\bhttp: /);
    expect(csp).toContain("frame-src 'self' data: blob:");
    expect(csp).toContain("connect-src 'self'");
  });

  it('does not enable the broad asset protocol after migration to controlled local media commands', () => {
    const config = JSON.parse(
      readFileSync(join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'),
    ) as { app?: { security?: { assetProtocol?: { enable?: boolean; scope?: unknown } } } };
    const cargo = readFileSync(join(process.cwd(), 'src-tauri/Cargo.toml'), 'utf8');
    expect(config.app?.security?.assetProtocol?.enable).not.toBe(true);
    expect(cargo).not.toMatch(/"protocol-asset"/);
  });

  it('allows WKWebView to load external HTTP images via App Transport Security (ISS-110)', () => {
    // CSP 放开 img/media 的 http: 后，macOS ATS 默认仍会拦截外部 http 图片；
    // 自定义 src-tauri/Info.plist 由 Tauri 合并进 bundle，放行 WKWebView 的 http。
    const plist = readFileSync(join(process.cwd(), 'src-tauri/Info.plist'), 'utf8');
    expect(plist).toContain('<key>NSAppTransportSecurity</key>');
    expect(plist).toContain('<key>NSAllowsArbitraryLoadsInWebContent</key>');
  });

  it('declares desktop file associations for documents Folia can open directly', () => {
    const config = JSON.parse(
      readFileSync(join(process.cwd(), 'src-tauri/tauri.conf.json'), 'utf8'),
    ) as {
      bundle?: {
        fileAssociations?: Array<{ ext?: string[]; description?: string; mimeType?: string }>;
      };
    };

    const associations = config.bundle?.fileAssociations ?? [];

    expect(associations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        description: 'Markdown document',
        ext: expect.arrayContaining(['md', 'markdown']),
        mimeType: 'text/markdown',
      }),
      expect.objectContaining({
        description: 'HTML document',
        ext: expect.arrayContaining(['html', 'htm']),
        mimeType: 'text/html',
      }),
      expect.objectContaining({
        description: 'Word document',
        ext: expect.arrayContaining(['docx']),
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      }),
    ]));

    for (const association of associations) {
      expect(association.description ?? '').toMatch(/^[\x20-\x7E]+$/);
    }
  });
});
