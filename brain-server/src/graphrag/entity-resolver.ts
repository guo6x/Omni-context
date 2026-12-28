import { v4 as uuidv4 } from 'uuid';
import { Database } from '../db/sqlite.js';
import { Entity, Relationship, EntityType } from '../shared-types.js';
import { cosineSimilarity, decodeEmbedding } from '../utils/math.js';
import { serializeEntityPassage } from '../embedding/serialization.js';

export interface EmbeddingService {
  embed(text: string): Promise<{ embedding: number[] }>;
  embedPassage?(text: string): Promise<{ embedding: number[] }>;
}

export interface MergeCandidate {
  id: string;
  canonicalId: string;
  candidateEntityId: string;
  candidateName: string;
  candidateType: EntityType;
  similarity?: number;
  reason: string;
}

export interface ResolutionResult {
  entitiesToCreate: Entity[];
  /** Completed writer calls, excluded from planned creates; an outer transaction may still roll them back. */
  persistedEntities: Entity[];
  entitiesToUpdate: Array<{
    id: string;
    name: string;
    description?: string;
    tags?: string[];
    embedding?: number[];
    metadata?: Record<string, unknown>;
    created_at?: string;
    access_count?: number;
  }>;
  relationshipsToCreate: Relationship[];
  idMap: Record<string, string>;
  mergeCandidates: MergeCandidate[];
  diagnostics: {
    input_entities: number;
    batch_entities: number;
    created: number;
    updated: number;
    auto_merged: number;
    candidate_merge: number;
    rejected: number;
    rejected_relationships: number;
  };
}

export interface ResolveEntitiesOptions {
  /** Optional persistence boundary; existing callers retain their transaction semantics. */
  persistEntity?: (entity: Entity) => Promise<Entity>;
  /** Called synchronously after the writer resolves, before later work can fail; not an outer-commit hook. */
  onEntityPersisted?: (entity: Entity) => void;
}

const AUTO_SEMANTIC_TYPES = new Set<EntityType>(['tool', 'architecture_pattern']);
const NEVER_AUTO_MERGE_TYPES = new Set<EntityType>(['decision', 'preference', 'goal', 'event', 'task', 'question', 'person', 'project']);
const CONTEXT_GATED_TYPES = new Set<EntityType>(['person', 'project', 'task', 'question']);
const MAX_CANDIDATES = 20;
const KNN_RECALL = 80;
const EMBEDDING_CONCURRENCY = 4;
const REVIEW_SIMILARITY = 0.88;
const AUTO_THRESHOLDS: Partial<Record<EntityType, number>> = {
  tool: 0.95,
  architecture_pattern: 0.96,
};

interface Candidate {
  id: string;
  name: string;
  type: EntityType;
  description: string;
  tags: string[];
  metadata: Record<string, unknown>;
  embedding?: number[];
  created_at: string;
  access_count: number;
  isNew?: boolean;
}

export function normalizeName(name: string): string {
  return name.trim().toLocaleLowerCase().replace(/\s+/g, ' ');
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { return asRecord(JSON.parse(value)); } catch { return {}; }
  }
  return asRecord(value);
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    try { return parseStringArray(JSON.parse(value)); } catch { return []; }
  }
  return [];
}

function mergeMetadata(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const current = merged[key];
    if (current === undefined || current === null) {
      merged[key] = value;
    } else if (Array.isArray(current) && Array.isArray(value)) {
      const seen = new Set<string>();
      merged[key] = [...current, ...value].filter((item) => {
        const encoded = JSON.stringify(item);
        if (seen.has(encoded)) return false;
        seen.add(encoded);
        return true;
      });
    } else if (typeof current === 'object' && current && typeof value === 'object' && value && !Array.isArray(value)) {
      merged[key] = mergeMetadata(asRecord(current), asRecord(value));
    } else if (current !== value) {
      const conflicts = asRecord(merged._field_conflicts);
      const values = Array.isArray(conflicts[key]) ? conflicts[key] as unknown[] : [current];
      if (!values.some((item) => JSON.stringify(item) === JSON.stringify(value))) values.push(value);
      merged._field_conflicts = { ...conflicts, [key]: values };
    }
  }
  return merged;
}

