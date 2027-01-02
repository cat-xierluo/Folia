import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');

test('两个 CI job 都从 lockfile 取得绑定版本并检查装载', () => {
  const jobs = workflow.split(/^  (?:test|playwright):/m).slice(1);
  assert.equal(jobs.length, 2);
  for (const job of jobs) {
    const install = job.split(/^      - name: /m).find((step) => step.startsWith('Install dependencies'));
    assert.ok(install);
    assert.match(install, /node scripts\/ci-native-bindings\.mjs specs/);
    assert.match(install, /node scripts\/ci-native-bindings\.mjs verify/);
    const commands = install.split('        run: |')[1].trim().split(/\r?\n/).map((line) => line.trim());
    assert.deepEqual(commands, [
      'node --test scripts/ci-native-bindings.test.mjs',
      'bindings=$(node scripts/ci-native-bindings.mjs specs)',
      'mapfile -t binding_specs <<< "$bindings"',
      'npm ci --include=optional --no-audit --no-fund',
      'git diff --exit-code -- package.json package-lock.json',
      'node scripts/ci-native-bindings.mjs verify "${binding_specs[@]}"',
    ]);
    assert.doesNotMatch(install, /npm\s+install\b|--no-save/);
    assert.doesNotMatch(install, /binding-linux-x64-gnu@\d/);
  }
});

import { hostBindings, lockedSpecs } from './ci-native-bindings.mjs';

test('发布构建使用受审 npm 锁文件并核验宿主绑定', () => {
  const release = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.doesNotMatch(release, /pnpm install|pnpm\/action-setup/);
  assert.match(release, /npm ci --include=optional/);
  assert.match(release, /git diff --exit-code -- package.json package-lock.json/);
  assert.match(release, /node scripts\/ci-native-bindings\.mjs verify-host/);
  assert.match(release, /tauriScript: npm run tauri/);
  assert.ok(release.indexOf('npm ci --include=optional') < release.indexOf('verify-host'));
  assert.ok(release.indexOf('verify-host') < release.indexOf('uses: tauri-apps/tauri-action'));
});

test('发版准备 PR 在 Windows 预检相同的锁定安装和实际构建', () => {
  const preflight = workflow.split(/^  release-windows-preflight:/m)[1];
  assert.ok(preflight);
  assert.match(preflight, /startsWith\(github.head_ref, 'release\/'\)/);
  assert.match(preflight, /runs-on: windows-latest/);
  assert.match(preflight, /npm ci --include=optional --no-audit --no-fund/);
  assert.match(preflight, /node scripts\/ci-native-bindings\.mjs verify-host/);
  assert.match(preflight, /npm run tauri -- --version/);
  assert.match(preflight, /npm run build/);
  assert.doesNotMatch(preflight, /tauri-apps\/tauri-action|TAURI_SIGNING_PRIVATE_KEY/);
});

test('release 支持的三种构建宿主均有完整原生绑定锁定记录', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  for (const [platform, arch, suffix] of [
    ['darwin', 'arm64', 'darwin-arm64'],
    ['darwin', 'x64', 'darwin-x64'],
    ['win32', 'x64', 'win32-x64-msvc'],
  ]) {
    const selection = hostBindings(platform, arch);
    assert.deepEqual(selection.map(([, name]) => name), [`@rolldown/binding-${suffix}`, `lightningcss-${suffix}`]);
    const specs = lockedSpecs(lock, selection);
    assert.equal(specs.length, 2);
    for (const [, name] of selection) {
      assert.ok(specs.includes(`${name}@${lock.packages[`node_modules/${name}`].version}`));
    }
  }
  assert.throws(() => hostBindings('freebsd', 'x64'), /Unsupported build host/);
});

test('从当前 lockfile 的父包与平台条目推导版本', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  const specs = lockedSpecs(lock);
  assert.equal(specs.length, 2);
  for (const [parent, name] of [['rolldown', '@rolldown/binding-linux-x64-gnu'], ['lightningcss', 'lightningcss-linux-x64-gnu']]) {
    assert.ok(specs.includes(`${name}@${lock.packages[`node_modules/${parent}`].optionalDependencies[name]}`));
  }
});

