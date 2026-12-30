import { describe, expect, it } from 'vitest';
import { Document, Packer, Paragraph, Table, TableCell, TableRow, TextRun } from 'docx';
import { convertDocxToHtml, normalizeWordPreviewTables } from './docxPreviewService';

function compactHtml(html: string): string {
  return html.replace(/>\s+</g, '><').trim();
}

describe('normalizeWordPreviewTables', () => {
  it('keeps the first header-like row and converts later body headers to data cells', () => {
    const html = compactHtml(normalizeWordPreviewTables(`
      <table>
        <tr><th>序号</th><th>证据名称</th></tr>
        <tr><th>1</th><th class="body-cell">付款记录</th></tr>
      </table>
    `));

    expect(html).toContain('<tr><th>序号</th><th>证据名称</th></tr>');
    expect(html).toContain('<tr><td>1</td><td class="body-cell">付款记录</td></tr>');
  });

  it('preserves explicit thead cells and normalizes tbody cells', () => {
    const html = compactHtml(normalizeWordPreviewTables(`
      <table>
        <thead>
          <tr><th colspan="2">表头</th></tr>
        </thead>
        <tbody>
          <tr><th rowspan="2">1</th><th>较长正文</th></tr>
          <tr><th>继续正文</th></tr>
        </tbody>
      </table>
    `));

    expect(html).toContain('<thead><tr><th colspan="2">表头</th></tr></thead>');
    expect(html).toContain('<tbody><tr><td rowspan="2">1</td><td>较长正文</td></tr><tr><td>继续正文</td></tr></tbody>');
  });

  it('moves body rows out of a thead-only table emitted by docx conversion', () => {
    const html = compactHtml(normalizeWordPreviewTables(`
      <table>
        <thead>
          <tr><th><strong>序号</strong></th><th><strong>证据名称</strong></th></tr>
          <tr><th>1</th><th>付款记录</th></tr>
        </thead>
      </table>
    `));

    expect(html).toContain('<thead><tr><th><strong>序号</strong></th><th><strong>证据名称</strong></th></tr></thead>');
    expect(html).toContain('<tbody><tr><td>1</td><td>付款记录</td></tr></tbody>');
  });
});


describe('convertDocxToHtml real document compatibility', () => {
  it('converts a synthesized DOCX with text and a table through Mammoth and DOMPurify', async () => {
    const input = new Document({
      sections: [{
        children: [
          new Paragraph({ children: [new TextRun({ text: '合成证据清单', bold: true })] }),
          new Paragraph('普通正文 <script>不是可执行标签</script>'),
          new Table({
            rows: [
              new TableRow({ children: [new TableCell({ children: [new Paragraph('序号')] }), new TableCell({ children: [new Paragraph('证据名称')] })] }),
              new TableRow({ children: [new TableCell({ children: [new Paragraph('1')] }), new TableCell({ children: [new Paragraph('付款记录')] })] }),
            ],
          }),
        ],
      }],
    });
    const bytes = await Packer.toBuffer(input);
    const arrayBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(arrayBuffer).set(bytes);
    const html = await convertDocxToHtml(arrayBuffer);
    const surface = document.createElement('div');
    surface.innerHTML = html;
    expect(surface.querySelector('strong')?.textContent).toBe('合成证据清单');
    expect(surface.querySelectorAll('table tr')).toHaveLength(2);
    expect(surface.querySelector('table')?.textContent).toContain('付款记录');
    expect(surface.textContent).toContain('<script>不是可执行标签</script>');
    expect(surface.querySelector('script')).toBeNull();
  });
});