function contextIdentity(entity: Pick<Entity, 'metadata' | 'observed_at' | 'event_time' | 'valid_from' | 'valid_until'>): {
  subject?: string;
  document?: string;
  source?: string;
  start?: string;
  end?: string;
} {
  const metadata = asRecord(entity.metadata);
  const provenance = asRecord(metadata.provenance);
  const chunks = Array.isArray(metadata.extraction_chunks) ? metadata.extraction_chunks : [];
  const firstChunk = asRecord(chunks[0]);
  return {
    subject: typeof metadata.subject_id === 'string' ? metadata.subject_id : undefined,
    document: typeof firstChunk.document_id === 'string'
      ? firstChunk.document_id
      : typeof provenance.document_id === 'string' ? provenance.document_id : undefined,
    source: typeof firstChunk.source === 'string'
      ? firstChunk.source
      : typeof provenance.source === 'string' ? provenance.source : undefined,
    start: entity.valid_from || entity.event_time || entity.observed_at,
    end: entity.valid_until,
  };
}

function temporalCompatible(a: ReturnType<typeof contextIdentity>, b: ReturnType<typeof contextIdentity>): boolean {
  if (!a.start || !b.start) return true;
  const aStart = Date.parse(a.start);
  const bStart = Date.parse(b.start);
  const aEnd = a.end ? Date.parse(a.end) : Number.POSITIVE_INFINITY;
  const bEnd = b.end ? Date.parse(b.end) : Number.POSITIVE_INFINITY;
  if (![aStart, bStart, aEnd, bEnd].every((value) => Number.isFinite(value) || value === Number.POSITIVE_INFINITY)) return false;
  return aStart <= bEnd && bStart <= aEnd;
}

function contextsCompatible(a: Entity | Candidate, b: Entity | Candidate): boolean {
  const left = contextIdentity(a);
  const right = contextIdentity(b);
  if (left.subject && right.subject) return left.subject === right.subject && temporalCompatible(left, right);
  if (left.document && right.document) return left.document === right.document && temporalCompatible(left, right);
  if (left.source && right.source) return left.source === right.source && temporalCompatible(left, right);
  return false;
}

async function embedBounded(entities: Entity[], embeddingService?: EmbeddingService): Promise<void> {
  if (!embeddingService) return;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(EMBEDDING_CONCURRENCY, entities.length) }, async () => {
    while (cursor < entities.length) {
      const index = cursor++;
      const entity = entities[index];
      if (entity.embedding) continue;
      try {
        const embedPassage = embeddingService.embedPassage?.bind(embeddingService)
          || embeddingService.embed.bind(embeddingService);
        entity.embedding = (await embedPassage(serializeEntityPassage(entity))).embedding;
      } catch (error) {
        console.warn(`[resolveEntities] Generating embedding failed for entity "${entity.name}":`, error);
      }
    }
  });
  await Promise.all(workers);
}

async function loadCandidates(db: Database, entity: Entity): Promise<Candidate[]> {
  const normalized = normalizeName(entity.name);
  const exact = await db.all<Record<string, unknown>>(
    `SELECT id, name, type, description, tags, metadata, embedding, created_at, access_count
     FROM entities
     WHERE type = ? AND lower(trim(name)) = ?
       AND json_extract(metadata, '$.merged_into') IS NULL
     LIMIT ?`,
    [entity.type, normalized, MAX_CANDIDATES]
  );
  const rows = new Map<string, Record<string, unknown>>(exact.map((row) => [String(row.id), row]));
  if (entity.embedding && rows.size < MAX_CANDIDATES) {
    const vector = await db.vectorSearch(entity.embedding, KNN_RECALL);
    const ids = vector
      .filter((candidate) => candidate.type === entity.type && !rows.has(candidate.id))
      .slice(0, MAX_CANDIDATES - rows.size)
      .map((candidate) => candidate.id);
    if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',');
      const vectorRows = await db.all<Record<string, unknown>>(
        `SELECT id, name, type, description, tags, metadata, embedding, created_at, access_count
         FROM entities WHERE id IN (${placeholders})`,
        ids
      );
      for (const row of vectorRows) rows.set(String(row.id), row);
    }
  }
  return [...rows.values()].slice(0, MAX_CANDIDATES).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    type: row.type as EntityType,
    description: typeof row.description === 'string' ? row.description : '',
    tags: parseStringArray(row.tags),
    metadata: parseJsonRecord(row.metadata),
    embedding: row.embedding ? decodeEmbedding(row.embedding as Buffer) : undefined,
    created_at: String(row.created_at),
    access_count: typeof row.access_count === 'number' ? row.access_count : 0,
  }));
}

