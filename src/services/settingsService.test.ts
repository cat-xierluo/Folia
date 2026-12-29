// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addCustomExportPreset,
  addCustomHtmlExportPreset,
  addCustomThemePreset,
  activateLicenseCode,
  clearLicense,
  canAddCustomExportPreset,
  canAddCustomHtmlExportPreset,
  canAddCustomThemePreset,
  CUSTOM_EXPORT_PRESET_LIMIT_MESSAGE,
  CUSTOM_HTML_EXPORT_PRESET_LIMIT_MESSAGE,
  CUSTOM_THEME_PRESET_LIMIT_MESSAGE,
  getCustomExportPresetLimit,
  getCustomHtmlExportPresetLimit,
  getCustomThemePresetCount,
  getCustomThemePresetLimit,
  getExportPreset,
  getExportPresetConfig,
  getHtmlExportPreset,
  getHtmlExportPresetConfig,
  getSettings,
  listEnabledExportPresets,
  listEnabledHtmlExportPresets,
  removeCustomThemePreset,
  removeExportPreset,
  removeCustomExportPreset,
  removeCustomHtmlExportPreset,
  resolvePreviewFontFamily,
  resolvePreviewHeadingFontFamily,
  resolvePreviewChineseFontFamily,
  resolvePreviewLatinFontFamily,
  setCustomThemePresetEnabled,
  setExportPreset,
  setExportPresetEnabled,
  setHtmlExportPreset,
  setHtmlExportPresetEnabled,
  updateSettings,
} from './settingsService';
import type { CustomHtmlExportPresetId, HtmlExportPreset } from './htmlExportPresets';
import type { CustomThemePreset } from './themePresets';
import { importPresetFromJson, listPresets, type CustomPresetId, type PresetConfig } from './word';

function customPreset(id: string, name: string) {
  return importPresetFromJson(JSON.stringify({
    id,
    name,
    description: `${name}导出样式`,
    base: 'legal',
    config: {
      fonts: { default: { name: '宋体', ascii: 'Times New Roman', size: 11 } },
    },
  }));
}

function customHtmlPreset(id: string, name: string): { id: CustomHtmlExportPresetId; preset: HtmlExportPreset } {
  return {
    id: `html-custom:${id}` as CustomHtmlExportPresetId,
    preset: {
      id: `html-custom:${id}` as CustomHtmlExportPresetId,
      name,
      description: `${name} HTML 样式`,
      css: `.folia-html-article p { color: rgb(1, 2, 3); }`,
      source: 'user',
      kind: 'custom',
      base: 'html-wechat-style',
    },
  };
}

function customThemePreset(id: string, name: string): CustomThemePreset {
  return {
    id: `custom:${id}` as CustomThemePreset['id'],
    name,
    css: `.preview-content { background: rgb(1, 2, 3); }`,
    createdAt: '2026-08-14T00:00:00.000Z',
  };
}

