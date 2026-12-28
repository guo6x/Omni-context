import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initDatabase, { Database } from '../src/db/sqlite.js';
import type { EmbeddingService } from '../src/embedding/service.js';
import { testEmbeddingService } from './helpers/test-embedding-service.js';

function service(overrides: Record<string, unknown> = {}): EmbeddingService {
  return {
    ...testEmbeddingService,
    getConfiguredMode: () => 'local',
    getInfo: () => ({ ...testEmbeddingService.getInfo(), mode: 'local', modelSha256Verified: true }),
    ...overrides,
  } as unknown as EmbeddingService;
}

describe('desktop 1024-dimensional index lifecycle', () => {
  let db: Database;
  const local = service();
  beforeEach(async () => {
    db = initDatabase(':memory:');
    await db.runMigrations();
    db.attachEmbeddingService(local);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.close();
  });

  async function legacy() {
    await db.exec('DROP TABLE vec_entities; CREATE VIRTUAL TABLE vec_entities USING vec0(entity_id TEXT PRIMARY KEY, embedding FLOAT[384])');
    const first = await db.addEntity({ type: 'concept', name: 'A', embedding: [1, ...Array(383).fill(0)] });
    await db.addEntity({ type: 'concept', name: 'B' });
    await db.addAssertion({ subject_id: first.id, predicate: 'has_goal', literal_value: 'Test', confidence: 1 });
    await db.setMeta('userSetting', 'unchanged');
    return first;
  }

  async function expectOriginal(id: string) {
    const index = await db.embeddingIndexStatus(local);
    expect(index.dimensions.entities).toBe(384);
    expect(await db.getEmbeddingIndexManifests()).toHaveLength(0);
    expect(await db.vectorSearch([1, ...Array(383).fill(0)])).toContainEqual(expect.objectContaining({ id }));
    expect(await db.getMeta('userSetting')).toBe('unchanged');
    expect(await db.get('SELECT length(embedding) AS n FROM entities WHERE id=?', [id])).toEqual({ n: 384 * 8 });
  }

  it('creates both indexes with no model call, indexes manual entries and does not reset them on restart', async () => {
    const embed = vi.fn(testEmbeddingService.embedPassage);
    const s = service({ embedPassage: embed });
    db.attachEmbeddingService(s);
    await db.initializeEmptyEmbeddingIndexes(s);
    expect(embed).not.toHaveBeenCalled();
    expect(await db.embeddingIndexStatus(s)).toMatchObject({
      state: 'ready', dimensions: { entities: 1024, assertions: 1024, target: 1024 },
    });
    const a = await db.addEntity({ name: 'A', type: 'concept' });
    await db.addAssertion({ subject_id: a.id, predicate: 'has_goal', literal_value: 'Keep this', confidence: 1 });
    expect(embed).toHaveBeenCalledTimes(2);
    const before = await db.getEmbeddingIndexManifests();
    await db.initializeEmptyEmbeddingIndexes(s);
    expect(await db.getEmbeddingIndexManifests()).toEqual(before);
    expect(before.every(m => m.status === 'active' && m.dimension === 1024 && m.content_count === 1)).toBe(true);
    expect(await db.embeddingIndexStatus(s)).toMatchObject({ state: 'ready' });
    await db.run('DELETE FROM vec_assertions');
    expect(await db.embeddingIndexStatus(s)).toMatchObject({ state: 'needs_rebuild' });
  });

  it('does not retry a timed out embedding inside a decision transaction or index a fallback as E5', async () => {
    const embedPassage = vi.fn(testEmbeddingService.embedPassage);
    await db.initializeEmptyEmbeddingIndexes(local);
    db.attachEmbeddingService(service({ embedPassage }));
    await db.withTransaction(() => db.addEntity({ name: 'Keep decision', type: 'decision', embedding: undefined }));
    expect(embedPassage).not.toHaveBeenCalled();
    db.attachEmbeddingService(service({ getStatus: () => 'hash-fallback' }));
    const fallback = await db.addEntity({ name: 'Keep source', type: 'concept', embedding: Array(1024).fill(1) });
    expect(fallback.embedding).toBeUndefined();
    expect(await db.get('SELECT COUNT(*) AS n FROM entities')).toEqual({ n: 2 });
    expect(await db.get('SELECT COUNT(*) AS n FROM vec_entities')).toEqual({ n: 0 });
    expect((await db.embeddingIndexStatus(local)).state).toBe('needs_rebuild');
  });

  it('leaves evaluation, remote and custom installations alone', async () => {
    const remote = service({ getConfiguredMode: () => 'api', embedPassage: vi.fn() });
    await db.initializeEmptyEmbeddingIndexes(remote);
    expect((await db.embeddingIndexStatus(remote)).localRebuild).toBe(false);
    expect(remote.embedPassage).not.toHaveBeenCalled();
    await db.initializeEmptyEmbeddingIndexes(service({ getUsageProfile: () => ({ fingerprint: 'custom' }) }));
    vi.stubEnv('OMNI_EVALUATION_MODE', '1');
    await db.initializeEmptyEmbeddingIndexes(local);
    expect(await db.getEmbeddingIndexManifests()).toHaveLength(0);
  });

  it('does not upgrade a nonempty legacy database without confirmation, then preserves source fields and settings', async () => {
    const first = await legacy();
    const source = () => db.all('SELECT id, name, type, metadata, created_at, updated_at, access_count FROM entities ORDER BY id');
    const before = await source();
    await db.initializeEmptyEmbeddingIndexes(local);
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'needs_rebuild', localRebuild: true });
    await expectOriginal(first.id);
    expect(await db.rebuildAllEmbeddings(local)).toEqual({ entities: 2, assertions: 1 });
    expect(await source()).toEqual(before);
    expect(await db.getMeta('userSetting')).toBe('unchanged');
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'ready' });
    expect(await db.scanEmbeddingIntegrity()).toMatchObject({
      entity: { active: 2, vectors: 2, metadata: 2 }, assertion: { active: 1, vectors: 1, metadata: 1 },
      zeroVectors: 0, nanVectors: 0, staleVectors: 0, wrongDimensions: 0, orphanVectors: 0,
    });
    await db.run("UPDATE assertions SET invalidation_reason = 'correction'");
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'needs_rebuild' });
    expect(await db.get('SELECT count(*) AS n FROM vec_assertions')).toEqual({ n: 0 });
  });

  it('refuses an unverified artifact or a same-length hash fallback, even during a rebuild', async () => {
    const first = await legacy();
    const unverified = service({ getInfo: testEmbeddingService.getInfo });
    await expect(db.rebuildAllEmbeddings(unverified)).rejects.toThrow('EMBEDDING_LOCAL_MODEL_UNAVAILABLE');
    expect(await db.getMeta('embedding_rebuild_state')).toBeNull();
    const fallback = service({
      embedPassage: async (text: string) => ({ ...await testEmbeddingService.embedPassage(text), model: 'fallback-hash' }),
    });
    await expect(db.rebuildAllEmbeddings(fallback)).rejects.toThrow('EMBEDDING_LOCAL_MODEL_UNAVAILABLE');
    await expectOriginal(first.id);
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'interrupted' });
  });

  it('migrates local archival vectors atomically, preserving the raw content and skipping blank passages', async () => {
    await db.initializeEmptyEmbeddingIndexes(local);
    for (const [id, content] of [['one', 'archived project'], ['two', ''], ['three', 'no previous vector']]) {
      await db.run('INSERT INTO archival_memory(id, content, embedding) VALUES (?, ?, ?)',
        [id, content, id === 'three' ? null : Buffer.alloc(384 * 8)]);
    }
    expect((await db.embeddingIndexStatus(local)).state).toBe('needs_rebuild');
    const source = () => db.all('SELECT id, content, summary, tags, created_at, archived_at FROM archival_memory ORDER BY id');
    const before = await source();
    const sizes = () => db.all('SELECT length(embedding) AS n FROM archival_memory ORDER BY id');
    await db.exec(`CREATE TRIGGER fail_archive BEFORE UPDATE OF embedding ON archival_memory
      BEGIN SELECT RAISE(ABORT, 'archive interrupted'); END`);
    const embedPassage = vi.fn(testEmbeddingService.embedPassage);
    await expect(db.rebuildAllEmbeddings(service({ embedPassage }))).rejects.toThrow('archive interrupted');
    expect(await sizes()).toEqual([{ n: 3072 }, { n: null }, { n: 3072 }]);
    await db.exec('DROP TRIGGER fail_archive');
    await db.rebuildAllEmbeddings(service({ embedPassage }));
    expect(embedPassage).toHaveBeenCalledTimes(2);
    expect(await sizes()).toEqual([{ n: 8192 }, { n: 8192 }, { n: null }]);
    expect(await source()).toEqual(before);
    expect((await db.embeddingIndexStatus(local)).state).toBe('ready');
  });

  it('does not send archives to an API when rebuilding a remote profile', async () => {
    await db.run("INSERT INTO archival_memory(id, content, embedding) VALUES ('one','offline only',?)", [Buffer.alloc(3072)]);
    const embedPassage = vi.fn(testEmbeddingService.embedPassage);
    await db.rebuildAllEmbeddings(service({ getConfiguredMode: () => 'api', embedPassage }));
    expect(embedPassage).not.toHaveBeenCalled();
    expect(await db.get('SELECT length(embedding) AS n FROM archival_memory')).toEqual({ n: 3072 });
  });

  it('rolls back an activation error including model metadata, then resumes without embedding completed rows again', async () => {
    const first = await legacy();
    await db.exec(`CREATE TRIGGER fail_switch BEFORE INSERT ON app_meta WHEN NEW.key='embedding_usage_profile'
      BEGIN SELECT RAISE(ABORT,'fail atomic switch'); END`);
    await expect(db.rebuildAllEmbeddings(local)).rejects.toThrow('fail atomic switch');
    await expectOriginal(first.id);
    expect(await db.getMeta('embedding_model')).toBeNull();
    await db.exec('DROP TRIGGER fail_switch');
    const fn = vi.fn(testEmbeddingService.embedPassage);
    await db.rebuildAllEmbeddings(service({ embedPassage: fn }));
    expect(fn).not.toHaveBeenCalled();
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'ready' });
  });

  it('detects changes while building, refuses a second job and can retry against the newer source', async () => {
    const first = await legacy();
    let runs = 0;
    const changing = service({ embedPassage: async (text: string) => {
      if (++runs === 2) {
        expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'rebuilding', progress: { done: 1 } });
        await expect(db.rebuildAllEmbeddings(local)).rejects.toThrow('EMBEDDING_REBUILD_IN_PROGRESS');
        await db.run("UPDATE entities SET description = 'new version' WHERE id = ?", [first.id]);
      }
      return testEmbeddingService.embedPassage(text);
    } });
    await expect(db.rebuildAllEmbeddings(changing)).rejects.toThrow('EMBEDDING_SOURCE_CHANGED');
    await expectOriginal(first.id);
    await db.rebuildAllEmbeddings(local);
    expect(await db.get('SELECT description FROM entities WHERE id=?', [first.id])).toEqual({ description: 'new version' });
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'ready' });
  });

  it('never swaps zero vectors into a live index even if callers request a verification bypass', async () => {
    const first = await legacy();
    const invalid = service({ embedPassage: async () => ({ dimensions: 1024, embedding: Array(1024).fill(0), model: local.getUsageProfile().modelId }) });
    await expect(db.rebuildAllEmbeddings(invalid, undefined, { verifyBeforeActivate: false }))
      .rejects.toThrow('EMBEDDING_INVALID_SHADOW_VECTOR');
    await expectOriginal(first.id);
    await db.rebuildAllEmbeddings(local);
    expect(await db.embeddingIndexStatus(local)).toMatchObject({ state: 'ready' });
  });
});
