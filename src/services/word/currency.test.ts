// @vitest-environment node
import 'vditor/dist/js/lute/lute.min.js';
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { markdownToDocx } from './parser';
import { parseFormattedText } from './formatter';

type Lute = { Md2HTML(markdown: string): string };
const engine = (globalThis as unknown as { Lute: { New(): Lute } }).Lute.New();
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
Object.assign(globalThis, {
  document: dom.window.document,
  window: dom.window,
  DOMParser: dom.window.DOMParser,
  Node: dom.window.Node,
  Element: dom.window.Element,
});
async function wordText(markdown: string): Promise<string> {
  const blob = await markdownToDocx(markdown);
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const xml = await zip.file('word/document.xml')!.async('string');
  const doc = new dom.window.DOMParser().parseFromString(xml, 'application/xml');
  return Array.from(doc.getElementsByTagNameNS('*', 't'), (node) => node.textContent).join('');
}

describe('Word inline currency and math parity', () => {
  it.each([
    ['货款 $100，运费 $200。', '货款 $100，运费 $200。'],
    ['USD $12.50 and $30.00.', 'USD $12.50 and $30.00.'],
    ['价格 $5.00/$6.00', '价格 $5.00/$6.00'],
    ['单项 $300。', '单项 $300。'],
    ['价格 $100；公式 $x+y$；价格 $200。', '价格 $100；公式 x+y；价格 $200。'],
    ['金额 $100，公式 $x$。', '金额 $100，公式 x。'],
    ['公式 $x$2', '公式 $x$2'],
    ['数字起始表达式 $1+2$', '数字起始表达式 $1+2$'],
    ['公式 $x + 1$，$z=2$。', '公式 x + 1，z=2。'],
    ['价格 \\$100，运费 \\$200。', '价格 $100，运费 $200。'],
    ['字面 \\$x$；公式 $y+z$。', '字面 $x；公式 y+z$。'],
    ['公式 $x\\$y$。', '公式 x\\$y。'],
    [String.raw`价格 \\$100 和 \\\$200`, String.raw`价格 \$100 和 \$200`],
    [String.raw`公式 \\$x+y$`, String.raw`公式 \x+y`],
    ['公式 $x$2 and $y$', '公式 x$2 and y$'],
    ['公式 $ 1+2 $。', '公式  1+2 。'],
  ])('preserves rendered document text: %s', async (source, expected) => {
    const preview = dom.window.document.createElement('div');
    preview.innerHTML = engine.Md2HTML(source);
    expect(preview.textContent?.trim()).toBe(expected);
    expect(await wordText(source)).toBe(expected);
  });

  it('only applies math styling to math content, not currency amounts', () => {
    const parts = parseFormattedText('USD $100 and $200; $x+y$');
    expect(parts.filter((part) => part.formats.math).map((part) => part.text)).toEqual(['x+y']);
    expect(parts.map((part) => part.text).join('')).toBe('USD $100 and $200; x+y');
  });
});
