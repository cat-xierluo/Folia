// @vitest-environment node
import 'vditor/dist/js/lute/lute.min.js';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { getPreset } from './config';
import { markdownToDocx } from './parser';
import { convertQuotesToChinese } from './formatter';
import type { PresetConfig } from './types';

const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
Object.assign(globalThis, {
  document: dom.window.document,
  window: dom.window,
  DOMParser: dom.window.DOMParser,
  Node: dom.window.Node,
  Element: dom.window.Element,
});
const lute = (globalThis as unknown as { Lute: { New(): { Md2HTML(source: string): string } } }).Lute.New();

async function readWord(markdown: string, preset: PresetConfig = getPreset('legal')) {
  const blob = await markdownToDocx(markdown, preset);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml')!.async('string');
  const parsed = new dom.window.DOMParser().parseFromString(xml, 'application/xml');
  const paragraphs = Array.from(parsed.getElementsByTagNameNS('*', 'p'), (p) =>
    Array.from(p.getElementsByTagNameNS('*', 't'), (text) => text.textContent).join(''));
  const relations = new dom.window.DOMParser().parseFromString(
    await zip.file('word/_rels/document.xml.rels')!.async('string'), 'application/xml',
  );
  const links = Array.from(relations.getElementsByTagNameNS('*', 'Relationship'))
    .filter((link) => link.getAttribute('Type')?.endsWith('/hyperlink'))
    .map((link) => link.getAttribute('Target'));
  return { paragraphs, links, parsed };
}

describe('Word quote typography preserves literal syntax values', () => {
  it.each([
    ['正文 "甲方" 与 `status = \'ready\'`。', '正文 “甲方” 与 status = \'ready\'。'],
    ['调用 `document.getElementById("case")`。', '调用 document.getElementById("case")。'],
    ['数学 $f\'(x)$。', '数学 f\'(x)。'],
    ['"跨**强调**文字"。', '“跨强调文字”。'],
    ['\'前 `token \'one` 后\'。', '‘前 token \'one 后’。'],
    ['"前 `token "one` 后"。', '“前 token "one 后”。'],
  ])('preserves literal content and prose typography: %s', async (source, expected) => {
    const word = await readWord(source);
    expect(word.paragraphs).toEqual([expected]);
  });

  it('preserves native relationship target while converting visible link label and prose', async () => {
    const target = 'https://example.invalid/party\'s-agreement';
    const source = '\'前 ["协议"](' + target + ') 后\'。';
    const preview = dom.window.document.createElement('div');
    preview.innerHTML = lute.Md2HTML(source);
    expect(preview.querySelector('a')?.getAttribute('href')).toBe(target);
    const word = await readWord(source);
    expect(word.links).toEqual([target]);
    expect(word.paragraphs).toEqual(['‘前 “协议” 后’。']);
  });

  it('retains default prose quote conversion and respects explicit opt-out', async () => {
    expect(convertQuotesToChinese('"甲方" 与 \'乙方\'')).toBe('“甲方” 与 ‘乙方’');
    const preset = { ...getPreset('legal'), quotes: { convert_to_chinese: false } };
    const source = '"前 `token "one` 后"。 [\'协议\'](https://example.invalid/party\'s-agreement)';
    const word = await readWord(source, preset);
    expect(word.paragraphs).toEqual(['"前 token "one 后"。 \'协议\'']);
    expect(word.links).toEqual(['https://example.invalid/party\'s-agreement']);
  });

  it('preserves quoted literal code in Markdown table cells', async () => {
    const markdown = '| 项目 | 值 |\n| --- | --- |\n| "参数" | `code = "A"` |';
    expect((await readWord(markdown)).paragraphs).toEqual(['项目', '值', '“参数”', 'code = "A"']);
  });

  it('preserves quoted literal code and preformatted whitespace in real HTML table cells', async () => {
    const html = '<table><tr><td><code>value = "A"</code></td><td><pre>  status = \'ready\'</pre></td></tr></table>';
    const word = await readWord(html);
    expect(word.parsed.getElementsByTagNameNS('*', 'tbl')).toHaveLength(1);
    expect(word.paragraphs).toEqual(['value = "A"', '  status = \'ready\'']);
  });

  it('does not change preexisting fenced code literal behavior', async () => {
    const word = await readWord('```text\nx = "A"\n```');
    expect(word.paragraphs.some((text) => text.includes('x = "A"'))).toBe(true);
  });
});
