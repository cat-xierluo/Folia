import { commonmarkLanguage } from '@codemirror/lang-markdown';

/** 只换算相对地址，保留正文格式，不读取资源。 */

type FilePath = { root: string; dirs: string[]; windows: boolean };

function directory(path: string): FilePath {
  if (/^(?:\\\\[?.]\\|\/\/[?.]\/)/.test(path) || path.includes('\0')) {
    throw new Error('无法换算相对地址，不支持设备路径或无效路径');
  }
  let root: string;
  let rest: string;
  let windows = false;
  const drive = /^([a-zA-Z]):[\\/]/.exec(path);
  const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/.exec(path);
  if (drive) {
    windows = true;
    root = `${drive[1].toLowerCase()}:`;
    rest = path.slice(drive[0].length);
  } else if (unc) {
    windows = true;
    root = `//${unc[1].toLowerCase()}/${unc[2].toLowerCase()}`;
    rest = path.slice(unc[0].length);
  } else if (path.startsWith('/') && !path.startsWith('//')) {
    root = '/';
    rest = path.slice(1);
  } else {
    throw new Error('无法换算相对地址，文件路径必须是完整的绝对路径');
  }
  const parts = rest.split(windows ? /[\\/]/ : /\//);
  if (!parts.at(-1) || parts.at(-1) === '.' || parts.at(-1) === '..') {
    throw new Error('无法换算相对地址，文件路径缺少文件名');
  }
  parts.pop();
  const dirs: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!dirs.length) throw new Error('无法换算相对地址，文件路径超出根目录');
      dirs.pop();
    } else {
      dirs.push(part);
    }
  }
  return { root, dirs, windows };
}

