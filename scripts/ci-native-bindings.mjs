import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const bindings = [
  ['rolldown', '@rolldown/binding-linux-x64-gnu'],
  ['lightningcss', 'lightningcss-linux-x64-gnu'],
];
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

/** Native packages are selected for the Node host, not the Rust bundle target. */
export function hostBindings(platform, arch) {
  const suffixes = {
    'darwin-arm64': 'darwin-arm64',
    'darwin-x64': 'darwin-x64',
    'win32-x64': 'win32-x64-msvc',
    'win32-arm64': 'win32-arm64-msvc',
    'linux-x64': 'linux-x64-gnu',
  };
  const suffix = suffixes[`${platform}-${arch}`];
  if (!suffix) throw new Error(`Unsupported build host: ${platform}-${arch}`);
  return [
    ['rolldown', `@rolldown/binding-${suffix}`],
    ['lightningcss', `lightningcss-${suffix}`],
  ];
}

export function lockedSpecs(lock, selectedBindings = bindings) {
  return selectedBindings.map(([parent, name]) => {
    const version = lock.packages?.[`node_modules/${parent}`]?.optionalDependencies?.[name];
    const entryVersion = lock.packages?.[`node_modules/${name}`]?.version;
    if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || version !== entryVersion) {
      throw new Error(`lockfile 中 ${parent} 与 ${name} 的版本缺失或不一致`);
    }
    return `${name}@${version}`;
  });
}

async function main() {
  const verifyHost = process.argv[2] === 'verify-host';
  const selectedBindings = verifyHost ? hostBindings(process.platform, process.arch) : bindings;
  const specs = lockedSpecs(readJson('package-lock.json'), selectedBindings);
  if (process.argv[2] === 'specs') {
    console.log(specs.join('\n'));
    return;
  }
  if (verifyHost ? process.argv.length !== 3
    : process.argv[2] !== 'verify' || process.argv.slice(3).join('\n') !== specs.join('\n')) {
    throw new Error('绑定版本与安装前 lockfile 不一致');
  }
  const require = createRequire(import.meta.url);
  for (const [index, [parent, name]] of selectedBindings.entries()) {
    const version = specs[index].slice(name.length + 1);
    const parentJson = readJson(`node_modules/${parent}/package.json`);
    const bindingJson = readJson(`node_modules/${name}/package.json`);
    if (parentJson.optionalDependencies?.[name] !== version || bindingJson.version !== version) {
      throw new Error(`已安装的 ${parent} 与 ${name} 版本不一致`);
    }
    require(name); // 加载实际构建宿主的原生模块，缺失或 ABI 不兼容时失败。
    console.log(`${parent}: ${parentJson.version}; ${name}: ${bindingJson.version}`);
  }
  await import('rolldown');
  require('lightningcss').transform({ filename: 'ci.css', code: Buffer.from('a { color: red }') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