describe('settingsService', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('状态栏路径样式默认、持久化及非法值归一化', () => {
    expect(getSettings().statusBarPathStyle).toBe('middle');
    for (const style of ['middle', 'basename', 'full'] as const) {
      expect(updateSettings({ statusBarPathStyle: style }).statusBarPathStyle).toBe(style);
      expect(getSettings().statusBarPathStyle).toBe(style);
    }
    for (const invalid of ['garbage', null, 1, {}]) {
      localStorage.setItem('folia-settings', JSON.stringify({ statusBarPathStyle: invalid }));
      expect(getSettings().statusBarPathStyle).toBe('middle');
      expect(updateSettings({ statusBarPathStyle: invalid as never }).statusBarPathStyle).toBe('middle');
    }
  });

  it('returns defaults when persisted settings are missing or invalid', () => {
    expect(getSettings().exportPresetId).toBe('legal');
    expect(getSettings().autoUpdateCheck).toBe(true);
    expect(getSettings().wechatCustomCss).toBe('');
    expect(getSettings()).toMatchObject({
      previewFontFamily: 'Default',
      previewChineseFontFamily: 'Default',
      previewLatinFontFamily: 'Default',
      previewHeadingFontFamily: 'Body',
      tocAlwaysPinned: false,
    });

    localStorage.setItem('folia-settings', '{invalid json');

    expect(getSettings().exportPresetId).toBe('legal');
    expect(getSettings().autoUpdateCheck).toBe(true);
    expect(getSettings().wechatCustomCss).toBe('');
    expect(getSettings().previewFontFamily).toBe('Default');
    expect(getSettings().tocAlwaysPinned).toBe(false);
  });

  it('persists and normalizes the default pinned outline preference', () => {
    expect(getSettings().tocAlwaysPinned).toBe(false);

    updateSettings({ tocAlwaysPinned: true });
    expect(getSettings().tocAlwaysPinned).toBe(true);

    updateSettings({ locale: 'en-US' });
    expect(getSettings().tocAlwaysPinned).toBe(true);

    localStorage.setItem('folia-settings', JSON.stringify({ tocAlwaysPinned: 'yes' }));
    expect(getSettings().tocAlwaysPinned).toBe(false);
  });

  it('migrates legacy export settings without recursive reads', () => {
    localStorage.setItem('folia-export-settings', JSON.stringify({ defaultPresetId: 'academic' }));

    expect(getExportPreset()).toBe('academic');
    expect(localStorage.getItem('folia-export-settings')).toBeNull();
    expect(JSON.parse(localStorage.getItem('folia-settings') || '{}')).toMatchObject({
      exportPresetId: 'academic',
    });
  });

  it('persists partial updates while preserving existing settings', () => {
    setExportPreset('report');
    updateSettings({
      editorFontSize: 16,
      locale: 'ja-JP',
      wechatCustomCss: '.folia-wechat-article p { color: red; }',
    });

    expect(getSettings()).toMatchObject({
      exportPresetId: 'report',
      editorFontSize: 16,
      locale: 'ja-JP',
      wechatCustomCss: '.folia-wechat-article p { color: red; }',
      previewWidth: 680,
    });
  });

  it('normalizes unsupported locales back to Chinese while accepting English and Japanese', () => {
    updateSettings({ locale: 'en-US' });
    expect(getSettings().locale).toBe('en-US');

    updateSettings({ locale: 'ja-JP' });
    expect(getSettings().locale).toBe('ja-JP');

    localStorage.setItem('folia-settings', JSON.stringify({ locale: 'fr-FR' }));
    expect(getSettings().locale).toBe('zh-CN');
  });

  it('normalizes preview font choices and migrates legacy preview presets', () => {
    updateSettings({
      previewChineseFontFamily: 'Songti SC',
      previewLatinFontFamily: 'Georgia',
      previewHeadingFontFamily: 'Latin',
    });
    expect(getSettings()).toMatchObject({
      previewChineseFontFamily: 'Songti SC',
      previewLatinFontFamily: 'Georgia',
      previewHeadingFontFamily: 'Latin',
    });

    localStorage.setItem('folia-settings', JSON.stringify({
      previewFontFamily: 'Iowan Old Style',
      fontDefaultsVersion: 2,
    }));
    expect(getSettings()).toMatchObject({
      previewFontFamily: 'Default',
      previewChineseFontFamily: 'Songti SC',
      previewLatinFontFamily: 'Iowan Old Style',
      previewHeadingFontFamily: 'Latin',
      fontDefaultsVersion: 3,
    });

    localStorage.setItem('folia-settings', JSON.stringify({
      previewFontFamily: 'Chinese Serif',
      fontDefaultsVersion: 2,
    }));
    expect(getSettings()).toMatchObject({
      previewChineseFontFamily: 'Songti SC',
      previewLatinFontFamily: 'Georgia',
      previewHeadingFontFamily: 'Body',
    });

    localStorage.setItem('folia-settings', JSON.stringify({
      previewChineseFontFamily: 'Unsupported Font',
      previewLatinFontFamily: 'Unsupported Font',
      previewHeadingFontFamily: 'Unsupported Font',
      fontDefaultsVersion: 3,
    }));
    expect(getSettings()).toMatchObject({
      previewFontFamily: 'Default',
      previewChineseFontFamily: 'Default',
      previewLatinFontFamily: 'Default',
      previewHeadingFontFamily: 'Body',
    });
  });

  it('resolves combined Chinese, English, and heading font stacks', () => {
    const settings = updateSettings({
      previewChineseFontFamily: 'Songti SC',
      previewLatinFontFamily: 'Georgia',
      previewHeadingFontFamily: 'Body',
    });

    expect(resolvePreviewFontFamily(settings)).toContain('Georgia');
    expect(resolvePreviewFontFamily(settings)).toContain('"Songti SC"');
    expect(resolvePreviewHeadingFontFamily(settings)).toBe(
      'var(--preview-font-family, var(--reading-font-family, var(--font-reading)))',
    );

    const customSettings = updateSettings({
      previewChineseFontFamily: 'Custom',
      previewChineseCustomFont: '霞鹜文楷; bad',
      previewLatinFontFamily: 'Custom',
      previewLatinCustomFont: 'IBM Plex Serif',
      previewHeadingFontFamily: 'Custom',
      previewHeadingCustomFont: 'Source Han Serif SC',
    });

    expect(customSettings.previewChineseCustomFont).toBe('霞鹜文楷 bad');
    expect(resolvePreviewFontFamily(customSettings)).toContain('"IBM Plex Serif"');
    expect(resolvePreviewFontFamily(customSettings)).toContain('"霞鹜文楷 bad"');
    expect(resolvePreviewHeadingFontFamily(customSettings)).toContain('"Source Han Serif SC"');
    expect(resolvePreviewChineseFontFamily(customSettings)).toContain('"霞鹜文楷 bad"');
    expect(resolvePreviewLatinFontFamily(customSettings)).toContain('"IBM Plex Serif"');
  });

  it('exposes Chinese and Latin font stacks independent of the base preset', () => {
    const settings = getSettings();
    settings.previewChineseFontFamily = 'Songti SC';
    settings.previewLatinFontFamily = 'Iowan Old Style';
    settings.previewFontFamily = 'Default';

    const chinese = resolvePreviewChineseFontFamily(settings);
    const latin = resolvePreviewLatinFontFamily(settings);

    expect(chinese).toContain('Songti SC');
    expect(chinese).not.toContain('Iowan Old Style');
    expect(chinese).not.toContain('sans-serif');
    expect(latin).toContain('Iowan Old Style');
    expect(latin).not.toContain('Songti SC');
    expect(latin).not.toContain('sans-serif');
  });

  it('keeps old settings compatible with the default empty WeChat custom CSS', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      exportPresetId: 'report',
      editorFontSize: 15,
    }));

    expect(getSettings()).toMatchObject({
      exportPresetId: 'report',
      editorFontSize: 15,
      wechatCustomCss: '',
    });
  });

  it('defaults HTML export to the built-in WeChat style preset', () => {
    const settings = getSettings();

    expect(settings.htmlExportPresetId).toBe('html-wechat-style');
    expect(getHtmlExportPreset()).toBe('html-wechat-style');
    expect(getHtmlExportPresetConfig().name).toBe('简洁图文');
    expect(listEnabledHtmlExportPresets().map((preset) => preset.id)).toEqual([
      'html-wechat-style',
      'html-ai',
      'html-ip',
    ]);
  });

  it('migrates legacy WeChat custom CSS into a default custom HTML export preset', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      wechatCustomCss: '.folia-wechat-article p { color: red; }',
    }));

    const settings = getSettings();

    expect(settings.wechatCustomCss).toBe('.folia-wechat-article p { color: red; }');
    expect(settings.htmlExportPresetId).toBe('html-custom:wechat-custom');
    expect(settings.customHtmlExportPresets['html-custom:wechat-custom']).toMatchObject({
      name: '旧公众号自定义 CSS',
      base: 'html-wechat-style',
      css: '.folia-wechat-article p { color: red; }',
    });
    expect(JSON.parse(localStorage.getItem('folia-settings') || '{}')).toMatchObject({
      htmlExportPresetId: 'html-custom:wechat-custom',
    });
  });

  it('preserves hidden legacy HTML base presets on existing custom presets', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      customHtmlExportPresets: {
        'html-custom:legacy-base': {
          id: 'html-custom:legacy-base',
          name: '旧 base 样式',
          description: '旧 base 自定义 CSS',
          css: '.folia-html-article p { color: rgb(1, 2, 3); }',
          source: 'user',
          kind: 'custom',
          base: 'html-dacheng',
        },
      },
    }));

    expect(getSettings().customHtmlExportPresets['html-custom:legacy-base']?.base).toBe('html-dacheng');
  });

  it('filters disabled HTML export presets and falls back when the current preset is disabled', () => {
    setHtmlExportPreset('html-ai');

    setHtmlExportPresetEnabled('html-ai', false);

    expect(getHtmlExportPreset()).not.toBe('html-ai');
    expect(getSettings().disabledHtmlExportPresetIds).toContain('html-ai');
    expect(listEnabledHtmlExportPresets().map((preset) => preset.id)).not.toContain('html-ai');
  });

  it('keeps at least one enabled HTML export preset when all built-ins are disabled', () => {
    updateSettings({
      disabledHtmlExportPresetIds: [
        'html-wechat-style',
        'html-ai',
        'html-ip',
      ],
    });

    expect(getHtmlExportPreset()).toBe('html-wechat-style');
    expect(getSettings().disabledHtmlExportPresetIds).not.toContain('html-wechat-style');
    expect(listEnabledHtmlExportPresets()).toHaveLength(1);
  });

  it('limits standard users to two custom HTML export preset slots', () => {
    const first = customHtmlPreset('team-a', '团队 HTML A');
    const second = customHtmlPreset('team-b', '团队 HTML B');
    const third = customHtmlPreset('team-c', '团队 HTML C');

    addCustomHtmlExportPreset(first.id, first.preset);
    addCustomHtmlExportPreset(second.id, second.preset);

    expect(() => addCustomHtmlExportPreset(third.id, third.preset)).toThrow(CUSTOM_HTML_EXPORT_PRESET_LIMIT_MESSAGE);
    expect(Object.keys(getSettings().customHtmlExportPresets)).toEqual(['html-custom:team-a', 'html-custom:team-b']);
    expect(getHtmlExportPreset()).toBe('html-custom:team-b');
  });

  it('activates beta license codes and raises Word and HTML custom slot limits', () => {
    const firstWord = customPreset('licensed-word-a', '授权模板 A');
    const secondWord = customPreset('licensed-word-b', '授权模板 B');
    const thirdWord = customPreset('licensed-word-c', '授权模板 C');
    const firstHtml = customHtmlPreset('licensed-html-a', '授权 HTML A');
    const secondHtml = customHtmlPreset('licensed-html-b', '授权 HTML B');
    const thirdHtml = customHtmlPreset('licensed-html-c', '授权 HTML C');

    addCustomExportPreset(firstWord.id, firstWord.config);
    addCustomExportPreset(secondWord.id, secondWord.config);
    addCustomHtmlExportPreset(firstHtml.id, firstHtml.preset);
    addCustomHtmlExportPreset(secondHtml.id, secondHtml.preset);

    expect(getCustomExportPresetLimit()).toBe(2);
    expect(getCustomHtmlExportPresetLimit()).toBe(2);
    expect(canAddCustomExportPreset(thirdWord.id)).toBe(false);
    expect(canAddCustomHtmlExportPreset(thirdHtml.id)).toBe(false);

    const result = activateLicenseCode('ywxlaw');

    expect(result.ok).toBe(true);
    expect(getSettings().license).toMatchObject({
      status: 'active',
      plan: 'beta',
      codeLabel: 'YWXLAW',
      customExportPresetLimit: 6,
      customHtmlExportPresetLimit: 6,
    });
    expect(getCustomExportPresetLimit()).toBe(6);
    expect(getCustomHtmlExportPresetLimit()).toBe(6);
    expect(canAddCustomExportPreset(thirdWord.id)).toBe(true);
    expect(canAddCustomHtmlExportPreset(thirdHtml.id)).toBe(true);

    addCustomExportPreset(thirdWord.id, thirdWord.config);
    addCustomHtmlExportPreset(thirdHtml.id, thirdHtml.preset);

    expect(getSettings().customExportPresets[thirdWord.id]).toBeDefined();
    expect(getSettings().customHtmlExportPresets[thirdHtml.id]).toBeDefined();
  });

  it('rejects invalid beta license codes without changing slot limits', () => {
    const result = activateLicenseCode('bad-code');

    expect(result.ok).toBe(false);
    expect(result.message).toBe('内测码无效，请检查后重新输入。');
    expect(getSettings().license.status).toBe('inactive');
    expect(getCustomExportPresetLimit()).toBe(2);
    expect(getCustomHtmlExportPresetLimit()).toBe(2);
  });

  it('clears beta license state and returns to standard slot limits', () => {
    activateLicenseCode('ywxlaw');

    clearLicense();

    expect(getSettings().license.status).toBe('inactive');
    expect(getCustomExportPresetLimit()).toBe(2);
    expect(getCustomHtmlExportPresetLimit()).toBe(2);
  });

  it('normalizes tampered beta license state back to the known local beta limits', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      license: {
        status: 'active',
        plan: 'beta',
        codeLabel: 'YWXLAW',
        customExportPresetLimit: 999,
        customHtmlExportPresetLimit: 999,
      },
    }));

    expect(getSettings().license).toMatchObject({
      status: 'active',
      customExportPresetLimit: 6,
      customHtmlExportPresetLimit: 6,
    });
    expect(getCustomExportPresetLimit()).toBe(6);
    expect(getCustomHtmlExportPresetLimit()).toBe(6);
  });

  it('rejects persisted active beta license states with unknown code labels', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      license: {
        status: 'active',
        plan: 'beta',
        codeLabel: 'UNKNOWN-BETA-CODE',
        customExportPresetLimit: 8,
        customHtmlExportPresetLimit: 8,
      },
    }));

    expect(getSettings().license.status).toBe('inactive');
    expect(getCustomExportPresetLimit()).toBe(2);
    expect(getCustomHtmlExportPresetLimit()).toBe(2);
  });

  it('removes custom HTML presets and falls back to the default built-in preset', () => {
    const imported = customHtmlPreset('brief', '团队 HTML');

    addCustomHtmlExportPreset(imported.id, imported.preset);
    removeCustomHtmlExportPreset(imported.id);

    expect(getHtmlExportPreset()).toBe('html-wechat-style');
    expect(getSettings().customHtmlExportPresets['html-custom:brief']).toBeUndefined();
  });

  it('normalizes non-string WeChat custom CSS from persisted settings', () => {
    localStorage.setItem('folia-settings', JSON.stringify({
      wechatCustomCss: { css: 'bad' },
    }));

    expect(getSettings().wechatCustomCss).toBe('');
  });

  it('persists automatic update check preference while defaulting to enabled', () => {
    expect(getSettings().autoUpdateCheck).toBe(true);

    localStorage.setItem('folia-settings', JSON.stringify({
      autoUpdateCheck: false,
      exportPresetId: 'report',
    }));

    expect(getSettings()).toMatchObject({
      autoUpdateCheck: false,
      exportPresetId: 'report',
    });

    updateSettings({ autoUpdateCheck: true });

    expect(getSettings().autoUpdateCheck).toBe(true);
  });

  it('does not include the service plan preset in the default built-in list', () => {
    const presets = listPresets();

    expect(presets.map((preset) => preset.id)).toEqual(['legal', 'academic', 'report', 'minimal']);
    expect(presets.map((preset) => preset.name)).not.toContain('法律服务方案');
    expect(getSettings().exportPresetId).toBe('legal');
  });

  it('filters disabled presets and falls back when the current preset is disabled', () => {
    setExportPreset('academic');

    setExportPresetEnabled('academic', false);

    expect(getExportPreset()).not.toBe('academic');
    expect(getSettings().disabledExportPresetIds).toContain('academic');
    expect(listEnabledExportPresets().map((preset) => preset.id)).not.toContain('academic');
  });

  it('keeps at least one enabled preset when all presets are disabled', () => {
    updateSettings({
      disabledExportPresetIds: ['legal', 'academic', 'report', 'minimal'],
    });

    expect(getExportPreset()).toBe('legal');
    expect(getSettings().disabledExportPresetIds).not.toContain('legal');
    expect(listEnabledExportPresets()).toHaveLength(1);
  });

  it('stores custom export presets and falls back when one is removed', () => {
    const imported = importPresetFromJson(JSON.stringify({
      id: 'court-brief',
      name: '庭审提纲',
      description: '庭审提纲导出样式',
      base: 'legal',
      config: {
        fonts: { default: { name: '宋体', ascii: 'Times New Roman', size: 11 } },
      },
    }));

    addCustomExportPreset(imported.id, imported.config);

    expect(getExportPreset()).toBe('custom:court-brief');
    expect(getExportPresetConfig().name).toBe('庭审提纲');
    expect(getSettings().customExportPresets['custom:court-brief'].fonts.default.size).toBe(11);

    removeCustomExportPreset('custom:court-brief');

    expect(getExportPreset()).toBe('legal');
    expect(getSettings().customExportPresets['custom:court-brief']).toBeUndefined();
  });

  it('limits standard users to two custom export preset slots', () => {
    const first = customPreset('team-a', '团队模板 A');
    const second = customPreset('team-b', '团队模板 B');
    const third = customPreset('team-c', '团队模板 C');

    addCustomExportPreset(first.id, first.config);
    addCustomExportPreset(second.id, second.config);

    expect(() => addCustomExportPreset(third.id, third.config)).toThrow(CUSTOM_EXPORT_PRESET_LIMIT_MESSAGE);
    expect(Object.keys(getSettings().customExportPresets)).toEqual(['custom:team-a', 'custom:team-b']);
    expect(getExportPreset()).toBe('custom:team-b');
  });

  it('keeps historical over-limit custom presets readable but blocks new slots', () => {
    const first = customPreset('history-a', '历史模板 A');
    const second = customPreset('history-b', '历史模板 B');
    const third = customPreset('history-c', '历史模板 C');
    const next = customPreset('history-d', '历史模板 D');
    const customExportPresets = {
      [first.id]: first.config,
      [second.id]: second.config,
      [third.id]: third.config,
    } as Record<CustomPresetId, PresetConfig>;

    localStorage.setItem('folia-settings', JSON.stringify({
      exportPresetId: third.id,
      customExportPresets,
    }));

    expect(Object.keys(getSettings().customExportPresets)).toHaveLength(3);
    expect(getExportPreset()).toBe(third.id);
    expect(listPresets(getSettings().customExportPresets).map((preset) => preset.id)).toContain(third.id);

    expect(() => addCustomExportPreset(next.id, next.config)).toThrow(CUSTOM_EXPORT_PRESET_LIMIT_MESSAGE);
    expect(Object.keys(getSettings().customExportPresets)).toHaveLength(3);
  });

  it('removes custom presets and hides built-in presets through a unified remove action', () => {
    const imported = importPresetFromJson(JSON.stringify({
      id: 'team-brief',
      name: '团队模板',
      description: '团队统一导出样式',
      base: 'legal',
      config: {
        fonts: { default: { name: '宋体', ascii: 'Times New Roman', size: 11 } },
      },
    }));

    addCustomExportPreset(imported.id, imported.config);
    removeExportPreset('custom:team-brief');
    removeExportPreset('report');

    expect(getSettings().customExportPresets['custom:team-brief']).toBeUndefined();
    expect(getSettings().disabledExportPresetIds).toContain('report');
    expect(listEnabledExportPresets().map((preset) => preset.id)).not.toContain('report');
  });

  describe('themes (ISS-191)', () => {
    it('defaults themeId to builtin:light with empty custom theme presets', () => {
      const settings = getSettings();
      expect(settings.themeId).toBe('builtin:light');
      expect(settings.customThemePresets).toEqual([]);
      expect(settings.disabledThemePresetIds).toEqual([]);
      expect(getCustomThemePresetCount()).toBe(0);
      expect(getCustomThemePresetLimit()).toBe(2);
    });

    it('migrates legacy theme:dark to themeId:builtin:dark', () => {
      localStorage.setItem('folia-settings', JSON.stringify({ theme: 'dark' }));
      expect(getSettings().themeId).toBe('builtin:dark');
      expect(getSettings().theme).toBe('dark');
    });

    it('migrates missing legacy theme to builtin:light', () => {
      localStorage.setItem('folia-settings', JSON.stringify({}));
      expect(getSettings().themeId).toBe('builtin:light');
    });

    it('keeps themeId as authoritative when both legacy and new fields coexist', () => {
      localStorage.setItem('folia-settings', JSON.stringify({
        theme: 'dark',
        themeId: 'builtin:sepia',
      }));
      expect(getSettings().themeId).toBe('builtin:sepia');
    });

    it('falls back to builtin:light when themeId points at a missing custom theme', () => {
      localStorage.setItem('folia-settings', JSON.stringify({
        themeId: 'custom:gone',
      }));
      expect(getSettings().themeId).toBe('builtin:light');
    });

    it('limits standard users to two custom theme preset slots and throws on overflow', () => {
      const first = customThemePreset('team-a', '主题 A');
      const second = customThemePreset('team-b', '主题 B');
      const third = customThemePreset('team-c', '主题 C');

      addCustomThemePreset(first);
      addCustomThemePreset(second);
      expect(getCustomThemePresetCount()).toBe(2);
      expect(canAddCustomThemePreset(third.id)).toBe(false);

      expect(() => addCustomThemePreset(third)).toThrow(CUSTOM_THEME_PRESET_LIMIT_MESSAGE);
      expect(getSettings().themeId).toBe(second.id);
    });

    it('lets the same id overwrite the existing entry without consuming a new slot', () => {
      const first = customThemePreset('team-a', '主题 A');
      const second = customThemePreset('team-a', '主题 A 修订');

      addCustomThemePreset(first);
      expect(() => addCustomThemePreset(second)).not.toThrow();
      expect(getCustomThemePresetCount()).toBe(1);
      expect(getSettings().customThemePresets[0].name).toBe('主题 A 修订');
    });

    it('activates beta license code and raises the custom theme slot limit to 8', () => {
      const first = customThemePreset('team-a', '主题 A');
      const second = customThemePreset('team-b', '主题 B');
      const third = customThemePreset('team-c', '主题 C');
      addCustomThemePreset(first);
      addCustomThemePreset(second);
      expect(() => addCustomThemePreset(third)).toThrow(CUSTOM_THEME_PRESET_LIMIT_MESSAGE);

      const result = activateLicenseCode('ywxlaw');
      expect(result.ok).toBe(true);
      expect(getCustomThemePresetLimit()).toBe(3);
      expect(canAddCustomThemePreset(third.id)).toBe(true);

      addCustomThemePreset(third);
      expect(getSettings().customThemePresets.find((p) => p.id === third.id)).toBeDefined();
    });

    it('removes a custom theme and falls back to builtin:light when it was active', () => {
      const preset = customThemePreset('team-a', '主题 A');
      addCustomThemePreset(preset);
      expect(getSettings().themeId).toBe(preset.id);

      removeCustomThemePreset(preset.id);
      expect(getSettings().themeId).toBe('builtin:light');
      expect(getSettings().customThemePresets).toEqual([]);
    });

    it('preserves the active theme when removing a different custom theme', () => {
      const a = customThemePreset('team-a', '主题 A');
      const b = customThemePreset('team-b', '主题 B');
      addCustomThemePreset(a);
      addCustomThemePreset(b);
      removeCustomThemePreset(a.id);
      expect(getSettings().themeId).toBe(b.id);
    });

    it('disables and re-enables custom themes via the enabled flag', () => {
      const preset = customThemePreset('team-a', '主题 A');
      addCustomThemePreset(preset);
      setCustomThemePresetEnabled(preset.id, false);
      expect(getSettings().disabledThemePresetIds).toContain(preset.id);
      expect(getSettings().themeId).toBe('builtin:light');

      setCustomThemePresetEnabled(preset.id, true);
      expect(getSettings().disabledThemePresetIds).not.toContain(preset.id);
    });

    it('normalizes non-array custom theme presets and drops invalid entries', () => {
      localStorage.setItem('folia-settings', JSON.stringify({
        themeId: 'custom:persisted',
        customThemePresets: [
          { id: 'custom:persisted', name: '已存主题', css: '.a{}', createdAt: '2026-08-14T00:00:00Z' },
          { id: 'builtin:light', name: 'x', css: 'y', createdAt: 'z' },
          { id: 'custom:bad', css: 'no name', createdAt: '2026-08-14T00:00:00Z' },
          'oops',
          null,
        ],
      }));

      const settings = getSettings();
      expect(settings.customThemePresets).toHaveLength(1);
      expect(settings.customThemePresets[0].id).toBe('custom:persisted');
      expect(settings.themeId).toBe('custom:persisted');
    });
  });
});
