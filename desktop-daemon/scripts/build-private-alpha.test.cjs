const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { checkExecutable, excludeTestCertificates, rustEnv } = require('./build-private-alpha.cjs');

test('local path checks include the user profile, target and Cargo caches in either encoding', () => {
  const env = { CARGO_HOME: path.resolve('local cargo 测试'), CARGO_TARGET_DIR: path.resolve('temp-built') };
  for (const prefix of [os.homedir(), env.CARGO_HOME, env.CARGO_TARGET_DIR]) {
    for (const enc of ['utf8', 'utf16le']) {
      assert.throws(() => checkExecutable(Buffer.from(prefix + '/lib.rs', enc), env), /Local build identity/);
    }
  }
  checkExecutable(Buffer.from('/omni-build/registry/src/lib.rs'), env);
});

test('remapping preserves other rustc arguments and leaves the caller environment unchanged', () => {
  const env = { CARGO_HOME: path.resolve('tool cache'), RUSTFLAGS: '-C opt-level=2' };
  const flags = rustEnv(env).CARGO_ENCODED_RUSTFLAGS.split('\x1f');
  assert.deepEqual(flags.slice(0, 2), ['-C', 'opt-level=2']);
  assert.ok(flags.includes('--remap-path-prefix=' + env.CARGO_HOME + '=/omni-build'));
  assert.equal(env.CARGO_ENCODED_RUSTFLAGS, undefined);
});

test('an unrecognized test file is preserved and stops packaging', t => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-generated-test-'));
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
  excludeTestCertificates(staging);
  const fixture = path.join(staging, 'node_modules/node-gyp/test/fixtures/server.key');
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, 'synthetic altered fixture');
  assert.throws(() => excludeTestCertificates(staging), /Unexpected/);
  assert.equal(fs.readFileSync(fixture, 'utf8'), 'synthetic altered fixture');
});

test('private uninstall wording distinguishes settings from retained memories in both languages', () => {
  const here = path.join(__dirname, '../src-tauri');
  const config = require('../src-tauri/tauri.acceptance.conf.json');
  const { nsis } = config.tauri.bundle.windows;
  assert.equal(config.tauri.bundle.identifier, 'com.omni-context.alpha');
  assert.equal(nsis.installMode, 'currentUser');
  assert.deepEqual(nsis.languages, ['SimpChinese', 'English']);
  const keys = nsis.languages.map(lang => {
    const input = fs.readFileSync(path.join(here, nsis.customLanguageFiles[lang]), 'utf8');
    assert.equal(input.charCodeAt(0), 0xfeff); // NSIS reads these UTF-8 includes directly.
    const lines = input.split(/\r?\n/).filter(s => s.startsWith('LangString '));
    assert.ok(lines.every(line => line.split(' ')[2] === '${LANG_' + lang.toUpperCase() + '}'));
    const messages = Object.fromEntries(lines.map(s => [s.split(' ')[1], s.split('"')[1]]));
    assert.equal(lines.length, Object.keys(messages).length);
    assert.match(messages.deleteAppData, lang === 'English' ? /settings.*Keep memories and logs/ : /设置.*保留记忆与日志/);
    assert.match(messages.appRunningOkKill, lang === 'English' ? /Cancel.*Unsaved/ : /取消.*未保存/);
    return Object.keys(messages).sort();
  });
  assert.deepEqual(keys[0], keys[1]);
});