async function queueCandidate(
  db: Database,
  entity: Entity,
  canonical: Candidate,
  similarity: number | undefined,
  reason: string,
): Promise<MergeCandidate> {
  const id = uuidv4();
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO entity_merge_candidates (
       id, canonical_id, candidate_entity_id, candidate_name, candidate_type,
       similarity, reason, context, status, operator, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
    [id, canonical.id, entity.id, entity.name, entity.type, similarity ?? null, reason, JSON.stringify(contextIdentity(entity)), now]
  );
  return {
    id,
    canonicalId: canonical.id,
    candidateEntityId: entity.id,
    candidateName: entity.name,
    candidateType: entity.type,
    similarity,
    reason,
  };
}

export async function resolveEntities(
  entities: Entity[],
  relationships: Relationship[],
  db: Database,
  embeddingService?: EmbeddingService,
  options: ResolveEntitiesOptions = {},
): Promise<ResolutionResult> {
  const localIdMap: Record<string, string> = {};
  const batch: Entity[] = [];
  const batchByKey = new Map<string, Entity>();

  for (const entity of entities) {
    const key = `${normalizeName(entity.name)}:::${entity.type}`;
    const existing = batchByKey.get(key);
    const mayFold = existing
      && !NEVER_AUTO_MERGE_TYPES.has(entity.type)
      && (!CONTEXT_GATED_TYPES.has(entity.type) || contextsCompatible(existing, entity));
    if (!existing || !mayFold) {
      const clone: Entity = { ...entity, tags: entity.tags ? [...entity.tags] : [] };
      batch.push(clone);
      if (!existing) batchByKey.set(key, clone);
      localIdMap[entity.id] = clone.id;
      continue;
    }
    localIdMap[entity.id] = existing.id;
    if ((entity.description || '').length > (existing.description || '').length) existing.description = entity.description;
    existing.tags = Array.from(new Set([...(existing.tags || []), ...(entity.tags || [])]));
    existing.metadata = mergeMetadata(asRecord(existing.metadata), asRecord(entity.metadata));
  }

  await embedBounded(batch, embeddingService);

  const newByType = new Map<EntityType, Candidate[]>();
  const aliases: Entity[] = [];
  const updates = new Map<string, ResolutionResult['entitiesToUpdate'][number]>();
  const finalIdMap: Record<string, string> = {};
  const mergeCandidates: MergeCandidate[] = [];
  const queuedEntityIds = new Set<string>();
  const persistedEntities: Entity[] = [];
  const persistForReview = async (entity: Entity): Promise<void> => {
    const saved = await (options.persistEntity ? options.persistEntity(entity) : db.addEntity(entity));
    persistedEntities.push(saved);
    options.onEntityPersisted?.(saved);
    queuedEntityIds.add(entity.id);
  };

  for (const entity of batch) {
    const candidates = [
      ...(await loadCandidates(db, entity)),
      ...(newByType.get(entity.type) || []),
    ].slice(0, MAX_CANDIDATES);
    const normalized = normalizeName(entity.name);
    const exact = candidates.find((candidate) => normalizeName(candidate.name) === normalized);
    let matched: Candidate | undefined;
    let mergeReason = '';
    let mergeSimilarity: number | undefined;

    if (exact) {
      const incomingMetadata = asRecord(entity.metadata);
      const exactMetadata = asRecord(exact.metadata);
      const protectsConfirmedMemory = entity.type === 'memory'
        && exactMetadata.user_confirmed === true
        && incomingMetadata.authority === 'ai_derived';
      if (protectsConfirmedMemory) {
        if (!exact.isNew) {
          await persistForReview(entity);
          mergeCandidates.push(await queueCandidate(db, entity, exact, 1, 'confirmed_memory_update_requires_review'));
        }
      } else if (NEVER_AUTO_MERGE_TYPES.has(entity.type)) {
        if (!exact.isNew) {
          await persistForReview(entity);
          mergeCandidates.push(await queueCandidate(db, entity, exact, 1, 'exact_name_manual_only'));
        }
      } else if (CONTEXT_GATED_TYPES.has(entity.type) && !contextsCompatible(entity, exact)) {
        if (!exact.isNew) {
          await persistForReview(entity);
          mergeCandidates.push(await queueCandidate(db, entity, exact, 1, 'exact_name_context_mismatch'));
        }
      } else {
        matched = exact;
        mergeReason = 'normalized_name_exact';
        mergeSimilarity = 1;
      }
    }

    if (!matched && !exact && entity.embedding) {
      let best: Candidate | undefined;
      let bestSimilarity = -1;
      for (const candidate of candidates) {
        if (!candidate.embedding) continue;
        const similarity = cosineSimilarity(entity.embedding, candidate.embedding);
        if (similarity > bestSimilarity) {
          best = candidate;
          bestSimilarity = similarity;
        }
      }
      const threshold = AUTO_THRESHOLDS[entity.type];
      if (best && AUTO_SEMANTIC_TYPES.has(entity.type) && threshold !== undefined && bestSimilarity >= threshold) {
        matched = best;
        mergeReason = 'type_specific_semantic_match';
        mergeSimilarity = bestSimilarity;
      } else if (best && bestSimilarity >= REVIEW_SIMILARITY && !best.isNew) {
        await persistForReview(entity);
        mergeCandidates.push(await queueCandidate(db, entity, best, bestSimilarity, 'semantic_review_required'));
      }
    }

    if (matched) {
      finalIdMap[entity.id] = matched.id;
      if ((entity.description || '').length > matched.description.length) matched.description = entity.description || '';
      matched.tags = Array.from(new Set([...matched.tags, ...(entity.tags || [])]));
      matched.metadata = mergeMetadata(matched.metadata, asRecord(entity.metadata));
      const entityCreatedAt = entity.created_at || new Date().toISOString();
      if (entityCreatedAt < matched.created_at) matched.created_at = entityCreatedAt;
      matched.access_count += entity.access_count || 0;
      if (!matched.embedding && entity.embedding) matched.embedding = entity.embedding;
      if (!matched.isNew) {
        updates.set(matched.id, {
          id: matched.id,
          name: matched.name,
          description: matched.description,
          tags: matched.tags,
          embedding: matched.embedding,
          metadata: matched.metadata,
          created_at: matched.created_at,
          access_count: matched.access_count,
        });
      }
      const mergedAt = new Date().toISOString();
      aliases.push({
        ...entity,
        metadata: {
          ...asRecord(entity.metadata),
          merged_into: matched.id,
          merge_reason: mergeReason,
          similarity: mergeSimilarity,
          merge_operator: 'system',
          merged_at: mergedAt,
        },
        tags: Array.from(new Set([...(entity.tags || []), 'merged-alias'])),
      });
    } else {
      finalIdMap[entity.id] = entity.id;
      if (!queuedEntityIds.has(entity.id)) {
        const candidate: Candidate = {
          id: entity.id,
          name: entity.name,
          type: entity.type,
          description: entity.description || '',
          tags: entity.tags ? [...entity.tags] : [],
          metadata: asRecord(entity.metadata),
          embedding: entity.embedding,
          created_at: entity.created_at || new Date().toISOString(),
          access_count: entity.access_count || 0,
          isNew: true,
        };
        const list = newByType.get(entity.type) || [];
        list.push(candidate);
        newByType.set(entity.type, list);
      }
    }
  }

  const newEntities = [...newByType.values()].flat().map((candidate): Entity => ({
    id: candidate.id,
    name: candidate.name,
    type: candidate.type,
    description: candidate.description,
    tags: candidate.tags,
    embedding: candidate.embedding,
    metadata: candidate.metadata,
    created_at: candidate.created_at,
    updated_at: new Date().toISOString(),
    last_accessed: new Date().toISOString(),
    access_count: candidate.access_count,
  }));

  const resolvedIdMap: Record<string, string> = {};
  for (const [originalId, representativeId] of Object.entries(localIdMap)) {
    resolvedIdMap[originalId] = finalIdMap[representativeId] || representativeId;
  }
  const relationshipsToCreate: Relationship[] = [];
  const seenRelationships = new Set<string>();
  let rejectedRelationships = 0;
  for (const relationship of relationships) {
    const sourceId = resolvedIdMap[relationship.source_id] || relationship.source_id;
    const targetId = resolvedIdMap[relationship.target_id] || relationship.target_id;
    if (sourceId === targetId) {
      rejectedRelationships++;
      continue;
    }
    const key = `${sourceId}:${relationship.type}:${targetId}`;
    if (seenRelationships.has(key)) {
      rejectedRelationships++;
      continue;
    }
    seenRelationships.add(key);
    relationshipsToCreate.push({ ...relationship, source_id: sourceId, target_id: targetId });
  }

  return {
    entitiesToCreate: [...newEntities, ...aliases],
    persistedEntities,
    entitiesToUpdate: [...updates.values()],
    relationshipsToCreate,
    idMap: resolvedIdMap,
    mergeCandidates,
    diagnostics: {
      input_entities: entities.length,
      batch_entities: batch.length,
      created: newEntities.length + queuedEntityIds.size,
      updated: updates.size,
      auto_merged: aliases.length,
      candidate_merge: mergeCandidates.length,
      rejected: 0,
      rejected_relationships: rejectedRelationships,
    },
  };
}


