// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installInlineStartInputBoundary } from './inlineStartInputBoundary';

let ir: HTMLElement;
let stop: () => void;
const shape = (kind: 'strong' | 'em' = 'strong', prefix = '', body = '甲乙', expanded = false) => {
  const marker = kind === 'strong' ? '**' : '*';
  return '<p>' + prefix + '<span data-type="' + kind + '" class="vditor-ir__node'
    + (expanded ? ' vditor-ir__node--expand' : '') + '"><span class="vditor-ir__marker vditor-ir__marker--bi">'
    + marker + '</span><' + kind + '>' + body + '</' + kind + '><span class="vditor-ir__marker vditor-ir__marker--bi">'
    + marker + '</span></span>正文</p>';
};
const opening = () => ir.querySelector<HTMLElement>('.vditor-ir__marker--bi')!;
const body = () => ir.querySelector<HTMLElement>('strong,em')!;
function caret(node: Node, offset = 0, end?: number) {
  const range = document.createRange();
  range.setStart(node, offset);
  range.setEnd(node, end ?? offset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}
const home = (options: KeyboardEventInit = {}) => ir.dispatchEvent(
  new KeyboardEvent('keyup', { key: 'Home', bubbles: true, ...options }),
);
const composition = (type: string) => ir.dispatchEvent(new CompositionEvent(type, { bubbles: true }));

beforeEach(() => {
  ir = document.createElement('div');
  ir.contentEditable = 'true';
  ir.innerHTML = shape();
  document.body.append(ir);
  stop = installInlineStartInputBoundary(ir);
});
afterEach(() => { stop(); ir.remove(); document.getSelection()?.removeAllRanges(); });

describe('paragraph-start inline format boundary', () => {
  it.each(['strong', 'em'] as const)('normalizes a collapsed opening marker Home to first visible %s character', (kind) => {
    ir.innerHTML = shape(kind);
    const original = ir.innerHTML;
    const selection = caret(opening().firstChild!);
    home();
    expect(selection.anchorNode).toBe(body().firstChild);
    expect(selection.anchorOffset).toBe(0);
    expect(ir.innerHTML).toBe(original);
  });

  it('normalizes an empty undo snapshot anchor just after the hidden opening marker', () => {
    const empty = document.createTextNode('');
    opening().after(empty);
    const selection = caret(empty);
    home();
    expect(selection.anchorNode).toBe(body().firstChild);
    expect(selection.anchorOffset).toBe(0);
  });

  it('repairs only a leading empty text anchor left by the undo snapshot, not a mid-body anchor', () => {
    const leading = document.createTextNode('');
    const middle = document.createTextNode('');
    const visible = body().firstChild!;
    body().prepend(leading);
    body().append(middle);
    const selection = caret(leading);
    document.dispatchEvent(new Event('selectionchange'));
    expect(selection.anchorNode).toBe(visible);
    expect(selection.anchorOffset).toBe(0);
    caret(middle);
    document.dispatchEvent(new Event('selectionchange'));
    expect(selection.anchorNode).toBe(middle);
  });

  it.each([
    shape('strong', '', '甲乙', true),
    shape('strong', '前文'),
    shape('strong', '', '<em>嵌套</em>'),
    shape('strong').replace('<p>', '<h2>').replace('</p>', '</h2>'),
    shape('strong').replace('>**</span><strong', '>*</span><strong'),
  ])('does not normalize visible or non-simple opening marker controls', (html) => {
    ir.innerHTML = html;
    const text = opening().firstChild!;
    const selection = caret(text);
    home();
    expect(selection.anchorNode).toBe(text);
    expect(selection.anchorOffset).toBe(0);
  });

  it('does not intercept closing marker, mid-text, noncollapsed range, or modified Home', () => {
    const closing = ir.querySelectorAll('.vditor-ir__marker--bi')[1].firstChild!;
    const selection = caret(closing);
    home();
    expect(selection.anchorNode).toBe(closing);
    caret(body().firstChild!, 1);
    home();
    expect(selection.anchorOffset).toBe(1);
    caret(opening().firstChild!, 0, 1);
    home();
    expect(selection.isCollapsed).toBe(false);
    caret(opening().firstChild!);
    home({ shiftKey: true });
    expect(selection.anchorNode).toBe(opening().firstChild);
    home({ ctrlKey: true });
    expect(selection.anchorNode).toBe(opening().firstChild);
  });

  it.each([null, '', 'true', 'false', 'inherit'])('isolates opening marker only at body start and restores %s', (value) => {
    if (value !== null) opening().setAttribute('contenteditable', value);
    const text = body().firstChild!;
    const selection = caret(text);
    composition('compositionstart');
    expect(opening().getAttribute('contenteditable')).toBe('false');
    expect(ir.querySelectorAll('.vditor-ir__marker--bi')[1].hasAttribute('contenteditable')).toBe(false);
    composition('compositionupdate');
    expect(selection.anchorNode).toBe(text);
    expect(selection.anchorOffset).toBe(0);
    composition('compositionend');
    expect(opening().getAttribute('contenteditable')).toBe(value);
  });

  it('does not isolate intentional marker edits or compositions inside the body', () => {
    caret(opening().firstChild!, 1);
    composition('compositionstart');
    expect(opening().hasAttribute('contenteditable')).toBe(false);
    composition('compositionend');
    caret(body().firstChild!, 1);
    composition('compositionstart');
    expect(opening().hasAttribute('contenteditable')).toBe(false);
    composition('compositionend');
  });

  it('recovers Home normalization after true focus loss without compositionend', () => {
    ir.tabIndex = 0;
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      ir.focus();
      caret(body().firstChild!);
      composition('compositionstart');
      expect(opening().getAttribute('contenteditable')).toBe('false');
      outside.focus();
      expect(opening().hasAttribute('contenteditable')).toBe(false);
      // A platform may interrupt composition without its final event.
      ir.focus();
      const selection = caret(opening().firstChild!);
      home();
      expect(selection.anchorNode).toBe(body().firstChild);
      expect(selection.anchorOffset).toBe(0);
    } finally {
      outside.remove();
    }
  });

  it('keeps live composition during internal focus transfer and recovers when focus leaves the editor', () => {
    ir.tabIndex = 0;
    const inside = document.createElement('button');
    ir.append(inside);
    const outside = document.createElement('button');
    document.body.append(outside);
    try {
      ir.focus();
      caret(body().firstChild!);
      composition('compositionstart');
      inside.focus();
      expect(opening().getAttribute('contenteditable')).toBe('false');
      const selection = caret(opening().firstChild!);
      home();
      expect(selection.anchorNode).toBe(opening().firstChild);
      outside.focus();
      expect(opening().hasAttribute('contenteditable')).toBe(false);
      ir.focus();
      caret(opening().firstChild!);
      home();
      expect(selection.anchorNode).toBe(body().firstChild);
    } finally {
      outside.remove();
    }
  });

  it('restores on blur and disconnect and does not reposition active composition', () => {
    caret(body().firstChild!);
    composition('compositionstart');
    expect(opening().getAttribute('contenteditable')).toBe('false');
    const selection = caret(opening().firstChild!);
    home();
    expect(selection.anchorNode).toBe(opening().firstChild);
    ir.dispatchEvent(new FocusEvent('blur'));
    expect(opening().hasAttribute('contenteditable')).toBe(false);
    composition('compositionend');
    caret(body().firstChild!);
    composition('compositionstart');
    stop();
    expect(opening().hasAttribute('contenteditable')).toBe(false);
  });
});