function relativeDirectory(fromPath: string, toPath: string): string | null {
  const from = directory(fromPath);
  const to = directory(toPath);
  if (from.windows !== to.windows || from.root !== to.root) {
    return null;
  }
  const same = (a: string, b: string) => from.windows ? a.toLowerCase() === b.toLowerCase() : a === b;
  let common = 0;
  while (common < from.dirs.length && common < to.dirs.length && same(from.dirs[common], to.dirs[common])) common++;
  const up = to.dirs.slice(common).map(() => '..');
  let down: string[];
  try {
    down = from.dirs.slice(common).map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`));
  } catch {
    throw new Error('无法换算相对地址，目录名称无法编码');
  }
  return [...up, ...down].join('/');
}

function isRelativeUrl(url: string): boolean {
  return !!url && !/^(?:[a-z][a-z\d+.-]*:|[\\/]|[?#])/i.test(url);
}

function hasPathEntity(url: string): boolean {
  const tokens = /&(?:#(?:x[0-9a-f]+|\d+);?|[a-z][a-z\d]+;)|[?#]/gi;
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(url))) {
    if (token[0] === '?' || token[0] === '#') return false;
    if (token[0].toLowerCase() !== '&amp;') return true;
  }
  return false;
}

// 只在地址起点插入目录，不重新拼写用户的链接或正文。
function insertPrefixes(content: string, starts: number[], prefix: (index: number) => string): string {
  const parts: string[] = [];
  let last = 0;
  for (const [index, start] of starts.entries()) {
    parts.push(content.slice(last, start), prefix(index));
    last = start;
  }
  parts.push(content.slice(last));
  return parts.join('');
}

type LuteNode = { Type: string; Data?: string; Children?: LuteNode[] };

// 公式和 YAML 是 Lute 的扩展。相同的地址可能既是公式正文又是真实链接，
// 在仅供解析的副本中按位置编号，只有出现在链接目标或 HTML 节点的编号才允许换算。
async function confirmedAddresses(content: string, starts: number[]): Promise<number[]> {
  const runtime = globalThis as unknown as { Lute?: { New(): { RenderJSON(text: string): string } } };
  if (!runtime.Lute) {
    // 源码模式可能还没打开过 Vditor。复用应用内置资源和脚本加载器，不渲染用户文档。
    const { default: Vditor } = await import('vditor');
    await Vditor.md2html('', { cdn: '/vditor', mode: 'light' });
  }
  if (!runtime.Lute) throw new Error('无法核实公式中的链接，请在原目录另存');
  const nonce = globalThis.crypto?.randomUUID?.().replaceAll('-', '') ?? Date.now().toString(36);
  const marker = 'foliaref' + nonce + 'x';
  if (content.toLowerCase().includes(marker)) throw new Error('链接标识与正文重复，请重试另存');
  const probe = insertPrefixes(content, starts, (index) => marker + index + 'z');
  const root: LuteNode = JSON.parse(runtime.Lute.New().RenderJSON(probe));
  if (root.Type !== 'NodeDocument') throw new Error('无法核实文档中的链接，请在原目录另存');
  const pattern = new RegExp(marker + '(\\d+)z', 'gi');
  const confirmed = new Set<number>();
  const destinations = new Set(['NodeLinkDest', 'NodeHTMLBlock', 'NodeInlineHTML']);
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.Data && destinations.has(node.Type)) {
      for (const match of node.Data.matchAll(pattern)) confirmed.add(Number(match[1]));
    }
    if (node.Children) for (const child of node.Children) stack.push(child);
  }
  return starts.filter((_, index) => confirmed.has(index));
}

// 使用源码编辑器已有的 Markdown 语法树区分列表续行、引用和真正的代码。
// 只取原文位置，不重新序列化 Markdown，以免改动复杂表格、转义或换行。
function markdownRegions(text: string) {
  const code = new Map<number, number>();
  const html = new Map<number, number>();
  commonmarkLanguage.parser.parse(text).iterate({
    enter({ name, from, to }) {
      if (name === 'InlineCode') code.set(from, to);
      else if (name === 'FencedCode' || name === 'CodeBlock') {
        code.set(text.lastIndexOf('\n', from - 1) + 1, to);
      } else if (name === 'HTMLBlock') html.set(from, to);
      else return;
      return false;
    },
  });
  return { code, html };
}

// 扫描静态 CSS 中的 url() 和 @import。只改写地址本身，跳过普通字符串和注释。
function visitCssUrls(css: string, visit: (start: number, end: number) => void) {
  const uncertain = () => new Error('无法可靠换算 CSS 资源地址，请在原目录另存');
  const quotedEnd = (start: number) => {
    for (let i = start + 1; i < css.length; i++) {
      if (css[i] === '\\') i++;
      else if (css[i] === css[start]) return i;
    }
    throw uncertain();
  };
  const tokens = /\/\*|["']|@import\b|[-\w]+\(?|\\/gi;
  let match: RegExpExecArray | null;
  let importing = false;
  while ((match = tokens.exec(css))) {
    const token = match[0].toLowerCase();
    if (token === '/*') {
      const close = css.indexOf('*/', tokens.lastIndex);
      if (close < 0) throw uncertain();
      tokens.lastIndex = close + 2;
      continue;
    }
    if (token === '@import') { importing = true; continue; }
    if (token === '\\' || token === 'image-set(' || token === '-webkit-image-set(') throw uncertain();
    const quoted = token === '"' || token === "'";
    if (quoted && !importing) {
      tokens.lastIndex = quotedEnd(match.index) + 1;
      continue;
    }
    if (importing && !quoted && token !== 'url(') throw uncertain();
    importing = false;
    if (!quoted && token !== 'url(') continue;
    let i = quoted ? match.index : tokens.lastIndex;
    while (/\s/.test(css[i])) i++;
    let start = i;
    let end: number;
    if (css[i] === '"' || css[i] === "'") {
      start++;
      end = quotedEnd(i);
      i = end + 1;
    } else {
      while (i < css.length && !/[\s)]/.test(css[i])) i++;
      end = i;
      if (/['"(]/.test(css.slice(start, end))) throw uncertain();
    }
    if (!quoted) {
      while (/\s/.test(css[i])) i++;
      if (css[i++] !== ')') throw uncertain();
    }
    const url = css.slice(start, end);
    if (isRelativeUrl(url) && (hasPathEntity(url) || url.includes('\\') || url.includes('/*'))) throw uncertain();
    visit(start, end);
    tokens.lastIndex = i;
  }
  if (importing) throw uncertain();
}

/** 只给可识别的相对链接和静态媒体属性加目录前缀，保留原转义、查询、片段和书写格式。 */
export async function rebaseDocumentResources(
  content: string, fromPath: string, toPath: string, fileType: 'markdown' | 'html' | 'docx',
): Promise<string> {
  if (!content || fileType === 'docx' || (!content.includes('<') && !content.includes('['))) return content;
  const prefix = relativeDirectory(fromPath, toPath);
  if (prefix === '') return content;
  let starts: number[] = [];
  const rebase = (start: number, end: number, markdown = false) => {
    const value = content.slice(start, end);
    const interpreted = markdown ? value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1') : value;
    if (!isRelativeUrl(interpreted)) return;
    if (markdown && hasPathEntity(value)) {
      throw new Error('无法换算相对地址，Markdown 地址含转义实体');
    }
    starts.push(start);
  };
  const escaped = (index: number) => {
    let count = 0;
    for (let n = index - 1; n >= 0 && content[n] === '\\'; n--) count++;
    return count % 2 === 1;
  };
  const skipEscape = (i: number) => content[i] === '\\' && i + 1 < content.length ? i + 2 : i + 1;
  const rebaseCss = (start: number, end: number) => {
    const css = content.slice(start, end);
    if (!/url|@import|image-set|\\/i.test(css)) return;
    visitCssUrls(css, (a, b) => rebase(start + a, start + b));
  };

  // 按完整标签处理，避开属性中的文本、注释和脚本。
  const wanted: Record<string, string[]> = {
    a: ['href'], link: ['href'], img: ['src', 'srcset'], source: ['src', 'srcset'],
    image: ['href', 'xlink:href'], video: ['src', 'poster'], audio: ['src'], track: ['src'],
    iframe: ['src'], embed: ['src'],
  };
  const tagAt = (start: number): number => {
    if (content.startsWith('<!--', start)) {
      const end = content.indexOf('-->', start + 4);
      return end < 0 ? content.length : end + 3;
    }
    if (content.startsWith('<![CDATA[', start)) {
      const end = content.indexOf(']]>', start + 9);
      return end < 0 ? content.length : end + 3;
    }
    if (content.startsWith('<?', start)) {
      const end = content.indexOf('?>', start + 2);
      return end < 0 ? content.length : end + 2;
    }
    const match = /^<(\/?)([a-z][a-z\d:-]*)\b/i.exec(content.slice(start));
    if (!match) return start;
    const name = match[2].toLowerCase();
    let end = start + match[0].length;
    let quote = '';
    while (end < content.length) {
      const c = content[end];
      if (quote) { if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      end++;
    }
    if (end === content.length) return content.length;
    if (!match[1] && name === 'base') {
      throw new Error('无法换算相对地址，文档包含 HTML base 元素');
    }
    if (!match[1] && /^(?:script|style|pre|code|textarea|xmp)$/.test(name)) {
      const close = new RegExp(`<\\/\\s*${name}\\s*>`, 'ig');
      close.lastIndex = end + 1;
      const found = close.exec(content);
      if (name === 'style') rebaseCss(end + 1, found?.index ?? content.length);
      return found ? close.lastIndex : content.length;
    }
    if (match[1]) return end + 1;
    let i = start + match[0].length;
    while (i < end) {
      while (i < end && /[\s/]/.test(content[i])) i++;
      const attrStart = i;
      while (i < end && !/[\s=/>]/.test(content[i])) i++;
      if (i === attrStart) { i++; continue; }
      const attr = content.slice(attrStart, i).toLowerCase();
      while (i < end && /\s/.test(content[i])) i++;
      if (content[i] !== '=') continue;
      i++;
      while (i < end && /\s/.test(content[i])) i++;
      const delimiter = content[i] === '"' || content[i] === "'" ? content[i++] : '';
      const valueStart = i;
      while (i < end && (delimiter ? content[i] !== delimiter : !/[\s>]/.test(content[i]))) i++;
      const valueEnd = i;
      if (delimiter && content[i] === delimiter) i++;
      if (attr === 'style') {
        rebaseCss(valueStart, valueEnd);
        continue;
      }
      if (!Array.isArray(wanted[name]) || !wanted[name].includes(attr)) continue;
      const processUrl = (a: number, b: number) => {
        while (a < b && /\s/.test(content[a])) a++;
        while (b > a && /\s/.test(content[b - 1])) b--;
        const url = content.slice(a, b);
        if (isRelativeUrl(url) && (url.includes('\\') || hasPathEntity(url))) {
          // 实体可能表示协议、斜杠或路径段，不能直接假定为相对路径。
          throw new Error('无法换算相对地址，HTML 资源地址含转义实体或反斜杠');
        }
        rebase(a, b);
      };
      if (attr !== 'srcset') {
        processUrl(valueStart, valueEnd);
      } else {
        let p = valueStart;
        while (p < valueEnd) {
          while (p < valueEnd && /[\s,]/.test(content[p])) p++;
          const a = p;
          while (p < valueEnd && !/\s/.test(content[p])) p++;
          let b = p;
          while (b > a && content[b - 1] === ',') b--;
          if (b > a) {
            const token = content.slice(a, b);
            if (token.includes(',') && !/^data:/i.test(token)) {
              throw new Error('无法换算相对地址，srcset 候选地址存在歧义');
            }
            processUrl(a, b);
          }
          if (b < p) continue;
          while (p < valueEnd && content[p] !== ',') p++;
          if (p < valueEnd) p++;
        }
      }
    }
    return end + 1;
  };

  // 裸地址允许成对括号，尖括号地址还允许空格。标题和外围标记保持原样。
  const destination = (start: number, reference: boolean): { start: number; end: number; after: number } | null => {
    let i = start;
    while (content[i] === ' ' || content[i] === '\t') i++;
    if (content[i] === '<') {
      const a = ++i;
      while (i < content.length && content[i] !== '\n' && content[i] !== '\r' && (content[i] !== '>' || escaped(i))) i = skipEscape(i);
      if (content[i] !== '>') return null;
      return { start: a, end: i, after: i + 1 };
    }
    const a = i;
    let depth = 0;
    while (i < content.length) {
      const c = content[i];
      if (c === '\\') { i = skipEscape(i); continue; }
      if (c === '\n' || c === '\r' || /[ \t]/.test(c)) break;
      if (c === '(') depth++;
      if (c === ')') {
        if (!depth) break;
        depth--;
      }
      i++;
    }
    if (i === a || depth || (reference && content[i] === '(')) return null;
    return { start: a, end: i, after: i };
  };
  const tailEnd = (after: number, reference: boolean): number => {
    let i = after;
    while (content[i] === ' ' || content[i] === '\t') i++;
    if (!reference && content[i] === ')') return i + 1;
    if (reference && (i === content.length || content[i] === '\r' || content[i] === '\n')) return i;
    if (i === after) return -1;
    const opener = content[i];
    if (opener !== '"' && opener !== "'" && opener !== '(') return -1;
    const closer = opener === '(' ? ')' : opener;
    i++;
    while (i < content.length && content[i] !== '\n' && content[i] !== '\r' && (content[i] !== closer || escaped(i))) i = skipEscape(i);
    if (content[i++] !== closer) return -1;
    while (content[i] === ' ' || content[i] === '\t') i++;
    if (reference) return i === content.length || content[i] === '\r' || content[i] === '\n' ? i : -1;
    return content[i] === ')' ? i + 1 : -1;
  };

  const regions = fileType === 'markdown' ? markdownRegions(content) : undefined;
  let htmlEnd = 0;
  let i = 0;
  // 先记录左方括号，遇到右方括号再解析目的地，避免在长行上反复扫描后缀。
  const labels: number[] = [];
  let lineStart = 0;
  while (i < content.length) {
    const codeEnd = regions?.code.get(i);
    if (codeEnd !== undefined && codeEnd > i) { i = codeEnd; continue; }
    htmlEnd = regions?.html.get(i) ?? htmlEnd;
    const htmlBlock = i < htmlEnd;
    if (fileType === 'markdown' && (i === 0 || content[i - 1] === '\n')) {
      lineStart = i;
      const end = content.indexOf('\n', i);
      const lineEnd = end < 0 ? content.length : end;
      const line = content.slice(i, lineEnd).replace(/\r$/, '');
      if (/^(?:[ \t]*>)*[ \t]*$/.test(line)) labels.length = 0;
      const ref = htmlBlock ? null
        : /^(?:[ \t]*(?:>|(?:[-+*]|\d+[.)])(?=[ \t])))*[ \t]*\[(?:[^\]\\\r\n]|\\.)+\]:[ \t]*/.exec(line);
      if (ref) {
        const dest = destination(i + ref[0].length, true);
        if (dest && tailEnd(dest.after, true) >= 0) rebase(dest.start, dest.end, true);
        else if (!line.slice(ref[0].length).trim()) {
          throw new Error('无法换算相对地址，不支持跨行引用目标');
        }
        i = end < 0 ? content.length : end + 1;
        continue;
      }
    }
    if (content[i] === '<' && !escaped(i)) {
      const next = tagAt(i);
      if (next !== i) { i = next; continue; }
    }
    if (fileType === 'markdown' && !htmlBlock) {
      if (content[i] === '[' && !escaped(i)) {
        labels.push(i);
      } else if (content[i] === ']' && !escaped(i)) {
        const label = labels.pop();
        if (label !== undefined && content[i + 1] === '(') {
          if (label < lineStart) throw new Error('无法换算相对地址，不支持跨行链接标签');
          const dest = destination(i + 2, false);
          const end = dest ? tailEnd(dest.after, false) : -1;
          if (dest && end >= 0) {
            rebase(dest.start, dest.end, true);
            i = end;
            continue;
          }
          if (/^[ \t]*\r?\n/.test(content.slice(dest?.after ?? i + 2))) {
            throw new Error('无法换算相对地址，不支持跨行链接目标');
          }
        }
      }
    }
    i++;
  }
  if (starts.length && fileType === 'markdown' && (content.includes('$') || /^\uFEFF?\s*---/.test(content))) {
    starts = await confirmedAddresses(content, starts);
  }
  if (!starts.length) return content;
  // 只有真实相对地址需要同一磁盘，纯文本和公式可以跨盘保存。
  if (prefix === null) throw new Error('资源和副本不在同一磁盘或共享根目录，请在原目录另存');
  return insertPrefixes(content, starts, () => prefix + '/');
}