// P0-11: Merge review queue operations
//
// confirmMerge redirects every reference to the alias entity onto the canonical
// entity — relationships, assertions, FTS rows, and vector embeddings. Without
// these redirects the previous implementation only flipped a metadata flag on
// the alias row, leaving the alias fully reachable from the graph and invisible
// to no one. revertMerge now uses a stable audit id (`${mergeId}_audit`) instead
// of a LIKE fuzzy match on `${mergeId}_audit_${Date.now()}`, so an audit row can
// be reverted unambiguously even if multiple candidates share a mergeId prefix.
export interface MergeAction {
  action: 'confirm' | 'reject' | 'revert';
  mergeCandidateId: string;
  operator?: string;
}

// Stable audit id derived from the candidate id. Used by confirmMerge when
// inserting the audit row and by revertMerge when looking it up.
function auditIdFor(mergeId: string): string {
  return `${mergeId}_audit`;
}

interface ReversibleMergeSnapshot {
  schema_version: 2;
  canonical_id: string;
  alias_id: string;
  merged_at: string;
  alias_entity: { metadata: string | null; updated_at: string };
  canonical_entity: { metadata: string | null; updated_at: string };
  relationships: Array<{
    row: Record<string, unknown>;
    original_source_id: string;
    original_target_id: string;
    new_source_id: string;
    new_target_id: string;
    disposition: 'redirected' | 'collision_removed' | 'self_loop_removed';
  }>;
  assertions: Array<{
    row: Record<string, unknown>;
    original_subject_id: string;
    original_object_id: string | null;
    new_subject_id: string;
    new_object_id: string | null;
  }>;
  fts_entities: Record<string, unknown>[];
  vec_entities: Array<{ entity_id: string; embedding_base64: string }>;
}

