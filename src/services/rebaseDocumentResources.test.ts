import { describe, expect, it } from 'vitest';
import 'vditor/dist/js/lute/lute.min.js';
import { rebaseDocumentResources } from './rebaseDocumentResources';

const from = '/case/原材料/备份.md';
const to = '/case/输出/另存.md';
const md = (text: string) => rebaseDocumentResources(text, from, to, 'markdown');
const prefix = '../%E5%8E%9F%E6%9D%90%E6%96%99/';

describe('rebaseDocumentResources', () => {
  it('重定位行内图片、链接和引用定义，保留目标原有拼写、标题与换行', async () => {
    const input = [
      '![证据](./案件.assets/证据.png?size=1#page)',
      '[附件](../附件/合同\\ \\(1\\).pdf "标题")',
      '[空格](<./有 空格(1).pdf>  \'标题\')',
      '![图][图例] [链接][另一个]',
      '[图例]: ./图片/1.png "图片标题"',
      '[另一个]: <../案 件/文档.pdf#页> \'标题\'',
    ].join('\r\n');
    expect(await md(input)).toBe([
      `![证据](${prefix}./案件.assets/证据.png?size=1#page)`,
      `[附件](${prefix}../附件/合同\\ \\(1\\).pdf "标题")`,
      `[空格](<${prefix}./有 空格(1).pdf>  '标题')`,
      '![图][图例] [链接][另一个]',
      `[图例]: ${prefix}./图片/1.png "图片标题"`,
      `[另一个]: <${prefix}../案 件/文档.pdf#页> '标题'`,
    ].join('\r\n'));
  });

  it('路径换算指向同一资源，不新增绝对路径，目录名特殊字符安全编码', async () => {
    const oldFile = '/work/a (1)/old.md';
    const newFile = '/work/output/deep/new.md';
    const result = await rebaseDocumentResources('![x](./p%20q.png?x=1#h)', oldFile, newFile, 'markdown');
    expect(result).toBe('![x](../../a%20%281%29/./p%20q.png?x=1#h)');
    const value = /\]\(([^)]*)\)/.exec(result)![1];
    expect(decodeURI(new URL(value, 'file:///work/output/deep/new.md').href))
      .toBe(decodeURI(new URL('./p%20q.png?x=1#h', 'file:///work/a%20(1)/old.md').href));
  });

  it('保护代码、转义的字面语法、普通文本和链接标题，避免跨界匹配', async () => {
    const input = [
      '普通文本 src="./x.png" 和 \\!\\[字面](./literal.png)',
      '`![代码](./code.png)` 与 ``[链接](./code2)``',
      '``多行\n![代码](./multiline)\n多行``',
      '', '    ![缩进代码](./indent.png)',
      '>     ![引用中的缩进代码](./quote-indent.png)',
      '-     ![列表中的缩进代码](./list-indent.png)',
      '```markdown', '![围栏](./fence.png)', '```',
      '~~~', '[围栏](./fence2)', '~~~',
      '> ```markdown', '> ![引用围栏](./quote-code.png)', '> ```',
      '- ```markdown', '  ![列表围栏](./list-code.png)', '  ```',
      '<!-- <img src="./comment.png"> -->',
      '<![CDATA[<img src="./cdata.png">]]>',
      '<?php echo "<img src=\'./instruction.png\'>"; ?>',
      '<script>const x = "<img src=\\"./script.png\\">";</script>',
      '<pre><img src="./pre.png"></pre>',
      '[标题](./ok.png "[标题样例](./not-a-link.png)")',
      '[嵌套 ![图片](./inner.png)](./outer.png)',
      '[目标](./name[example](literal).png)',
    ].join('\n');
    const expected = input
      .replace('./ok.png', `${prefix}./ok.png`)
      .replace('./inner.png', `${prefix}./inner.png`)
      .replace('./outer.png', `${prefix}./outer.png`)
      .replace('./name[example](literal).png', `${prefix}./name[example](literal).png`);
    expect(await md(input)).toBe(expected);
  });

  it('保留片段、查询、网络、各种协议、绝对路径和转义后成为协议的链接', async () => {
    const input = [
      '[片段](#part)', '[查询](?page=2)', '[网络](https://example.com/a)',
      '[网络](//example.com/a)', '[邮件](mailto:a@b.test)', '[内存](blob:abc)',
      '[内联](data:image/png;base64,AAAA)', '[绝对](/private/img.png)',
      '[Windows](C:/private/img.png)', '[转义协议](https\\://example.com/a)',
      '[转义片段](\\#part)',
    ].join('\n');
    expect(await md(input)).toBe(input);
  });

  it('重定位静态 HTML 媒体与链接属性及 srcset，保留格式、网络项和 query 中实体', async () => {
    const input = `<a HREF='./a.html?q=1&amp;p=2#h'>链接</a><a href="./b.html#x&amp;y">片段</a><img src="./a&amp;b.png">\n` +
      `<img alt="src='./fake'" src="./a.png" srcset="./a.png 1x, ../b.png 2x, https://example.test/c.png 3x">\n` +
      `<video poster='./封面.jpg' src=./film.mp4></video><source srcset="data:image/png;base64,AAAA 1x, ./x.png 2x">`;
    const result = await rebaseDocumentResources(input, from, to, 'html');
    expect(result).toBe(`<a HREF='${prefix}./a.html?q=1&amp;p=2#h'>链接</a><a href="${prefix}./b.html#x&amp;y">片段</a><img src="${prefix}./a&amp;b.png">\n` +
      `<img alt="src='./fake'" src="${prefix}./a.png" srcset="${prefix}./a.png 1x, ${prefix}../b.png 2x, https://example.test/c.png 3x">\n` +
      `<video poster='${prefix}./封面.jpg' src=${prefix}./film.mp4></video><source srcset="data:image/png;base64,AAAA 1x, ${prefix}./x.png 2x">`);
  });

  it('Markdown 中可处理 HTML 标签，但不处理 HTML 注释或代码标签', async () => {
    expect(await md('前文 <img src="./x.png"> ` <img src="./code.png"> ` <!-- <img src="./c.png"> -->'))
      .toBe(`前文 <img src="${prefix}./x.png"> \` <img src="./code.png"> \` <!-- <img src="./c.png"> -->`);
  });

  it('未配对反引号不能跨段遮住真实链接', async () => {
    expect(await md('前文 ` 未闭合\n\n![真实](./a.png)\n\n后文 `'))
      .toBe(`前文 \` 未闭合\n\n![真实](${prefix}./a.png)\n\n后文 \``);
  });

  it('Markdown 原生 HTML 块保留字面链接，只处理实际媒体标签', async () => {
    const input = '<div>\n![字面](./literal.png)\n<img src="./real.png">\n</div>\n\n![真实](./next.png)';
    expect(await md(input)).toBe(`<div>\n![字面](./literal.png)\n<img src="${prefix}./real.png">\n</div>\n\n![真实](${prefix}./next.png)`);
  });

  it('处理引用容器中的目标，不支持的跨行目标明确报错', async () => {
    expect(await md('> [证据]: ./a.png "标题"\n- [附件]: ../b.pdf'))
      .toBe(`> [证据]: ${prefix}./a.png "标题"\n- [附件]: ${prefix}../b.pdf`);
    await expect(md('![图片](\n./a.png)')).rejects.toThrow(/跨行/);
    await expect(md('![图片](./a.png\n)')).rejects.toThrow(/跨行/);
    await expect(md('[图片]:\n  ./a.png')).rejects.toThrow(/跨行/);
    await expect(md('[多行\n标题](./a.png)')).rejects.toThrow(/跨行/);
  });

  it('只换算 Lute 识别的真实地址，行内公式、多行块公式、元数据中的同名地址逐字保留', async () => {
    const literals = [
      '---\r\ntitle: "[x](./a)"\r\n---',
      '行内 $[x](./a)$ 与 $<img src="./a">$',
      '$$\r\n![公式](./a)\r\n\r\n[x](./a)\r\n$$',
      '> $$\r\n> [x](./a)\r\n> $$',
    ].join('\r\n\r\n');
    const content = literals + '\r\n\r\n$[x](./a)$ ![证据](./a) [附件](./a) <img src="./a">';
    const saved = await md(content);
    expect(saved).toBe(literals + '\r\n\r\n$[x](./a)$ ![证据](' + prefix + './a) [附件](' + prefix + './a) <img src="' + prefix + './a">');
    expect(await md('$[x](./a)$')).toBe('$[x](./a)$');
    expect(await md('$$\n[x](./a)\n$$')).toBe('$$\n[x](./a)\n$$');
    expect(await md('---\ntitle: "[x](./a)"\n---\n\n![图](./a)')).toBe('---\ntitle: "[x](./a)"\n---\n\n![图](' + prefix + './a)');
  });

  it('金额、转义的美元符和代码示例不遮住相邻图片和引用定义', async () => {
    const input = '单价 $10，![真](./real.png) 售价 $20，\\$[附件](./real.pdf)\n\n' +
      '`$[样例](./code)$` ![另图][证据]\n\n[证据]: ./real.png';
    expect(await md(input)).toBe(input.replaceAll('./real', prefix + './real'));
  });

  it('同目录逐字不变，docx 原样返回', async () => {
    const text = '![x](./a.png)\r\n<img src="./b">';
    expect(await rebaseDocumentResources(text, '/case/./旧.md', '/case/新.md', 'markdown')).toBe(text);
    expect(await rebaseDocumentResources(text, 'C:\\a\\x.docx', 'D:\\b\\y.docx', 'docx')).toBe(text);
  });

  it('支持 Windows 同盘与 UNC 共享，同目录大小写不敏感', async () => {
    expect(await rebaseDocumentResources('![x](./a.png)', 'C:\\案件\\旧.md', 'c:\\输出\\新.md', 'markdown'))
      .toBe('![x](../%E6%A1%88%E4%BB%B6/./a.png)');
    expect(await rebaseDocumentResources('[x](a)', 'C:\\Data\\a.md', 'c:\\data\\b.md', 'markdown')).toBe('[x](a)');
    expect(await rebaseDocumentResources('[x](a)', '\\\\server\\share\\a\\old.md', '\\\\SERVER\\share\\b\\new.md', 'markdown'))
      .toBe('[x](../a/a)');
  });

  it('没有相对地址时可以跨盘保存，空白包裹的绝对链接不会被加前缀', async () => {
    const text = '纯文本与 [远端](https://example.test/a) 和 <img src=" https://example.test/x ">';
    expect(await rebaseDocumentResources(text, 'C:\\a\\x.md', 'D:\\b\\y.md', 'markdown')).toBe(text);
    expect(await md('内联 <img src=" ./x.png ">')).toBe('内联 <img src=" ' + prefix + './x.png ">');
  });

  it('原生 HTML 样式表与 SVG 图片只换算相对地址', async () => {
    const input = '<link rel="stylesheet" href="a.css"><svg><image xlink:href="./图.png"/><image href="#icon"/></svg>';
    expect(await rebaseDocumentResources(input, from, to, 'html'))
      .toBe(input.replace('a.css', prefix + 'a.css').replace('./图.png', prefix + './图.png'));
  });

  it('保留长行中未闭合的方括号，按顺序换算后续多处图片', async () => {
    const unmatched = '['.repeat(50000);
    const line = '![证据](./a.png) ';
    expect(await md(unmatched + '\n\n' + line.repeat(2000)))
      .toBe(unmatched + '\n\n' + line.replace('./a.png', prefix + './a.png').repeat(2000));
  });

  it('识别普通段落、列表和引用的图片续行，保留同一列表内的真正缩进代码及围栏', async () => {
    const input = [
      '段落\n    ![实图](./real.png)',
      '- 证据\n    ![实图](./real.png)',
      '- 证据\n\n    ![实图](./real.png)',
      '1. 清单\n    [证物](./real.png)',
      '> 1. 清单\n>     ![实图](./real.png)',
      '- 证据\n\n    <img src="./real.png">',
      '- 证据\n\n    [图]: ./real.png',
      '- 证据\n\n      ![代码](./code.png)',
      '- 证据\n\n    ~~~\n    ![代码](./code.png)\n    ~~~',
      '另起段落', '    ![代码](./code.png)',
    ].join('\n\n');
    expect(await md(input)).toBe(input.replaceAll('./real.png', prefix + './real.png'));
    // Lute 将转义的感叹号后面的方括号仍视为普通链接。
    expect(await md('\\![链接](./doc.pdf)')).toBe('\\![链接](' + prefix + './doc.pdf)');
  });

  it('只换算 CSS 中真实的本地资源，保留引号、注释、普通字符串、绝对地址和内嵌图', async () => {
    const text = [
      '<div style="background: url( ./cover.png )">证据</div>',
      '<span STYLE=\'background:url("./照片 1.png")\'>图</span>',
      '<style>',
      '@import "./theme.css"; /* url(./注释.png) */',
      '.a {background: url(\'./bg(1).png?q=1#part\'), URL(./icon.svg); content: "url(./字面.png)"}',
      '.b {background: url(data:image/png;base64,AAAA),url(//example.test/a.png),url(#clip),url(/a.png)}',
      '</style>',
      '<!-- <style>.a {background:url(./注释.png)}</style> -->',
      '<pre><span style="background: url(./代码.png)">示例</span></pre>',
    ].join('\n');
    const expected = text.replace(/\.\/(?=cover|照片|theme|bg|icon)/g, prefix + './');
    expect(await rebaseDocumentResources(text, from, to, 'html')).toBe(expected);
    expect(await md(text)).toBe(expected);
  });

  it('无法判定的 CSS 地址不能静默另存到错误目录', async () => {
    await expect(md('<div style="background:url(./a.png">')).rejects.toThrow(/CSS/);
    await expect(md('<style>.a{background:url(./a\\ b.png)}</style>')).rejects.toThrow(/CSS/);
    await expect(md('<div style="background:url(&quot;./a.png&quot;)">')).rejects.toThrow(/CSS/);
  });

  it('无法安全表示的跨盘、不同共享根、非绝对路径以及 HTML base 抛错', async () => {
    await expect(rebaseDocumentResources('[x](a)', 'C:\\a\\x.md', 'D:\\b\\y.md', 'markdown')).rejects.toThrow(/磁盘/);
    await expect(rebaseDocumentResources('[x](a)', '\\\\srv\\one\\x.md', '\\\\srv\\two\\y.md', 'markdown')).rejects.toThrow(/共享/);
    await expect(rebaseDocumentResources('[x](a)', 'relative/x.md', '/a/y.md', 'markdown')).rejects.toThrow(/绝对路径/);
    await expect(rebaseDocumentResources('[x](a)', '\\\\?\\C:\\a\\x.md', 'C:\\b\\y.md', 'markdown')).rejects.toThrow(/设备路径/);
    await expect(rebaseDocumentResources('<base href="../"><img src="./a">', from, to, 'html')).rejects.toThrow(/base/);
    await expect(rebaseDocumentResources('<img src="&#47;absolute.png">', from, to, 'html')).rejects.toThrow(/实体/);
    await expect(rebaseDocumentResources('<img src="&#47absolute.png">', from, to, 'html')).rejects.toThrow(/实体/);
    await expect(rebaseDocumentResources('<img src="a\\b.png">', from, to, 'html')).rejects.toThrow(/反斜杠/);
    await expect(rebaseDocumentResources('<img srcset="a.png,b.png 1x">', from, to, 'html')).rejects.toThrow(/歧义/);
    await expect(md('[x](&#47;absolute.png)')).rejects.toThrow(/实体/);
  });
});
