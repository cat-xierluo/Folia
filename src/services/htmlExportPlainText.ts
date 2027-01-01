const BLOCK_TAGS = new Set([
  'SECTION', 'DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'LI', 'UL', 'OL', 'DL', 'DT', 'DD', 'FIGURE', 'FIGCAPTION',
]);
const ASCII_WHITESPACE = /^[\t\n\f\r ]+$/;

/** The preview renderer appends a zero-width spacer after code with its
 * computed max-height. Do not remove literal zero-width characters in code
 * or other user text. The rich HTML remains unchanged. */
function isCodePreviewSpacer(node: Node): boolean {
  if (!(node instanceof HTMLElement) || node.tagName !== 'SPAN'
      || node.attributes.length !== 0 || node.childNodes.length !== 1
      || node.firstChild?.nodeType !== Node.TEXT_NODE || node.textContent !== '\u200b'
      || node.nextSibling !== null) return false;
  const code = node.previousSibling;
  return code instanceof HTMLElement && code.tagName === 'CODE'
    && /^\d+(?:\.\d+)?px$/.test(code.style.maxHeight);
}

function preformattedText(element: Element): string {
  function read(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof Element)) return '';
    if (node.tagName === 'BR') return '\n';
    return Array.from(node.childNodes, read).join('');
  }
  return Array.from(element.childNodes)
    .filter((node) => !isCodePreviewSpacer(node))
    .map(read).join('');
}

/** Deterministic text/plain alternative of the already-sanitized article.
 * Preserve block/BR boundaries, table-cell separators and significant code
 * whitespace without requiring layout or mutating the rich HTML. */
export function extractPlainTextFromSafeHtml(safeHtml: string): string {
  const container = document.createElement('div');
  container.innerHTML = safeHtml;
  return serializeChildren(container);
}

function serializeChildren(root: ParentNode): string {
  let result = '';
  let pendingSpace = false;
  let pendingLine = false;

  const boundary = () => {
    pendingSpace = false;
    if (result && !result.endsWith('\n')) pendingLine = true;
  };
  const flushLine = () => {
    if (pendingLine) result += '\n';
    if (pendingLine) pendingSpace = false;
    pendingLine = false;
  };
  const writeVerbatim = (value: string) => {
    if (!value) return;
    flushLine();
    pendingSpace = false;
    result += value;
  };
  const hardBreak = () => {
    flushLine();
    pendingSpace = false;
    result += '\n';
  };
  const writeText = (value: string) => {
    // HTML collapses ASCII whitespace, not no-break spaces or arbitrary Unicode.
    for (const part of value.split(/([\t\n\f\r ]+)/)) {
      if (!part) continue;
      if (ASCII_WHITESPACE.test(part)) {
        pendingSpace = true;
        continue;
      }
      flushLine();
      if (pendingSpace && result && !/[\t\n ]$/.test(result)) result += ' ';
      pendingSpace = false;
      result += part;
    }
  };
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      writeText(node.textContent ?? '');
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.tagName === 'BR') { hardBreak(); return; }
    if (node.tagName === 'PRE') {
      boundary();
      writeVerbatim(preformattedText(node));
      boundary();
      return;
    }
    if (node instanceof HTMLTableElement) {
      boundary();
      const caption = node.caption ? serializeChildren(node.caption) : '';
      const rows = Array.from(node.rows, (row) => Array.from(row.cells, serializeChildren).join('\t'));
      // Tabs distinguish cells; multiline cells are readable text, not a TSV export.
      writeVerbatim([...(caption ? [caption] : []), ...rows].join('\n'));
      boundary();
      return;
    }
    const block = BLOCK_TAGS.has(node.tagName);
    if (block) boundary();
    if (node.tagName === 'P' && !node.children.length
        && (!(node.textContent ?? '') || ASCII_WHITESPACE.test(node.textContent ?? ''))) {
      hardBreak();
    } else {
      node.childNodes.forEach(visit);
    }
    if (block) boundary();
  };
  root.childNodes.forEach(visit);
  return result;
}
