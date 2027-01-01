// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { createHtmlExportResult } from './wechatPreviewService';
import { extractPlainTextFromSafeHtml } from './htmlExportPlainText';

function plain(html: string) {
  return createHtmlExportResult('', html).plainText;
}

describe('HTML export plain-text structural fidelity', () => {
  it('keeps paragraph, heading and hard-break boundaries while collapsing ordinary inline spaces', () => {
    expect(plain('<h1>证据索引</h1>\n<p>第一行<br>\n第二行</p>\n<p>段落二   <strong>金额</strong></p>'))
      .toBe('证据索引\n第一行\n第二行\n段落二 金额');
  });

  it('separates actual table rows and cells, including meaningful empty cells', () => {
    expect(plain('<table><thead><tr><th>项目</th><th>金额</th><th>备注</th></tr></thead><tbody>'
      + '<tr><td>合同</td><td>100</td><td></td></tr><tr><td></td><td>200</td><td>待定</td></tr><tr><td></td><td></td><td></td></tr></tbody></table><p>结束</p>'))
      .toBe('项目\t金额\t备注\n合同\t100\t\n\t200\t待定\n\t\t\n结束');
  });

  it('retains a caption when the already-sanitized fragment contains one', () => {
    expect(extractPlainTextFromSafeHtml('<table><caption>目录</caption><tr><td>合同</td><td>100</td></tr></table>'))
      .toBe('目录\n合同\t100');
  });

  it('preserves code indentation and newlines, omitting only the generated trailing code spacer', () => {
    const code = 'if ready:\n    review()\n\tarchive()\n';
    expect(plain('<p>说明</p><pre><code style="max-height: 680px">' + code + '</code><span>\u200b</span></pre><p>结束</p>'))
      .toBe('说明\n' + code + '结束');
  });

  it('preserves meaningful spaces and zero-width characters inside code, and raw pre markup', () => {
    expect(plain('<pre>  literal <code>\u200bA\t B</code><br>  next</pre>'))
      .toBe('  literal \u200bA\t B\n  next');
    expect(plain('<p>甲&nbsp;乙\u200b丙</p>')).toBe('甲\u00a0乙\u200b丙');
    expect(plain('<pre><code>原文</code><span>\u200b</span></pre>')).toBe('原文\u200b');
  });

  it('preserves consecutive hard breaks and separates list items without inventing text', () => {
    expect(plain('<p>甲<br><br>乙</p><ol><li>一</li><li>二</li></ol>'))
      .toBe('甲\n\n乙\n一\n二');
  });

  it('does not duplicate text from nested ordinary blocks or create whitespace between inline runs', () => {
    expect(plain('<section>\n<div><p>上<strong>款</strong></p><blockquote><p>引用</p></blockquote></div>\n</section>'))
      .toBe('上款\n引用');
  });

  it('preserves explicit empty paragraphs and interleaved tables without adding wrapper gaps', () => {
    expect(plain('<p>前言</p><p></p><div></div><table><tr><td>A</td><td>B</td></tr></table>'
      + '<p>中间</p><table><tr><td>C</td><td><p>D</p><p>E</p></td></tr></table><p>尾注</p>'))
      .toBe('前言\n\nA\tB\n中间\nC\tD\nE\n尾注');
  });

  it('does not modify rich HTML or preview structure when producing plain text', () => {
    const result = createHtmlExportResult('', '<p>甲<br>乙</p><table><tr><td>100</td><td>200</td></tr></table><pre><code>  test\n</code></pre>');
    const preview = document.createElement('div');
    preview.innerHTML = result.previewHtml;
    expect(preview.querySelector('br')).not.toBeNull();
    expect(preview.querySelectorAll('td')).toHaveLength(2);
    expect(preview.querySelector('pre')?.textContent).toBe('  test\n');
    const exported = new DOMParser().parseFromString(result.clipboardHtml, 'text/html');
    expect(exported.querySelectorAll('td')).toHaveLength(2);
    expect(exported.querySelector('pre')?.textContent).toBe('  test\n');
  });
});
