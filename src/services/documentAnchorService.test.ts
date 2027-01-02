import { describe, expect, it } from 'vitest';
import { bindHeadingTocId, resolveDocumentAnchor, unbindHeadingTocId } from './documentAnchorService';
import { bindRenderedTocHeadings } from './tocService';

function editor(html: string): HTMLDivElement {
  const host = document.createElement('div');
  host.innerHTML = '<div class="vditor-ir"><pre class="vditor-reset">' + html + '</pre></div>';
  return host;
}

describe('document anchor resolution', () => {
  it('keeps IR renderer aliases while preserving the outline ids across repeated bindings', () => {
    const host = editor('<h1 id="ir-Intro_0">Intro</h1><h2 id="ir-Appendix_42">Appendix</h2><h2 id="ir-附录_78">附录</h2>');
    const toc = ['Intro', 'Appendix', '附录'].map((text, index) => ({
      level: index === 0 ? 1 : 2, text, id: 'toc-' + index,
    }));
    for (let i = 0; i < 3; i++) {
      const nodes = bindRenderedTocHeadings(host, toc);
      expect(nodes.map(node => node.id)).toEqual(['toc-0', 'toc-1', 'toc-2']);
      expect(resolveDocumentAnchor(host, '#toc-1')).toBe(nodes[1]);
      expect(resolveDocumentAnchor(host, '#Appendix')).toBe(nodes[1]);
      expect(resolveDocumentAnchor(host, '#appendix')).toBe(nodes[1]);
      expect(resolveDocumentAnchor(host, '#ir-Appendix_42')).toBe(nodes[1]);
      nodes[1].id = 'toc-1_42';
      expect(resolveDocumentAnchor(host, '#%E9%99%84%E5%BD%95')).toBe(nodes[2]);
    }
  });

  it('resolves case-folded Markdown aliases only if unique, and exact form wins', () => {
    const host = editor('<h2 id="ir-Appendix">Appendix</h2><h2 id="ir-APPENDIX">APPENDIX</h2><h2 id="ir-Appendix-">Appendix</h2>');
    const nodes = [...host.querySelectorAll<HTMLElement>('h2')];
    nodes.forEach((node, i) => bindHeadingTocId(node, 'toc-' + i, 'ir'));
    expect(resolveDocumentAnchor(host, '#Appendix')).toBe(nodes[0]);
    expect(resolveDocumentAnchor(host, '#APPENDIX')).toBe(nodes[1]);
    expect(resolveDocumentAnchor(host, '#appendix')).toBeNull();
    expect(resolveDocumentAnchor(host, '#appendix-')).toBe(nodes[2]);
  });

  it('does not resolve stale aliases after a live heading update or bind shifted ids', () => {
    const host = editor('<h2 id="ir-Before">Before</h2><h2 id="ir-Other">Other</h2>');
    const [heading, other] = [...host.querySelectorAll<HTMLElement>('h2')];
    bindHeadingTocId(heading, 'toc-0', 'ir');
    heading.textContent = 'After';
    expect(resolveDocumentAnchor(host, '#Before')).toBeNull();
    heading.id = 'ir-After';
    bindHeadingTocId(heading, 'toc-1', 'ir');
    bindHeadingTocId(other, 'toc-0', 'ir');
    expect(resolveDocumentAnchor(host, '#After')).toBe(heading);
    expect(resolveDocumentAnchor(host, '#Before')).toBeNull();
    expect(resolveDocumentAnchor(host, '#toc-0')).toBe(other);
    unbindHeadingTocId(heading);
    expect(heading.id).toBe('ir-After');
  });

  it('keeps explicit HTML heading and non-heading ids exact, with scoped lookup and literal decoding', () => {
    const root = document.createElement('div');
    root.innerHTML = '<h2 id="Explicit">HTML</h2><p id="a.b[1]">Target</p><p id="bad%ZZ">Literal</p>';
    const heading = root.querySelector('h2')!;
    bindHeadingTocId(heading, 'toc-0', 'html');
    expect(resolveDocumentAnchor(root, '#Explicit')).toBe(heading);
    expect(resolveDocumentAnchor(root, '#explicit')).toBeNull();
    expect(resolveDocumentAnchor(root, '#a.b%5B1%5D')).toBe(root.querySelector('p'));
    expect(resolveDocumentAnchor(root, '#bad%ZZ')).toBe(root.querySelectorAll('p')[1]);
    const other = document.createElement('div');
    other.innerHTML = '<p id="outside">Other document</p>';
    document.body.append(other, root);
    expect(resolveDocumentAnchor(root, '#outside')).toBeNull();
    expect(resolveDocumentAnchor(root, '#')).toBeNull();
    root.remove();
    other.remove();
  });
});