test('锁定条目缺失或与父包不一致时拒绝安装', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  lock.packages['node_modules/@rolldown/binding-linux-x64-gnu'].version = '1.0.1';
  assert.throws(() => lockedSpecs(lock), /缺失或不一致/);
  lock.packages['node_modules/@rolldown/binding-linux-x64-gnu'].version = lock.packages['node_modules/rolldown'].optionalDependencies['@rolldown/binding-linux-x64-gnu'];
  delete lock.packages['node_modules/lightningcss'];
  assert.throws(() => lockedSpecs(lock), /缺失或不一致/);
});

import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

for (const mode of ['verify', 'verify-host']) {
  test(`${mode} 安装后核验拒绝版本漂移与原生装载失败`, () => {
    const selectedBindings = mode === 'verify-host'
      ? hostBindings(process.platform, process.arch)
      : hostBindings('linux', 'x64');
    const dir = mkdtempSync(join(tmpdir(), 'folia-ci-binding-test-'));
    try {
      mkdirSync(join(dir, 'scripts'));
      cpSync('scripts/ci-native-bindings.mjs', join(dir, 'scripts/ci-native-bindings.mjs'));
      const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
      const specs = lockedSpecs(lock, selectedBindings);
      for (const [parent, name] of selectedBindings) {
        const version = lock.packages[`node_modules/${name}`].version;
        for (const [pkg, json, code] of [
          [parent, { version, optionalDependencies: { [name]: version }, main: 'index.js' }, parent === 'lightningcss' ? 'exports.transform = () => ({});' : 'module.exports = {};'],
          [name, { version, main: 'index.js' }, 'module.exports = {};'],
        ]) {
          const path = join(dir, 'node_modules', pkg);
          mkdirSync(path, { recursive: true });
          writeFileSync(join(path, 'package.json'), JSON.stringify(json));
          writeFileSync(join(path, 'index.js'), code);
        }
      }
      const args = mode === 'verify-host' ? [mode] : [mode, ...specs];
      const run = (cliArgs = args) => spawnSync(process.execPath, ['scripts/ci-native-bindings.mjs', ...cliArgs], {
        cwd: dir, encoding: 'utf8', timeout: 10_000,
      });
      const success = run();
      assert.equal(success.status, 0, success.stderr);
      for (const [, name] of selectedBindings) assert.ok(success.stdout.includes(name));

      const [parent, name] = selectedBindings[1];
      const invalidArgs = mode === 'verify-host' ? [mode, ...specs] : [mode, specs[0], `${name}@0.0.0`];
      const invalid = run(invalidArgs);
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.match(invalid.stderr, /绑定版本与安装前 lockfile 不一致/);

      const parentJson = join(dir, 'node_modules', parent, 'package.json');
      const parentManifest = readFileSync(parentJson, 'utf8');
      const versionDrift = JSON.parse(parentManifest);
      versionDrift.optionalDependencies[name] = '0.0.0';
      writeFileSync(parentJson, JSON.stringify(versionDrift));
      const parentMismatch = run();
      assert.equal(parentMismatch.status, 1, parentMismatch.stderr);
      assert.match(parentMismatch.stderr, /已安装的 .* 版本不一致/);
      writeFileSync(parentJson, parentManifest);

      const bindingJson = join(dir, 'node_modules', name, 'package.json');
      const bindingManifest = readFileSync(bindingJson, 'utf8');
      writeFileSync(bindingJson, JSON.stringify({ version: '0.0.0', main: 'index.js' }));
      const bindingMismatch = run();
      assert.equal(bindingMismatch.status, 1, bindingMismatch.stderr);
      assert.match(bindingMismatch.stderr, /已安装的 .* 版本不一致/);
      writeFileSync(bindingJson, bindingManifest);

      writeFileSync(join(dir, 'node_modules', name, 'index.js'), 'throw new Error("synthetic load failure");');
      const loadFailure = run();
      assert.equal(loadFailure.status, 1, loadFailure.stderr);
      assert.match(loadFailure.stderr, /synthetic load failure/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
