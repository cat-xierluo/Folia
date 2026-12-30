#!/usr/bin/env python3
"""生成 Unicode 16.0 默认大小写折叠表；--check 验证已有文件。"""
import json
from pathlib import Path
import sys
import unicodedata

if unicodedata.unidata_version != '16.0.0':
    raise SystemExit(f'需要 Python Unicode 16.0.0，当前为 {unicodedata.unidata_version}')

single = []
multi = []
for code in range(0x110000):
    char = chr(code)
    folded = char.casefold()
    if folded == char:
        continue
    if len(folded) == 1:
        single.append((code, ord(folded)))
    else:
        multi.append((code, folded))

ranges = []
i = 0
while i < len(single):
    best, step = i + 1, 1
    for candidate in (1, 2):
        j = i + 1
        while (j < len(single) and single[j][0] - single[j - 1][0] == candidate
               and single[j][1] - single[j][0] == single[i][1] - single[i][0]):
            j += 1
        if j > best:
            best, step = j, candidate
    start, target = single[i]
    ranges.append((start, single[best - 1][0], step, target - start))
    i = best

lines = [
    '// 由 scripts/generate-unicode-case-fold.py 生成；Unicode 16.0.0 默认 case folding。',
    '// 区间字段：起点、终点、步长、偏移；单码点与多码点折叠均不依赖运行时 Unicode 版本。',
    'const ranges: ReadonlyArray<readonly [number, number, number, number]> = [',
]
for start, end, step, delta in ranges:
    lines.append(f'  [0x{start:X}, 0x{end:X}, {step}, {delta}],')
lines += ['];', '', 'const expansions: Readonly<Record<number, string>> = {']
for code, folded in multi:
    lines.append(f'  0x{code:X}: {json.dumps(folded, ensure_ascii=True)}, // {unicodedata.name(chr(code), "UNNAMED")}')
lines += [
    '};', '',
    '/** Unicode 16.0 默认完整大小写折叠，逐码点处理，不执行兼容归一化。 */',
    'export function unicodeCaseFold(value: string): string {',
    "  let result = '';",
    '  for (const character of value) {',
    '    const code = character.codePointAt(0)!;',
    '    const expansion = expansions[code];',
    '    if (expansion !== undefined) { result += expansion; continue; }',
    '    let low = 0;',
    '    let high = ranges.length - 1;',
    '    while (low <= high) {',
    '      const middle = (low + high) >>> 1;',
    '      const [start, end, step, delta] = ranges[middle];',
    '      if (code < start) high = middle - 1;',
    '      else if (code > end) low = middle + 1;',
    '      else {',
    '        result += (code - start) % step === 0 ? String.fromCodePoint(code + delta) : character;',
    '        break;',
    '      }',
    '    }',
    '    if (low > high) result += character;',
    '  }',
    '  return result;',
    '}', '',
]
output = '\n'.join(lines)
target = Path(__file__).resolve().parents[1] / 'src/services/unicodeCaseFold.ts'
if '--check' in sys.argv:
    if not target.exists() or target.read_text(encoding='utf-8') != output:
        raise SystemExit('生成文件与 Unicode 16.0.0 不一致')
    print(f'Unicode 16.0.0: {len(ranges)} 区间、{len(multi)} 多码点映射，生成文件一致')
else:
    target.write_text(output, encoding='utf-8')
    print(f'生成 Unicode 16.0.0：{len(ranges)} 区间、{len(multi)} 多码点映射')
