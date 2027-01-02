// TOC ids remain stable for Folia's own outline. Keep the renderer's original
// heading id out of the DOM so rebinding cannot confuse it with a toc-N id.
type HeadingBinding = {
  originalId: string;
  tocId: string;
  text: string | null;
  kind: 'ir' | 'markdown' | 'html';
};

const headingBindings = new WeakMap<Element, HeadingBinding>();
const headingSelector = 'h1, h2, h3, h4, h5, h6';

function isBoundTocId(id: string, binding: HeadingBinding): boolean {
  // The IR renderer's outline pass can append its local child index.
  return id === binding.tocId || (binding.kind === 'ir' && id.replace(/_\d+$/, '') === binding.tocId);
}

function irAliases(id: string): string[] {
  if (!id.startsWith('ir-')) return [];
  // Vditor adds an underscore and child index after generating a Lute slug.
  // Lute itself normalizes heading underscores to hyphens.
  const slug = id.slice(3).replace(/_\d+$/, '');
  return [id, slug];
}

export function unbindHeadingTocId(heading: HTMLElement): void {
  const binding = headingBindings.get(heading);
  if (binding && isBoundTocId(heading.id, binding)) {
    if (heading.textContent === binding.text && binding.originalId) heading.id = binding.originalId;
    else heading.removeAttribute('id');
  }
  if (!binding && heading.hasAttribute('data-folia-toc-anchor') && /^toc-\d+(?:_\d+)?$/.test(heading.id)) {
    heading.removeAttribute('id');
  }
  headingBindings.delete(heading);
}

export function bindHeadingTocId(heading: HTMLElement, tocId: string, kind: HeadingBinding['kind']): void {
  unbindHeadingTocId(heading);
  // A renderer may clone a node bearing the previous outline id rather than
  // supplying a fresh id. Do not mistake that id for an original alias.
  const originalId = heading.id === tocId ? '' : heading.id;
  headingBindings.set(heading, { originalId, tocId, text: heading.textContent, kind });
  heading.id = tocId;
}

function renderedAliases(heading: Element): { ids: string[]; markdown: boolean } {
  const binding = headingBindings.get(heading);
  if (binding && isBoundTocId(heading.id, binding)) {
    if (heading.textContent !== binding.text) return { ids: [], markdown: false };
    const id = binding.originalId;
    return {
      ids: id ? (binding.kind === 'ir' ? irAliases(id) : [id]) : [],
      markdown: binding.kind !== 'html',
    };
  }
  // Before the outline has bound the heading, IR already has its renderer id.
  if (heading.classList.contains('vditor-ir__node') && heading.id.startsWith('ir-')) {
    return { ids: irAliases(heading.id), markdown: true };
  }
  return { ids: [], markdown: false };
}

/** Resolve only within the current document; do not use an interpolated selector. */
export function resolveDocumentAnchor(root: ParentNode, href: string): Element | null {
  const fragment = href.trim();
  if (!fragment.startsWith('#') || fragment.length === 1) return null;
  let id = fragment.slice(1);
  try { id = decodeURIComponent(id); } catch { /* keep the literal id */ }

  const direct = Array.from(root.querySelectorAll('[id]')).find((element) => element.id === id);
  if (direct) return direct;

  const headings = Array.from(root.querySelectorAll(headingSelector)).map((element) => ({
    element, ...renderedAliases(element),
  }));
  const exact = headings.find((heading) => heading.ids.includes(id));
  if (exact) return exact.element;

  // Common Markdown fragments use lowercase heading ids. Only use the
  // renderer-derived alias when it identifies one heading unambiguously.
  const lowercase = id.toLowerCase();
  const folded = headings.filter((heading) => heading.markdown
    && heading.ids.some((alias) => alias.toLowerCase() === lowercase));
  return folded.length === 1 ? folded[0].element : null;
}

export function scrollToDocumentAnchor(root: ParentNode | null | undefined, href: string): void {
  if (!root) return;
  resolveDocumentAnchor(root, href)?.scrollIntoView({ block: 'start' });
}
