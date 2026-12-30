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
    const commands = install.split('        run: |')[1];
    assert.ok(commands.indexOf(' specs') < commands.indexOf('npm install'));
    assert.ok(commands.indexOf(' verify') > commands.lastIndexOf('npm install'));
    assert.doesNotMatch(install, /binding-linux-x64-gnu@\d/);
  }
});

import { lockedSpecs } from './ci-native-bindings.mjs';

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
import { spawnSync } from 'node:child_process';

test('安装后核验拒绝版本漂移与原生装载失败', () => {
  const dir = mkdtempSync(join(process.cwd(), '.ci-binding-test-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    cpSync('scripts/ci-native-bindings.mjs', join(dir, 'scripts/ci-native-bindings.mjs'));
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    const specs = lockedSpecs(lock);
    for (const [parent, name] of [['rolldown', '@rolldown/binding-linux-x64-gnu'], ['lightningcss', 'lightningcss-linux-x64-gnu']]) {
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
    const run = (args) => spawnSync(process.execPath, ['scripts/ci-native-bindings.mjs', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(run(['verify', ...specs]).status, 0);
    assert.equal(run(['verify', ...specs.slice(0, 1), 'lightningcss-linux-x64-gnu@0.0.0']).status, 1);
    const bindingJson = join(dir, 'node_modules/lightningcss-linux-x64-gnu/package.json');
    writeFileSync(bindingJson, JSON.stringify({ version: '0.0.0', main: 'index.js' }));
    assert.equal(run(['verify', ...specs]).status, 1);
    writeFileSync(bindingJson, JSON.stringify({ version: lock.packages['node_modules/lightningcss-linux-x64-gnu'].version, main: 'index.js' }));
    writeFileSync(join(dir, 'node_modules/lightningcss-linux-x64-gnu/index.js'), 'throw new Error("synthetic load failure");');
    assert.match(run(['verify', ...specs]).stderr, /synthetic load failure/);
    assert.equal(run(['verify', ...specs]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
