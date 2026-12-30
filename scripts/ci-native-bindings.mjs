import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const bindings = [
  ['rolldown', '@rolldown/binding-linux-x64-gnu'],
  ['lightningcss', 'lightningcss-linux-x64-gnu'],
];
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function lockedSpecs(lock) {
  return bindings.map(([parent, name]) => {
    const version = lock.packages?.[`node_modules/${parent}`]?.optionalDependencies?.[name];
    const entryVersion = lock.packages?.[`node_modules/${name}`]?.version;
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || version !== entryVersion) {
      throw new Error(`lockfile 中 ${parent} 与 ${name} 的版本缺失或不一致`);
    }
    return `${name}@${version}`;
  });
}

async function main() {
  const specs = lockedSpecs(readJson('package-lock.json'));
  if (process.argv[2] === 'specs') {
    console.log(specs.join('\n'));
    return;
  }
  if (process.argv[2] !== 'verify' || process.argv.slice(3).join('\n') !== specs.join('\n')) {
    throw new Error('绑定版本与安装前 lockfile 不一致');
  }
  const require = createRequire(import.meta.url);
  for (const [index, [parent, name]] of bindings.entries()) {
    const version = specs[index].slice(name.length + 1);
    const parentJson = readJson(`node_modules/${parent}/package.json`);
    const bindingJson = readJson(`node_modules/${name}/package.json`);
    if (parentJson.optionalDependencies?.[name] !== version || bindingJson.version !== version) {
      throw new Error(`已安装的 ${parent} 与 ${name} 版本不一致`);
    }
    require(name); // 加载实际的 Linux 原生模块，缺失或 ABI 不兼容时失败。
    console.log(`${parent}: ${parentJson.version}; ${name}: ${bindingJson.version}`);
  }
  await import('rolldown');
  require('lightningcss').transform({ filename: 'ci.css', code: Buffer.from('a { color: red }') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
