// The production loader is offline. Only this explicit build-time fetch may use
// the network. A normal build must validate the exact files it will ship.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');

const E5 = 'Xenova/multilingual-e5-large';
const REVISION = 'a19b072cb4f0cc8bf98b4e46f90a787a61380979';
const MODEL_FILES = [
  { file: 'Xenova/multilingual-e5-large/config.json', bytes: 792, sha256: 'b509e517b78bc01ce8fba4827592354df3fd1b3e077fe663fb58b6b7bddd0751' },
  { file: 'Xenova/multilingual-e5-large/tokenizer_config.json', bytes: 418, sha256: 'efb5c0d09722e5fe59a462cd2a9976ee216d55b037597d997cd3fe833216da15' },
  { file: 'Xenova/multilingual-e5-large/tokenizer.json', bytes: 17082660, sha256: '62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626' },
  { file: 'Xenova/multilingual-e5-large/onnx/model_quantized.onnx', bytes: 561768762, sha256: '0a8d65db9a36f810ba5da15249f13145fcdc7890e6656f1fd38cd8b7c4db1fca' },
  { file: 'tessdata/eng.traineddata.gz', bytes: 2952873, sha256: '45b4cb346724ac1774f1c36f42f182b887bcdb28ebe63e6fff90ac41f3fcff91' },
  { file: 'tessdata/chi_sim.traineddata.gz', bytes: 1718768, sha256: 'b8a23f10c7de500891eb458a8adc9cc58ab7f242f08b7d149f5e9aea4ad5db7c' },
];

function sourceUrls(file) {
  if (file.startsWith(E5 + '/')) {
    return ['https://huggingface.co/' + E5 + '/resolve/' + REVISION + '/' + file.slice(E5.length + 1)];
  }
  const language = path.basename(file, '.traineddata.gz');
  return ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/'].map(base =>
    base + '@tesseract.js-data/' + language + '@1.0.0/4.0.0_best_int/' + language + '.traineddata.gz');
}

function modelSource(root) {
  return path.resolve(process.env.OMNI_EMBEDDING_MODEL_ROOT || path.join(root, 'brain-server', 'models'));
}

function modelPath(root, file) {
  let cursor = path.resolve(root);
  for (const part of ['', ...file.split('/')]) {
    cursor = path.join(cursor, part);
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Refusing model symlink or junction: ' + file);
    }
  }
  return cursor;
}

function checkFile(target, spec) {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) throw new Error('Missing offline model: ' + spec.file
    + '. Run node desktop-daemon/scripts/offline-models.cjs --fetch or set OMNI_EMBEDDING_MODEL_ROOT.');
  if (!stat.isFile() || stat.size !== spec.bytes) throw new Error('Model size mismatch: ' + spec.file);
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(target, 'r');
  try {
    let count;
    while ((count = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, count));
  } finally {
    fs.closeSync(fd);
  }
  const digest = hash.digest('hex');
  if (digest !== spec.sha256) throw new Error('Model SHA-256 mismatch: ' + spec.file);
  return digest;
}

// Staging is globbed by Tauri. Refuse unknown entries instead of deleting
// previous build inputs or accidentally distributing other files.
function checkLayout(dir, files, prefix = '') {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error('Refusing model symlink or junction');
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error('Refusing model symlink or junction: ' + file);
    if (entry.isDirectory() && files.some(spec => spec.file.startsWith(file + '/'))) {
      checkLayout(path.join(dir, entry.name), files, file + '/');
    } else if (!entry.isFile() || !files.some(spec => spec.file === file)) {
      throw new Error('Unexpected model entry in generated staging: ' + file);
    }
  }
}

function verifyModels(dir, files = MODEL_FILES) {
  checkLayout(dir, files);
  return Object.fromEntries(files.map(spec => [spec.file, checkFile(modelPath(dir, spec.file), spec)]));
}

function stageModels(source, target, files = MODEL_FILES) {
  checkLayout(target, files);
  const inputs = files.map(spec => {
    const src = modelPath(source, spec.file);
    const dest = modelPath(target, spec.file);
    checkFile(src, spec);
    return { src, dest };
  });
  for (const { src, dest } of inputs) {
    if (src === dest) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest) && fs.statSync(dest).nlink !== 1) {
      throw new Error('Refusing to replace a linked staging file');
    }
    fs.copyFileSync(src, dest);
  }
}

function stageNotices(dir) {
  const name = 'offline-models-notices.txt';
  const output = modelPath(dir, name);
  if (fs.existsSync(output) && fs.statSync(output).nlink !== 1) {
    throw new Error('Refusing to replace a linked notice');
  }
  fs.copyFileSync(path.join(__dirname, name), output);
}

async function fetchModels(dir, files = MODEL_FILES, request = fetch) {
  for (const spec of files) {
    const dest = modelPath(dir, spec.file);
    if (fs.existsSync(dest)) {
      checkFile(dest, spec);
      continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = fs.mkdtempSync(path.join(path.dirname(dest), '.fetch-'));
    try {
      const urls = sourceUrls(spec.file);
      for (const [index, url] of urls.entries()) {
        const download = path.join(tmp, String(index));
        try {
          const response = await request(url, { signal: AbortSignal.timeout(20 * 60_000) });
          if (!response.ok || !response.body || !response.url.startsWith('https://')) {
            throw new Error('Invalid HTTPS response ' + response.status);
          }
          let received = 0;
          await pipeline(response.body, async function* (body) {
            for await (const chunk of body) {
              received += chunk.length;
              if (received > spec.bytes) throw new Error('Oversize download');
              yield chunk;
            }
          }, fs.createWriteStream(download, { flags: 'wx' }));
          checkFile(download, spec);
          fs.copyFileSync(download, dest, fs.constants.COPYFILE_EXCL);
          console.log('Verified offline model: ' + spec.file);
          break;
        } catch (err) {
          if (index === urls.length - 1) throw new Error('Cannot fetch ' + spec.file + ': ' + err.message);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}

async function main() {
  const root = path.resolve(__dirname, '../..');
  const source = modelSource(root);
  if (process.argv[2] === '--fetch') {
    await fetchModels(source);
  } else if (process.argv[2] === '--stage') {
    const target = path.join(root, 'desktop-daemon/src-tauri/brain-server/models');
    stageModels(source, target);
    stageNotices(path.dirname(target));
    verifyModels(target);
  } else if (process.argv[2] === '--verify' && process.argv[3]) {
    verifyModels(path.resolve(process.argv[3]));
  } else {
    throw new Error('Expected --fetch, --stage or --verify <models-directory>');
  }
  console.log('Offline models verified: E5 + English and Simplified Chinese OCR');
}

if (require.main === module) main().catch(err => { console.error(err.message); process.exitCode = 1; });

module.exports = { MODEL_FILES, REVISION, fetchModels, modelSource, stageModels, stageNotices, verifyModels };
