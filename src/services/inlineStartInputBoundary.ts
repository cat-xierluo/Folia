const OWNER = 'span.vditor-ir__node[data-type="strong"], span.vditor-ir__node[data-type="em"]';
const MARKER = '.vditor-ir__marker--bi';

interface InlineStart {
  owner: HTMLElement;
  marker: HTMLElement;
  body: HTMLElement;
  text: Text;
}

/** Only a simple bold/italic node at the beginning of a Markdown paragraph.
 * Leave nested formatting and explicit marker edits untouched. */
function getInlineStart(ir: HTMLElement, node: Node): InlineStart | undefined {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  const owner = element?.closest<HTMLElement>(OWNER);
  if (!owner || owner.parentElement?.tagName !== 'P' || !ir.contains(owner)) return;
  for (let sibling = owner.previousSibling; sibling; sibling = sibling.previousSibling) {
    if (sibling.nodeType !== Node.TEXT_NODE || sibling.textContent !== '') return;
  }
  const meaningfulChildren = Array.from(owner.childNodes).filter((child) =>
    child.nodeType !== Node.TEXT_NODE || child.textContent !== '');
  const [marker, body, closing] = meaningfulChildren;
  const delimiters = owner.dataset.type === 'strong' ? ['**', '__'] : ['*', '_'];
  if (meaningfulChildren.length !== 3
      || !(marker instanceof HTMLElement) || !marker.matches(MARKER)
      || !delimiters.includes(marker.textContent ?? '')
      || !(body instanceof HTMLElement) || body.tagName !== owner.dataset.type?.toUpperCase()
      || !(closing instanceof HTMLElement) || !closing.matches(MARKER)
      || closing.textContent !== marker.textContent
      || !Array.from(body.childNodes).every((child) => child.nodeType === Node.TEXT_NODE)) return;
  const text = Array.from(body.childNodes).find((child): child is Text =>
    child.nodeType === Node.TEXT_NODE && Boolean(child.textContent));
  if (!text) return;
  return { owner, marker, body, text };
}

export function installInlineStartInputBoundary(ir: HTMLElement): () => void {
  const doc = ir.ownerDocument;
  let composing = false;
  let isolated: { marker: HTMLElement; editable: string | null } | undefined;
  const restore = () => {
    if (!isolated) return;
    const { marker, editable } = isolated;
    isolated = undefined;
    if (editable === null) marker.removeAttribute('contenteditable');
    else marker.setAttribute('contenteditable', editable);
  };
  const end = () => { composing = false; restore(); };
  const onBlur = (event: FocusEvent) => {
    // A move within the editor is not a composition interruption. When focus
    // leaves the editor, restore the marker and release the local guard even
    // if the platform does not dispatch a final compositionend event.
    const next = event.relatedTarget;
    if (next instanceof Node && ir.contains(next)) return;
    end();
  };

  const moveToText = (selection: Selection, text: Text) => {
    const range = doc.createRange();
    range.setStart(text, 0);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
  };

  const normalizeHome = (event: KeyboardEvent) => {
    if (composing || event.isComposing || event.key !== 'Home' || event.shiftKey
        || event.altKey || event.ctrlKey || event.metaKey) return;
    const selection = doc.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed || !selection.anchorNode) return;
    const node = selection.anchorNode;
    const target = getInlineStart(ir, node);
    if (!target || target.owner.classList.contains('vditor-ir__node--expand')) return;
    // Native Home sometimes lands at the zero-width opening marker or its
    // empty undo-snapshot text anchor, rather than the first visible letter.
    const emptyAnchor = node.nodeType === Node.TEXT_NODE && !node.textContent
      && node.previousSibling === target.marker;
    if (!target.marker.contains(node) && !emptyAnchor) return;
    moveToText(selection, target.text);
  };

  const normalizeEmptyText = () => {
    if (composing || (doc.activeElement && doc.activeElement !== doc.body && !ir.contains(doc.activeElement))) return;
    const selection = doc.getSelection();
    const node = selection?.anchorNode;
    if (!selection?.rangeCount || !selection.isCollapsed || node?.nodeType !== Node.TEXT_NODE || node.textContent !== '') return;
    const target = getInlineStart(ir, node);
    if (!target || node.parentNode !== target.body) return;
    // Vditor's undo snapshot can split the first visible text again after Home.
    // Only repair an empty anchor before its first nonempty text, never mid-line.
    for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling) {
      if (sibling.nodeType !== Node.TEXT_NODE || sibling.textContent !== '') return;
    }
    moveToText(selection, target.text);
  };

  const start = () => {
    restore();
    composing = true;
    const selection = doc.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed || !selection.anchorNode) return;
    const node = selection.anchorNode;
    const target = getInlineStart(ir, node);
    // Never intercept a selection that intentionally edits Markdown markers.
    if (!target || !target.body.contains(node)) return;
    const prefix = doc.createRange();
    prefix.selectNodeContents(target.body);
    prefix.setEnd(node, selection.anchorOffset);
    if (prefix.toString()) return;
    // Chromium's composition offsets otherwise count the opening delimiter.
    // Isolate the marker temporarily; never cancel/replay or move the active composition.
    isolated = { marker: target.marker, editable: target.marker.getAttribute('contenteditable') };
    target.marker.setAttribute('contenteditable', 'false');
  };

  ir.addEventListener('keyup', normalizeHome);
  doc.addEventListener('selectionchange', normalizeEmptyText);
  ir.addEventListener('compositionstart', start, true);
  ir.addEventListener('compositionend', end, true);
  ir.addEventListener('blur', onBlur, true);
  return () => {
    end();
    ir.removeEventListener('keyup', normalizeHome);
    doc.removeEventListener('selectionchange', normalizeEmptyText);
    ir.removeEventListener('compositionstart', start, true);
    ir.removeEventListener('compositionend', end, true);
    ir.removeEventListener('blur', onBlur, true);
  };
}
