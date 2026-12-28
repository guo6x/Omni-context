const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { assertInside, assertProductionDependencies, prepareBundle } = require('./prepare-brain-bundle.cjs');
const { MODEL_FILES, REVISION, fetchModels, verifyModels, stageModels } = require('./offline-models.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-brain-bundle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const brain = path.join(root, 'brain-server');
  const staging = path.join(root, 'desktop-daemon', 'src-tauri', 'brain-server');
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const lock = { lockfileVersion: 3, packages: {
    '': { name: 'omni-context-brain-server' },
    'node_modules/sqlite3': { version: '5.1.7', integrity: 'test-integrity' },
    'node_modules/dev-only': { version: '1.0.0', dev: true },
  } };
  write(path.join(brain, 'package.json'), { name: 'omni-context-brain-server', version: '0.1.1' });
  write(path.join(brain, 'package-lock.json'), lock);
  write(path.join(brain, 'tsconfig.json'), {});
  write(path.join(brain, 'src', 'api-server.ts'), "console.log('redacted');");
  write(path.join(staging, '..', 'tauri.conf.json'), {});
  write(path.join(staging, 'node_modules', '.package-lock.json'), { packages: {
    'node_modules/sqlite3': lock.packages['node_modules/sqlite3'],
  } });
  write(path.join(staging, 'node_modules', 'sqlite3', 'package.json'), { version: '5.1.7' });
  write(path.join(staging, 'node_modules', 'sqlite3', 'build', 'Release', 'node_sqlite3.node'), 'fake binding');
  write(path.join(staging, 'dist', 'api-server.js'), 'old private-title logger');
  write(path.join(staging, 'dist', 'obsolete.js'), 'old removed module');
  const source = path.join(brain, 'models');
  const modelFiles = MODEL_FILES.map(({ file }) => {
    write(path.join(source, file), file);
    return { file, bytes: Buffer.byteLength(file), sha256: createHash('sha256').update(file).digest('hex') };
  });
  const compile = (output) => {
    for (const name of ['api-server.js', 'mcp-server.js', 'mcp-proxy.js']) write(path.join(output, name), "console.log('redacted');");
  };
  const options = { compile, modelFiles, modelSource: source, validateRuntime() {}, metadata: { commit: 'commit-fixture', tree: 'tree-fixture', clean: true } };
  return { root, brain, source, staging, write, options };
}

