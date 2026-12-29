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

type Edit = { start: number; end: number; value: string };

/** 只给可识别的相对链接和静态媒体属性加目录前缀，保留原转义、查询、片段和书写格式。 */
export function rebaseDocumentResources(
  content: string, fromPath: string, toPath: string, fileType: 'markdown' | 'html' | 'docx',
): string {
  if (!content || fileType === 'docx') return content;
  const prefix = relativeDirectory(fromPath, toPath);
  if (prefix === '') return content;
  const edits: Edit[] = [];
  const rebase = (start: number, end: number, markdown = false) => {
    const value = content.slice(start, end);
    const interpreted = markdown ? value.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1') : value;
    if (!isRelativeUrl(interpreted)) return;
    if (markdown && hasPathEntity(value)) {
      throw new Error('无法换算相对地址，Markdown 地址含转义实体');
    }
    // 只有需要换算相对地址时才要求同一磁盘。纯文本及绝对链接可以跨盘保存。
    if (prefix === null) throw new Error('资源和副本不在同一磁盘或共享根目录，请在原目录另存');
    edits.push({ start, end, value: `${prefix}/${value}` });
  };
  const escaped = (index: number) => {
    let count = 0;
    for (let n = index - 1; n >= 0 && content[n] === '\\'; n--) count++;
    return count % 2 === 1;
  };
  const skipEscape = (i: number) => content[i] === '\\' && i + 1 < content.length ? i + 2 : i + 1;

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
      return found ? close.lastIndex : content.length;
    }
    if (match[1] || !Array.isArray(wanted[name])) return end + 1;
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
      if (!wanted[name].includes(attr)) continue;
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

  let fence = '';
  let htmlBlock = false;
  let i = 0;
  // 先记录左方括号，遇到右方括号再解析目的地，避免在长行上反复扫描后缀。
  const labels: number[] = [];
  let lineStart = 0;
  let codeLimit = -1;
  while (i < content.length) {
    if (fileType === 'markdown' && (i === 0 || content[i - 1] === '\n')) {
      lineStart = i;
      const end = content.indexOf('\n', i);
      const lineEnd = end < 0 ? content.length : end;
      const line = content.slice(i, lineEnd).replace(/\r$/, '');
      const unquotedLine = line.replace(/^(?: {0,3}>[ \t]?)+/, '');
      if (/^\s*$/.test(unquotedLine)) {
        htmlBlock = false;
        labels.length = 0;
      }
      if (!fence && !htmlBlock && /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>)/i.test(unquotedLine)) {
        htmlBlock = true;
      }
      // 引用或列表容器内也可能有代码围栏。
      const container = '(?:(?: {0,3}>[ \\t]?)|(?: {0,3}(?:[-+*]|\\d+[.)])[ \\t]+))* {0,3}';
      if (!htmlBlock && fence) {
        const closing = new RegExp(`^${container}(\`+|~+)[ \\t]*$`).exec(line);
        if (closing && closing[1][0] === fence[0] && closing[1].length >= fence.length) fence = '';
        i = end < 0 ? content.length : end + 1;
        continue;
      }
      const opening = htmlBlock ? null : new RegExp(`^${container}(\`{3,}|~{3,})`).exec(line);
      if (opening) {
        labels.length = 0;
        fence = opening[1];
        i = end < 0 ? content.length : end + 1;
        continue;
      }
      if (!htmlBlock && /^(?: {4}|\t| {0,3}(?:[-+*]|\d+[.)]) {5,})/.test(unquotedLine)) {
        i = end < 0 ? content.length : end + 1;
        continue;
      }
      const ref = htmlBlock ? null : new RegExp(`^${container}\\[(?:[^\\]\\\\\\r\\n]|\\\\.)+\\]:[ \\t]*`).exec(line);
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
    if (fileType === 'markdown' && !htmlBlock && content[i] === '`' && !escaped(i)) {
      let endTicks = i;
      while (content[endTicks] === '`') endTicks++;
      const ticks = content.slice(i, endTicks);
      let candidate = endTicks;
      let close = -1;
      // 未配对的反引号不能遮住下一段。相邻代码段共享同一个段落边界。
      if (endTicks > codeLimit) {
        const boundary = /\r?\n(?:[ \t]*\r?\n| {0,3}(?:`{3,}|~{3,}))/.exec(content.slice(endTicks));
        codeLimit = boundary ? endTicks + boundary.index : content.length;
      }
      while ((candidate = content.indexOf(ticks, candidate)) >= 0) {
        if (candidate >= codeLimit) break;
        if (content[candidate - 1] !== '`' && content[candidate + ticks.length] !== '`') { close = candidate; break; }
        candidate += ticks.length;
      }
      if (close >= 0) { i = close + ticks.length; continue; }
      i = endTicks;
      continue;
    }
    if (fileType === 'markdown' && !htmlBlock) {
      if (content[i] === '[' && !escaped(i)) {
        labels.push(content[i - 1] === '!' && escaped(i - 1) ? -1 : i);
      } else if (content[i] === ']' && !escaped(i)) {
        const label = labels.pop();
        if (label !== undefined && label >= 0 && content[i + 1] === '(') {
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
  if (!edits.length) return content;
  const parts: string[] = [];
  let last = 0;
  for (const edit of edits) {
    parts.push(content.slice(last, edit.start), edit.value);
    last = edit.end;
  }
  parts.push(content.slice(last));
  return parts.join('');
}
