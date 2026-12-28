import { describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { hasDefaultOcrData } from '../src/ocr/pipeline.js';

describe('default offline OCR readiness', () => {
  it('requires both readable, non-empty gzip files used by the worker', () => {
    const base = mkdtempSync(join(tmpdir(), 'omni-ocr-'));
    const dir = join(base, 'tessdata');
    const data = gzipSync('synthetic sample');
    try {
      expect(hasDefaultOcrData(dir)).toBe(false);
      mkdirSync(dir);
      writeFileSync(join(dir, 'eng.traineddata.gz'), data);
      writeFileSync(join(dir, 'other.traineddata.gz'), data);
      writeFileSync(join(dir, 'chi_sim.traineddata'), data);
      expect(hasDefaultOcrData(dir)).toBe(false);
      const chinese = join(dir, 'chi_sim.traineddata.gz');
      for (const bad of [Buffer.alloc(0), Buffer.from('not a model'), gzipSync(''), data.subarray(0, -1)]) {
        writeFileSync(chinese, bad);
        expect(hasDefaultOcrData(dir)).toBe(false);
      }
      writeFileSync(chinese, data);
      expect(hasDefaultOcrData(dir)).toBe(true);
      rmSync(join(dir, 'eng.traineddata.gz'));
      expect(hasDefaultOcrData(dir)).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