async function insertSnapshotRow(
  db: Database,
  table: 'relationships' | 'assertions',
  row: Record<string, unknown>,
): Promise<void> {
  const columns = Object.keys(row);
  const quoted = columns.map((column) => `"${column.replaceAll('"', '""')}"`).join(', ');
  const placeholders = columns.map(() => '?').join(', ');
  await db.run(
    `INSERT INTO ${table} (${quoted}) VALUES (${placeholders})`,
    columns.map((column) => row[column]),
  );
}

export interface MergeConfirmResult {
  redirectedRelationships: number;
  redirectedAssertions: number;
  redirectedFts: number;
  redirectedVec: number;
  auditId: string;
}

export async function confirmMerge(db: Database, mergeId: string): Promise<MergeConfirmResult> {
  const result: MergeConfirmResult = {
    redirectedRelationships: 0,
    redirectedAssertions: 0,
    redirectedFts: 0,
    redirectedVec: 0,
    auditId: auditIdFor(mergeId),
  };

  await db.withTransaction(async () => {
    const row = await db.get<any>(
      "SELECT * FROM entity_merge_candidates WHERE id = ? AND status = 'pending'",
      [mergeId]
    );
    if (!row) throw new Error("Merge candidate not found or already processed");

    const canonicalId = row.canonical_id;
    const candidateId = row.candidate_entity_id;
    if (!candidateId) throw new Error("Candidate entity id missing — cannot redirect");
    if (canonicalId === candidateId) throw new Error("Cannot merge entity into itself");
    const now = new Date().toISOString();

    const aliasEntity = await db.get<any>(
      'SELECT metadata, updated_at FROM entities WHERE id = ?',
      [candidateId],
    );
    if (!aliasEntity) throw new Error('Candidate entity missing — cannot snapshot merge');
    const canonicalEntity = await db.get<any>(
      'SELECT metadata, updated_at FROM entities WHERE id = ?',
      [canonicalId],
    );
    if (!canonicalEntity) throw new Error('Canonical entity missing — cannot snapshot merge');
    const relationshipSnapshot = await db.all<Record<string, unknown>>(
      'SELECT * FROM relationships WHERE source_id = ? OR target_id = ? ORDER BY id',
      [candidateId, candidateId],
    );
    const assertionSnapshot = await db.all<Record<string, unknown>>(
      'SELECT * FROM assertions WHERE subject_id = ? OR object_id = ? ORDER BY id',
      [candidateId, candidateId],
    );
    let ftsSnapshot: Record<string, unknown>[] = [];
    try {
      ftsSnapshot = await db.all<Record<string, unknown>>(
        'SELECT entity_id, name, description, tags FROM fts_entities WHERE entity_id = ?',
        [candidateId],
      );
    } catch { /* FTS5 is optional. */ }
    let vecSnapshot: Array<{ entity_id: string; embedding_base64: string }> = [];
    try {
      const rows = await db.all<any>(
        'SELECT entity_id, embedding FROM vec_entities WHERE entity_id = ?',
        [candidateId],
      );
      vecSnapshot = rows.map((item) => ({
        entity_id: item.entity_id,
        embedding_base64: Buffer.from(item.embedding).toString('base64'),
      }));
    } catch { /* sqlite-vec is optional. */ }

    const relationshipJournal = (relationshipSnapshot as any[]).map((relationship) => ({
      row: relationship,
      original_source_id: relationship.source_id,
      original_target_id: relationship.target_id,
      new_source_id: relationship.source_id === candidateId ? canonicalId : relationship.source_id,
      new_target_id: relationship.target_id === candidateId ? canonicalId : relationship.target_id,
      disposition: 'redirected' as ReversibleMergeSnapshot['relationships'][number]['disposition'],
    }));
    const assertionJournal = (assertionSnapshot as any[]).map((assertion) => ({
      row: assertion,
      original_subject_id: assertion.subject_id,
      original_object_id: assertion.object_id ?? null,
      new_subject_id: assertion.subject_id === candidateId ? canonicalId : assertion.subject_id,
      new_object_id: assertion.object_id === candidateId ? canonicalId : (assertion.object_id ?? null),
    }));
    const snapshot: ReversibleMergeSnapshot = {
      schema_version: 2,
      canonical_id: canonicalId,
      alias_id: candidateId,
      merged_at: now,
      alias_entity: { metadata: aliasEntity.metadata ?? null, updated_at: aliasEntity.updated_at },
      canonical_entity: { metadata: canonicalEntity.metadata ?? null, updated_at: canonicalEntity.updated_at },
      relationships: relationshipJournal,
      assertions: assertionJournal,
      fts_entities: ftsSnapshot,
      vec_entities: vecSnapshot,
    };

    // 1) Redirect each relationship by stable row id. Collisions and introduced
    // self-loops delete only the alias-origin row; unrelated canonical rows are
    // never touched. The full pre-merge rows remain in the audit snapshot.
    for (const journal of relationshipJournal) {
      const relationship = journal.row as any;
      const sourceId = journal.new_source_id;
      const targetId = journal.new_target_id;
      const collision = sourceId === targetId ? true : Boolean(await db.get(
        `SELECT id FROM relationships
         WHERE source_id = ? AND target_id = ? AND type = ? AND id <> ?`,
        [sourceId, targetId, relationship.type, relationship.id],
      ));
      if (collision) {
        journal.disposition = sourceId === targetId ? 'self_loop_removed' : 'collision_removed';
        await db.run('DELETE FROM relationships WHERE id = ?', [relationship.id]);
      } else {
        await db.run(
          'UPDATE relationships SET source_id = ?, target_id = ? WHERE id = ?',
          [sourceId, targetId, relationship.id],
        );
      }
    }
    result.redirectedRelationships = relationshipSnapshot.length;

    // 2) Redirect assertions. subject_id is NOT NULL with ON DELETE CASCADE;
    // object_id is nullable with ON DELETE RESTRICT. Neither restricts UPDATE,
    // so we can repoint both columns directly. The mirror assertions created
    // for relationships (id LIKE 'relationship:%') have their subject_id set
    // to the relationship's source entity, so they are repointed here too.
    const subjRes = await db.run(
      'UPDATE assertions SET subject_id = ? WHERE subject_id = ?',
      [canonicalId, candidateId]
    );
    const objRes = await db.run(
      'UPDATE assertions SET object_id = ? WHERE object_id = ?',
      [canonicalId, candidateId]
    );
    result.redirectedAssertions = (subjRes.changes ?? 0) + (objRes.changes ?? 0);

    // 3) Drop the alias's FTS row. The canonical row will be refreshed below.
    // fts_entities is a virtual table — wrap in try/catch in case FTS5 is not
    // available in the current build.
    try {
      const ftsRes = await db.run(
        'DELETE FROM fts_entities WHERE entity_id = ?',
        [candidateId]
      );
      result.redirectedFts = ftsRes.changes ?? 0;
    } catch {
      result.redirectedFts = 0;
    }

    // 4) Drop the alias's vector row. vec_entities is a sqlite-vec virtual
    // table and may not be loaded in every environment.
    try {
      const vecRes = await db.run(
        'DELETE FROM vec_entities WHERE entity_id = ?',
        [candidateId]
      );
      result.redirectedVec = vecRes.changes ?? 0;
    } catch {
      result.redirectedVec = 0;
    }

    // 5) Soft-hide the alias entity (preserve row for audit trail).
    // loadCandidates and searchEntities both filter
    // json_extract(metadata, '$.merged_into') IS NULL.
    await db.run(
      "UPDATE entities SET metadata = json_set(COALESCE(metadata, '{}'), '$.merged_into', ?, '$.merge_reason', 'manual_confirm', '$.merged_at', ?), updated_at = ? WHERE id = ?",
      [canonicalId, now, now, candidateId]
    );

    // 6) Refresh canonical's FTS row so that any future search picks up the
    // merged-in description/tags. We re-read the canonical row to capture the
    // post-merge name/description/tags.
    const canon = await db.get<any>(
      'SELECT name, description, tags FROM entities WHERE id = ?',
      [canonicalId]
    );
    if (canon) {
      try {
        await db.run('DELETE FROM fts_entities WHERE entity_id = ?', [canonicalId]);
        await db.run(
          'INSERT INTO fts_entities (entity_id, name, description, tags) VALUES (?, ?, ?, ?)',
          [canonicalId, canon.name ?? '', canon.description ?? '', canon.tags ?? '']
        );
      } catch {
        // FTS5 unavailable — search will fall back to LIKE queries on entities.
      }
    }

    // 7) Update candidate status. confirmed_at is recorded separately from
    // reviewed_at so the queue can distinguish "confirmed then reverted"
    // (reviewed_at set, confirmed_at set, reverted_at set) from "rejected"
    // (reviewed_at set, confirmed_at NULL).
    await db.run(
      "UPDATE entity_merge_candidates SET status = 'confirmed', reviewed_at = ?, confirmed_at = ? WHERE id = ?",
      [now, now, mergeId]
    );

    // 8) Write audit log with stable id and redirect summary. The id is
    // `${mergeId}_audit` (no timestamp suffix) so revertMerge can look it
    // up by exact match instead of LIKE prefix matching.
    await db.run(
      `INSERT INTO entity_merge_audit
        (id, canonical_id, alias_id, merge_reason, similarity, operator, snapshot, created_at,
         redirected_relationships, redirected_assertions, redirected_fts, redirected_vec)
       VALUES (?, ?, ?, ?, ?, 'system', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         canonical_id = excluded.canonical_id,
         alias_id = excluded.alias_id,
         merge_reason = excluded.merge_reason,
         similarity = excluded.similarity,
         operator = excluded.operator,
         snapshot = excluded.snapshot,
         created_at = excluded.created_at,
         reverted_at = NULL,
         redirected_relationships = excluded.redirected_relationships,
         redirected_assertions = excluded.redirected_assertions,
         redirected_fts = excluded.redirected_fts,
         redirected_vec = excluded.redirected_vec`,
      [
        result.auditId,
        canonicalId,
        candidateId,
        row.reason ?? 'manual_confirm',
        row.similarity ?? null,
        JSON.stringify(snapshot),
        now,
        result.redirectedRelationships,
        result.redirectedAssertions,
        result.redirectedFts,
        result.redirectedVec,
      ]
    );
  });

  return result;
}

