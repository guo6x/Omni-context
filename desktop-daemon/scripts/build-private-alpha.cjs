// Windows-only private Alpha. Keep the normal client, Cargo config and user
// profile untouched. Use the same prepared dependencies as the desktop build.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { assertInside, prepareBundle } = require('./prepare-brain-bundle.cjs');
const { verifyModels } = require('./offline-models.cjs');

const desktop = path.resolve(__dirname, '..');
const root = path.dirname(desktop);
const config = require('../src-tauri/tauri.acceptance.conf.json');
const name = config.package.productName;

// These four node-gyp 8.4.1 test-only assets are never needed by sqlite3 at
// runtime. Do not silently remove a different asset if a dependency changes.
const fixtures = {
  'ca-bundle.crt': 'f2310135e7b995f5d6c663999f710329c3387458c129cfb832801169fbb338fc',
  'ca.crt': 'c168d3c98b8db3a72974c404accab9ee284b788766093f307e1ed7abae32f8df',
  'server.crt': 'afab8adadc2ad8b999c09514064a29642c5f85b03f62f23bc5fdef0a3fcc0be7',
  'server.key': 'c32580d8a17af7cd462005acfc7187a6afb60a831286348ab7e30fefb3183caf',
};

function excludeTestCertificates(staging) {
  const files = [];
  for (const [file, digest] of Object.entries(fixtures)) {
    const item = path.join(staging, 'node_modules/node-gyp/test/fixtures', file);
    assertInside(staging, item);
    if (!fs.existsSync(item)) continue;
    if (createHash('sha256').update(fs.readFileSync(item)).digest('hex') !== digest) {
      throw new Error('Unexpected node-gyp test asset in generated staging. Check the dependency lock.');
    }
    files.push(item);
  }
  for (const file of files) fs.unlinkSync(file);
}

function localPrefixes(env) {
  const paths = new Set([os.homedir(), root, env.CARGO_HOME, env.RUSTUP_HOME, env.CARGO_TARGET_DIR]
    .filter(Boolean).map(p => path.resolve(p)));
  return [...paths].flatMap(p => [p, p.replaceAll('\\', '/')]);
}

function rustEnv(env) {
  // Use Cargo's argument separator so spaces and non-ASCII paths survive.
  const prior = env.CARGO_ENCODED_RUSTFLAGS ?? (env.RUSTFLAGS || '').split(/\s+/).filter(Boolean).join('\x1f');
  const flags = localPrefixes(env).map(p => '--remap-path-prefix=' + p + '=/omni-build');
  return { ...env, CARGO_ENCODED_RUSTFLAGS: [prior, ...flags].filter(Boolean).join('\x1f') };
}

function checkExecutable(bytes, env) {
  const names = [...localPrefixes(env), '\\Users\\' + os.userInfo().username + '\\', '/Users/' + os.userInfo().username + '/'];
  if (names.some(p => bytes.includes(Buffer.from(p)) || bytes.includes(Buffer.from(p, 'utf16le')))) {
    throw new Error('Local build identity found in the native binary. Do not distribute this package.');
  }
}

function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Requires Windows x64');
  const target = process.env.CARGO_TARGET_DIR;
  if (!target || !path.isAbsolute(target)) throw new Error('Provide a dedicated absolute CARGO_TARGET_DIR');
  const env = rustEnv(process.env);
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true });
  if (status.status !== 0 || status.stdout.trim()) throw new Error('Private Alpha requires a clean source tree');
  const run = (args) => {
    const result = spawnSync(process.execPath, args, { cwd: desktop, env, windowsHide: true, stdio: 'inherit' });
    if (result.error || result.status !== 0) throw new Error('Private Alpha build stopped');
  };
  run(['scripts/verify-controlled-files.mjs']);
  run(['node_modules/next/dist/bin/next', 'build', '--webpack']);
  const manifest = prepareBundle(root);
  if (!manifest.source_worktree_clean) throw new Error('Private Alpha requires a clean source tree');
  excludeTestCertificates(path.join(desktop, 'src-tauri/brain-server'));
  run(['node_modules/@tauri-apps/cli/tauri.js', 'build', '-c', 'src-tauri/tauri.acceptance.conf.json', '--bundles', 'nsis']);
  run(['scripts/verify-controlled-files.mjs']);
  const release = path.join(target, 'release');
  verifyModels(path.join(release, 'brain-server/models'));
  checkExecutable(fs.readFileSync(path.join(release, name + '.exe')), env);
  const installer = path.join(release, 'bundle/nsis', name + '_' + config.package.version + '_x64-setup.exe');
  if (fs.statSync(installer).mtimeMs <= Date.parse(manifest.built_at_utc)) throw new Error('Stale package');
  const hash = createHash('sha256').update(fs.readFileSync(installer)).digest('hex');
  console.log(JSON.stringify({ commit: manifest.source_commit, tree: manifest.source_tree, installer: path.basename(installer), sha256: hash }));
}

if (require.main === module) main();
module.exports = { checkExecutable, excludeTestCertificates, rustEnv };
