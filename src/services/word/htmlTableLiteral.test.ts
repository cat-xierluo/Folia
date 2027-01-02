// @vitest-environment node
import 'vditor/dist/js/lute/lute.min.js';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { findHtmlTableBlocks, classifyHtmlTableBlocks, replaceHtmlTableBlock } from '../htmlTableBlockService';
import { prefersStableHtmlPreview } from '../documentViewMode';
import { markdownToDocx } from './parser';
import { DEFAULT_PRESET_ID, getPreset } from './config';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
Object.assign(globalThis, {
  document: dom.window.document,
  window: dom.window,
  DOMParser: dom.window.DOMParser,
  Node: dom.window.Node,
  Element: dom.window.Element,
});
const lute = (globalThis as unknown as { Lute: { New(): { Md2HTML(source: string): string } } }).Lute.New();
const sample = '<table><tr><td>示例</td></tr></table>';
const actual = '<table><tr><td>实际数据</td></tr></table>';
const literal = '代码片段：`' + sample + '`，请保留。';

function preview(source: string) {
  const root = dom.window.document.createElement('div');
  root.innerHTML = lute.Md2HTML(source);
  return root;
}

async function bodyItems(source: string) {
  const blob = await markdownToDocx(source);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml')!.async('string');
  const doc = new dom.window.DOMParser().parseFromString(xml, 'application/xml');
  return Array.from(doc.getElementsByTagNameNS('*', 'body')[0].children)
    .filter((item) => item.localName === 'p' || item.localName === 'tbl')
    .map((item) => ({
      kind: item.localName,
      text: Array.from(item.getElementsByTagNameNS('*', 't'), (node) => node.textContent).join(''),
      codeFonts: Array.from(item.getElementsByTagNameNS('*', 'rFonts'), (node) => node.getAttribute('w:ascii')),
    }));
}

describe('literal HTML table source ranges', () => {
  it.each([
    literal,
    '说明 ``' + sample.replace('示例', '`示例`') + '`` 完成。',
    '说明 `第一行\n第二行 ' + sample + '\n末尾` 完成。',
    '说明 `第一行\r\n第二行 ' + sample + '\r\n末尾` 完成。',
  ])('does not extract a table from an actual inline code span: %j', (source) => {
    const rendered = preview(source);
    expect(rendered.querySelectorAll('table')).toHaveLength(0);
    expect(rendered.querySelector('code')?.textContent).toContain('<table>');
    expect(findHtmlTableBlocks(source)).toEqual([]);
    expect(prefersStableHtmlPreview(source, 'markdown')).toBe(false);
  });

  it('retains original raw table identity and replacement range after a code sample', () => {
    const source = literal + '\n\n' + actual + '\n\n尾注';
    const blocks = findHtmlTableBlocks(source);
    expect(preview(source).querySelectorAll('table')).toHaveLength(1);
    expect(blocks).toEqual([{ index: 0, start: source.indexOf(actual), end: source.indexOf(actual) + actual.length, html: actual }]);
    expect(classifyHtmlTableBlocks(source).simple).toHaveLength(1);
    expect(replaceHtmlTableBlock(source, 0, actual.replace('实际数据', '已更新'))).toBe(literal + '\n\n' + actual.replace('实际数据', '已更新') + '\n\n尾注');
    expect(prefersStableHtmlPreview(source, 'markdown')).toBe(true);
  });

  it('does not treat an escaped or unclosed backtick as an inline code span', () => {
    for (const prefix of ['说明 \\`', '说明 `']) {
      const source = prefix + actual;
      expect(preview(source).querySelectorAll('table')).toHaveLength(1);
      expect(findHtmlTableBlocks(source).map((block) => block.html)).toEqual([actual]);
    }
  });

  it('does not let literal template tag samples swallow a real table between them', () => {
    const source = '说明 `<template>`\n\n' + actual + '\n\n说明 `</template>`';
    expect(preview(source).querySelectorAll('table')).toHaveLength(1);
    expect(findHtmlTableBlocks(source).map((block) => block.html)).toEqual([actual]);
  });

  it('does not remove raw HTML table cell containing literal backtick text', () => {
    const source = actual.replace('实际数据', '`实际数据`');
    expect(findHtmlTableBlocks(source).map((block) => block.html)).toEqual([source]);
  });
});

describe('literal HTML table export to DOCX', () => {
  const expected = '代码片段：' + sample + '，请保留。';
  it('creates one paragraph, retains literal source and inline code styling', async () => {
    const items = await bodyItems(literal);
    expect(items.map(({ kind, text }) => ({ kind, text }))).toEqual([{ kind: 'p', text: expected }]);
    expect(items[0].codeFonts).toContain(getPreset(DEFAULT_PRESET_ID).inline_code.font);
  });

  it('exports literal source and exactly the real table in mixed Markdown', async () => {
    const items = await bodyItems(literal + '\n\n' + actual + '\n\n尾注');
    expect(items.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: 'p', text: expected },
      { kind: 'tbl', text: '实际数据' },
      { kind: 'p', text: '尾注' },
    ]);
  });

  it('preserves a real table surrounded by literal template tags', async () => {
    const items = await bodyItems('说明 `<template>`\n\n' + actual + '\n\n说明 `</template>`');
    expect(items.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: 'p', text: '说明 <template>' },
      { kind: 'tbl', text: '实际数据' },
      { kind: 'p', text: '说明 </template>' },
    ]);
  });
});