export async function rejectMerge(db: Database, mergeId: string): Promise<void> {
  await db.withTransaction(async () => {
    const row = await db.get<any>(
      "SELECT * FROM entity_merge_candidates WHERE id = ? AND status = 'pending'",
      [mergeId]
    );
    if (!row) throw new Error("Merge candidate not found or already processed");

    const now = new Date().toISOString();
    await db.run(
      "UPDATE entity_merge_candidates SET status = 'rejected', reviewed_at = ? WHERE id = ?",
      [now, mergeId]
    );
  });
}

export async function revertMerge(db: Database, mergeId: string): Promise<void> {
  await db.withTransaction(async () => {
    // Stable audit id — exact match instead of LIKE prefix fuzzy match.
    const auditId = auditIdFor(mergeId);
    const audit = await db.get<any>(
      'SELECT * FROM entity_merge_audit WHERE id = ?',
      [auditId]
    );
    if (!audit) {
      throw new Error('Merge audit record not found — check mergeId and current status');
    }
    if (audit.reverted_at) return;

    const now = new Date().toISOString();
    const snapshot = JSON.parse(audit.snapshot) as ReversibleMergeSnapshot;
    if (snapshot.schema_version !== 2 || snapshot.alias_id !== audit.alias_id || snapshot.canonical_id !== audit.canonical_id) {
      throw new Error('Merge audit snapshot is not reversibly restorable');
    }

    // Restore every alias-origin relationship by stable id. A redirected row
    // is removed first; collision-deleted rows are simply reinserted.
    for (const journal of snapshot.relationships) {
      await db.run('DELETE FROM relationships WHERE id = ?', [journal.row.id]);
      await insertSnapshotRow(db, 'relationships', journal.row);
    }

    // Assertions were never deleted, so restore the exact pre-merge endpoints.
    for (const journal of snapshot.assertions) {
      const assertion = journal.row as any;
      const restored = await db.run(
        'UPDATE assertions SET subject_id = ?, object_id = ? WHERE id = ?',
        [assertion.subject_id, assertion.object_id, assertion.id],
      );
      if ((restored.changes ?? 0) !== 1) throw new Error(`Assertion missing during merge revert: ${assertion.id}`);
    }

    try {
      await db.run('DELETE FROM fts_entities WHERE entity_id = ?', [audit.alias_id]);
      for (const row of snapshot.fts_entities as any[]) {
        await db.run(
          'INSERT INTO fts_entities (entity_id, name, description, tags) VALUES (?, ?, ?, ?)',
          [row.entity_id, row.name, row.description, row.tags],
        );
      }
    } catch {
      if (snapshot.fts_entities.length > 0) throw new Error('FTS index unavailable during reversible merge restore');
    }

    let needsLocalVector = false;
    try {
      const manifest = await db.getEmbeddingIndexManifest('vec_entities');
      await db.run('DELETE FROM vec_entities WHERE entity_id = ?', [audit.alias_id]);
      needsLocalVector = !!manifest && snapshot.vec_entities.length === 0;
      for (const row of snapshot.vec_entities) {
        const vector = Buffer.from(row.embedding_base64, 'base64');
        if (manifest && vector.length !== manifest.dimension * Float32Array.BYTES_PER_ELEMENT) {
          // The merge may predate a 384 -> 1024 upgrade. Preserve the audit
          // snapshot, but never insert its bytes into the new index.
          needsLocalVector = true;
          continue;
        }
        await db.run(
          'INSERT INTO vec_entities (entity_id, embedding) VALUES (?, ?)',
          [row.entity_id, vector],
        );
      }
    } catch {
      if (snapshot.vec_entities.length > 0) throw new Error('Vector index unavailable during reversible merge restore');
    }

    // Restore metadata and update timestamp byte-for-byte from before merge.
    await db.run(
      'UPDATE entities SET metadata = ?, updated_at = ? WHERE id = ?',
      [snapshot.alias_entity.metadata, snapshot.alias_entity.updated_at, audit.alias_id]
    );
    await db.run(
      'UPDATE entities SET metadata = ?, updated_at = ? WHERE id = ?',
      [snapshot.canonical_entity.metadata, snapshot.canonical_entity.updated_at, audit.canonical_id]
    );

    if (needsLocalVector) await db.refreshRevertedAlias(audit.alias_id);

    // Transactional consistency scan: every journaled endpoint must match the
    // exact pre-merge row before the lifecycle is marked reverted.
    for (const journal of snapshot.relationships) {
      const restored = await db.get<any>('SELECT source_id, target_id FROM relationships WHERE id = ?', [journal.row.id]);
      if (!restored || restored.source_id !== journal.original_source_id || restored.target_id !== journal.original_target_id) {
        throw new Error(`Relationship restore consistency failure: ${String(journal.row.id)}`);
      }
    }
    for (const journal of snapshot.assertions) {
      const restored = await db.get<any>('SELECT subject_id, object_id FROM assertions WHERE id = ?', [journal.row.id]);
      if (!restored || restored.subject_id !== journal.original_subject_id || (restored.object_id ?? null) !== journal.original_object_id) {
        throw new Error(`Assertion restore consistency failure: ${String(journal.row.id)}`);
      }
    }

    // Restore candidate to pending. confirmed_at and reverted_at together
    // record the full lifecycle: confirmed_at set + reverted_at set means
    // "this was confirmed and later reverted".
    await db.run(
      "UPDATE entity_merge_candidates SET status = 'pending', reviewed_at = NULL, confirmed_at = NULL, reverted_at = ? WHERE id = ? AND status = 'confirmed'",
      [now, mergeId]
    );

    // Mark audit as reverted.
    await db.run(
      "UPDATE entity_merge_audit SET reverted_at = ? WHERE id = ?",
      [now, auditId]
    );
  });
}