test('a clean build includes only the pinned model files and records their hashes without local paths', (t) => {
  const f = fixture(t);
  f.write(path.join(f.source, 'user-settings.json'), 'private fixture');
  const manifest = prepareBundle(f.root, f.options);
  assert.equal(fs.readFileSync(path.join(f.staging, 'dist', 'api-server.js'), 'utf8'), "console.log('redacted');");
  assert.equal(fs.existsSync(path.join(f.staging, 'dist', 'obsolete.js')), false);
  const target = path.join(f.staging, 'models');
  assert.deepEqual(verifyModels(target, f.options.modelFiles), manifest.models_sha256);
  assert.equal(Object.keys(manifest.models_sha256).length, 6);
  assert.match(fs.readFileSync(path.join(f.staging, 'offline-models-notices.txt'), 'utf8'), /Multilingual E5/);
  assert.equal(fs.existsSync(path.join(target, 'user-settings.json')), false);
  assert.equal(fs.readFileSync(path.join(f.staging, 'package-lock.json'), 'utf8'), fs.readFileSync(path.join(f.brain, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.source_commit, 'commit-fixture');
  assert.equal(manifest.source_tree, 'tree-fixture');
  assert.equal(manifest.source_worktree_clean, true);
  assert.equal(Object.keys(manifest.dist_sha256).length, 3);
  assert.equal(JSON.stringify(manifest).includes(f.root), false);
  assert.equal(fs.readdirSync(f.staging).some((name) => name.startsWith('.prepare-')), false);
});

test('a compile failure or incomplete fresh output cannot silently reuse old dist', (t) => {
  const f = fixture(t);
  assert.throws(() => prepareBundle(f.root, { ...f.options, compile() { throw new Error('compile failed'); } }), /compile failed/);
  assert.throws(() => prepareBundle(f.root, { ...f.options, compile() {} }), /Fresh Brain output is missing/);
  assert.equal(fs.readFileSync(path.join(f.staging, 'dist', 'api-server.js'), 'utf8'), 'old private-title logger');
  assert.equal(fs.existsSync(path.join(f.staging, 'bundle-inputs.json')), false);
  assert.equal(fs.readdirSync(f.staging).some((name) => name.startsWith('.prepare-')), false);
});

test('every missing or damaged artifact blocks the build, including both OCR languages', (t) => {
  const f = fixture(t);
  for (const { file } of f.options.modelFiles) {
    const input = path.join(f.source, file);
    fs.unlinkSync(input);
    f.write(path.join(f.staging, 'bundle-inputs.json'), { stale_success: true });
    assert.throws(() => prepareBundle(f.root, f.options), /Missing offline model/);
    assert.equal(fs.existsSync(path.join(f.staging, 'bundle-inputs.json')), false);
    f.write(input, 'x'.repeat(Buffer.byteLength(file)));
    assert.throws(() => prepareBundle(f.root, f.options), /SHA-256 mismatch/);
    f.write(input, file);
  }
});

test('a verified existing cache works offline and unexpected staged files stop packaging without deletion', (t) => {
  const f = fixture(t);
  const models = path.join(f.staging, 'models');
  stageModels(f.source, models, f.options.modelFiles);
  stageModels(models, models, f.options.modelFiles);
  f.write(path.join(models, '.env'), 'unrelated fixture');
  assert.throws(() => prepareBundle(f.root, f.options), /Unexpected model/);
  assert.equal(fs.readFileSync(path.join(models, '.env'), 'utf8'), 'unrelated fixture');
});

test('reject source and destination junctions before reading or overwriting a model', (t) => {
  const f = fixture(t);
  const models = path.join(f.staging, 'models');
  fs.mkdirSync(models);
  fs.symlinkSync(f.source, path.join(models, 'Xenova'), 'junction');
  assert.throws(() => stageModels(f.source, models, f.options.modelFiles), /link|junction/);
  fs.symlinkSync(f.source, path.join(f.brain, 'link'), 'junction');
  assert.throws(() => stageModels(path.join(f.brain, 'link'), path.join(f.root, 'other'), f.options.modelFiles), /link|junction/);
});

test('verification catches a model changed after staging before the success manifest is written', (t) => {
  const f = fixture(t);
  assert.throws(() => prepareBundle(f.root, { ...f.options, validateRuntime() {
    f.write(path.join(f.staging, 'models', 'tessdata', 'eng.traineddata.gz'), 'truncated');
  } }), /size mismatch/);
  assert.equal(fs.existsSync(path.join(f.staging, 'bundle-inputs.json')), false);
});

test('fetch verifies pinned bytes, works from cache, and never promotes partial or bad downloads', async (t) => {
  const f = fixture(t);
  const target = path.join(f.root, 'download');
  const files = f.options.modelFiles;
  const response = (url, content) => ({ url, ok: true, body: [Buffer.from(content)] });
  const first = files[0];
  await assert.rejects(fetchModels(target, [first], async url => response(url, 'x')), /size mismatch/);
  await assert.rejects(fetchModels(target, [first], async url => response(url, 'x'.repeat(first.bytes))), /SHA-256/);
  await assert.rejects(fetchModels(target, [first], async url => response(url, first.file + '!')), /Oversize/);
  assert.equal(fs.existsSync(path.join(target, first.file)), false);
  const seen = [];
  await fetchModels(target, files, async url => {
    assert.match(url, /^https:\/\//);
    if (url.includes('huggingface.co')) assert.ok(url.includes('/resolve/' + REVISION + '/'));
    else assert.match(url, /@1\.0\.0\/4\.0\.0_best_int\//);
    const spec = files.find(s => url.endsWith('/' + path.basename(s.file)));
    seen.push(spec.file);
    return response(url, spec.file);
  });
  assert.deepEqual(seen, files.map(s => s.file));
  await fetchModels(target, files, () => assert.fail('a verified cache needs no network'));
  verifyModels(target, files);
  f.write(path.join(target, first.file), 'do not overwrite');
  await assert.rejects(fetchModels(target, files, () => assert.fail('do not silently replace bad files')), /size mismatch/);
});

test('the packaged E5 revision and ONNX hash match the runtime profile', () => {
  const profile = fs.readFileSync(path.resolve(__dirname, '../../brain-server/src/embedding/profiles.ts'), 'utf8');
  const onnx = MODEL_FILES.find(entry => entry.file.endsWith('/model_quantized.onnx'));
  assert.equal(onnx.file, 'Xenova/multilingual-e5-large/onnx/model_quantized.onnx');
  assert.ok(profile.includes("modelRevision: '" + REVISION + "'"));
  assert.ok(profile.includes("modelSha256: '" + onnx.sha256 + "'"));
});

test('rejects missing native binding and mismatched production package versions', (t) => {
  const f = fixture(t);
  f.write(path.join(f.staging, 'node_modules', 'sqlite3', 'package.json'), { version: '0.0.0' });
  assert.throws(() => assertProductionDependencies(f.brain, f.staging), /does not match its lock/);
  f.write(path.join(f.staging, 'node_modules', 'sqlite3', 'package.json'), { version: '5.1.7' });
  fs.unlinkSync(path.join(f.staging, 'node_modules', 'sqlite3', 'build', 'Release', 'node_sqlite3.node'));
  assert.throws(() => assertProductionDependencies(f.brain, f.staging), /native sqlite3 binding is missing/);
});

test('rejects development-only dependencies and source changes during compilation', (t) => {
  const f = fixture(t);
  f.write(path.join(f.staging, 'node_modules', '.package-lock.json'), { packages: {
    'node_modules/sqlite3': { version: '5.1.7', integrity: 'test-integrity' },
    'node_modules/dev-only': { version: '1.0.0' },
  } });
  assert.throws(() => prepareBundle(f.root, f.options), /development-only dependency/);
  f.write(path.join(f.staging, 'node_modules', '.package-lock.json'), { packages: {
    'node_modules/sqlite3': { version: '5.1.7', integrity: 'test-integrity' },
  } });
  assert.throws(() => prepareBundle(f.root, { ...f.options, compile(output) {
    f.options.compile(output);
    f.write(path.join(f.brain, 'src', 'api-server.ts'), 'changed during compilation');
  } }), /sources changed while compiling/);
});

test('refuses generated-resource operations on a root or outside directory', () => {
  const root = path.resolve(os.tmpdir(), 'omni-safe-bundle');
  assert.throws(() => assertInside(root, root), /outside its exact directory/);
  assert.throws(() => assertInside(root, path.resolve(root, '..', 'other-project')), /outside its exact directory/);
});

test('a newly added source during compilation also invalidates the bundle', (t) => {
  const f = fixture(t);
  assert.throws(() => prepareBundle(f.root, { ...f.options, compile(output) {
    f.options.compile(output);
    f.write(path.join(f.brain, 'src', 'new-file.ts'), 'new source');
  } }), /sources changed while compiling/);
});

test('a runtime-binding validation failure blocks packaging and does not create a success manifest', (t) => {
  const f = fixture(t);
  f.write(path.join(f.staging, 'bundle-inputs.json'), { stale_success: true });
  assert.throws(() => prepareBundle(f.root, { ...f.options, validateRuntime() { throw new Error('native load failed'); } }), /native load failed/);
  assert.equal(fs.existsSync(path.join(f.staging, 'bundle-inputs.json')), false);
});
