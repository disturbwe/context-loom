import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ArchivedObservation,
  BlockMeta,
  CacheEvent,
  CacheSummary,
  FoldedBlock,
  LedgerEntry,
  LedgerKind,
  LedgerStatus,
  LoomEvent,
  LoomEventKind,
  LoomObservabilitySummary,
  SearchHit,
  SessionRecord,
  TurnMetric,
} from './types.js';
import { renderFoldedMessagesReadable } from './folder.js';

interface SqliteStatement {
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase;

let cachedNodeSqlite: { DatabaseSync: DatabaseSyncCtor } | null | undefined;

async function loadNodeSqlite(): Promise<{ DatabaseSync: DatabaseSyncCtor } | null> {
  if (cachedNodeSqlite !== undefined) return cachedNodeSqlite;
  try {
    // Dynamic specifier avoids static bundler issues while using Node 22.5+ built-in sqlite
    const modName = 'node:sqlite';
    const mod = (await import(modName)) as { DatabaseSync?: DatabaseSyncCtor };
    cachedNodeSqlite = mod.DatabaseSync ? { DatabaseSync: mod.DatabaseSync } : null;
  } catch {
    cachedNodeSqlite = null;
  }
  return cachedNodeSqlite;
}

export interface ObservationMeta {
  obsId: string;
  sessionId: string;
  msgSeq: number;
  toolName: string;
  callId: string;
  summaryLine: string;
  originalTokens: number;
  stubTokens: number;
  blobPath?: string;
  stubText?: string;
  createdAt: number;
}

export interface CacheHistoryRow {
  sessionId: string;
  model?: string;
  createdAt: number;
  inputTokens: number;
  cachedTokens: number;
  missReason: CacheEvent['missReason'];
}

export interface LoomStore {
  readonly backend: 'sqlite' | 'memory';
  readonly dataDir: string;
  runInTransaction<T>(fn: () => T): T;
  ensureSession(sessionId: string, meta?: { agent?: string; model?: string; workspace?: string }): void;
  getLatestSessionId(): string | undefined;
  getLastRequest(sessionId: string): { model?: string; createdAt: number } | undefined;
  listCacheHistory(sinceMs: number): CacheHistoryRow[];
  saveObservation(obs: ArchivedObservation): void;
  getObservation(sessionId: string, obsId: string): ArchivedObservation | undefined;
  listObservations(sessionId: string): ArchivedObservation[];
  listObservationMetas(sessionId: string): ObservationMeta[];
  saveBlock(block: FoldedBlock): void;
  getBlock(sessionId: string, blockId: string): FoldedBlock | undefined;
  listBlocks(sessionId: string, options?: { includeInactive?: boolean; metadataOnly?: boolean }): FoldedBlock[];
  deactivateBlocks(sessionId: string): number;
  deactivateBlocksByIds(sessionId: string, blockIds: readonly string[]): number;
  deleteBlock(sessionId: string, blockId: string): boolean;
  upsertLedger(entry: LedgerEntry): void;
  listLedger(sessionId: string, filter?: { status?: LedgerStatus; kind?: LedgerKind }): LedgerEntry[];
  recordCacheEvent(ev: CacheEvent): void;
  getCacheSummary(sessionId: string): CacheSummary;
  listCacheEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): CacheEvent[];
  recordLoomEvent(ev: LoomEvent): void;
  listLoomEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): LoomEvent[];
  getObservabilitySummary(options?: { sessionId?: string; sinceMs?: number }): LoomObservabilitySummary;
  recordTurnMetric(metric: TurnMetric): void;
  listTurnMetrics(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): TurnMetric[];
  listSessions(): SessionRecord[];
  listAllObservationMetas(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): ObservationMeta[];
  listAllBlocksMeta(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): BlockMeta[];
  search(sessionId: string, query: string, limit?: number): SearchHit[];
  writeBlob(content: string | Buffer, ext: string): string;
  readBlob(blobPath: string): Buffer | undefined;
  close(): void;
}

export function resolveDefaultDataDir(): string {
  return process.env.CONTEXT_LOOM_DIR || path.join(os.homedir(), '.context-loom');
}

export async function createLoomStore(dataDir?: string): Promise<LoomStore> {
  const dir = dataDir || resolveDefaultDataDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });

  const sqlite = await loadNodeSqlite();
  if (sqlite) {
    return new SqliteLoomStore(dir, sqlite.DatabaseSync, false);
  }
  return new MemoryLoomStore(dir);
}

/**
 * Open an existing SQLite LoomStore in strict read-only mode (no mkdir, no WAL pragma, no schema migrations).
 * Returns null if the database file does not exist or node:sqlite is unavailable.
 */
export async function openReadOnlyLoomStore(dataDir?: string): Promise<LoomStore | null> {
  const dir = dataDir || resolveDefaultDataDir();
  const dbPath = path.join(dir, 'loom.sqlite');
  if (!fs.existsSync(dbPath)) {
    return null;
  }
  const sqlite = await loadNodeSqlite();
  if (!sqlite) {
    return null;
  }
  return new SqliteLoomStore(dir, sqlite.DatabaseSync, true);
}

/**
 * Synchronous factory for contexts where node:sqlite is already known to be available or in-memory is desired.
 */
export function createMemoryStore(dataDir?: string): LoomStore {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'context-loom-'));
  fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
  return new MemoryLoomStore(dir);
}

class SqliteLoomStore implements LoomStore {
  readonly backend = 'sqlite' as const;
  readonly dataDir: string;
  private db: SqliteDatabase;
  private ftsAvailable = true;
  private txDepth = 0;
  private savepointSeq = 0;
  private readonly readOnly: boolean;
  private readonly existingTables = new Set<string>();
  private metadata?: {
    sessionId: string;
    version: number;
    blocks?: FoldedBlock[];
    observations?: ObservationMeta[];
  };

  // Even a projection can traverse SQLite overflow pages for columns after a large payload.
  // Keep just the last session. Other connections bump data_version, local writes invalidate
  // the affected list directly. Never cache a snapshot that could be rolled back.
  private sessionMetadata(sessionId: string) {
    if (this.txDepth) return undefined;
    const version = Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
    if (this.metadata?.sessionId !== sessionId || this.metadata.version !== version) {
      this.metadata = { sessionId, version };
    }
    return this.metadata;
  }

  constructor(dataDir: string, DatabaseSyncCtorImpl: DatabaseSyncCtor, readOnly = false) {
    this.dataDir = dataDir;
    this.readOnly = readOnly;
    const dbPath = path.join(dataDir, 'loom.sqlite');
    this.db = readOnly
      ? new DatabaseSyncCtorImpl(dbPath, { readOnly: true })
      : new DatabaseSyncCtorImpl(dbPath);
    if (readOnly) {
      this.refreshExistingTables();
      this.ftsAvailable = this.existingTables.has('archive_fts');
    } else {
      this.initSchema();
      this.refreshExistingTables();
    }
  }

  private refreshExistingTables(): void {
    this.existingTables.clear();
    try {
      const rows = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all();
      for (const r of rows) {
        if (r.name) this.existingTables.add(String(r.name));
      }
    } catch {
      // ignore
    }
  }

  private hasTable(name: string): boolean {
    if (!this.readOnly) return true;
    return this.existingTables.has(name);
  }

  private getTableColumns(name: string): Set<string> {
    if (!this.hasTable(name)) return new Set();
    try {
      const cols = this.db.prepare(`PRAGMA table_info(${name})`).all();
      return new Set(cols.map((c) => String(c.name)));
    } catch {
      return new Set();
    }
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT,
        model TEXT,
        workspace TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS observations (
        obs_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        msg_seq INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        call_id TEXT NOT NULL,
        summary_line TEXT NOT NULL,
        content_text TEXT NOT NULL,
        original_tokens INTEGER NOT NULL,
        stub_tokens INTEGER NOT NULL,
        blob_path TEXT,
        stub_text TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, obs_id)
      );
      CREATE INDEX IF NOT EXISTS idx_obs_session_seq ON observations(session_id, msg_seq);

      CREATE TABLE IF NOT EXISTS blocks (
        block_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        start_seq INTEGER NOT NULL,
        end_seq INTEGER NOT NULL,
        topic TEXT NOT NULL,
        summary_markdown TEXT NOT NULL,
        original_messages_json TEXT NOT NULL,
        original_tokens INTEGER NOT NULL,
        summary_tokens INTEGER NOT NULL,
        spill_file_path TEXT,
        tier INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        span_hash TEXT,
        PRIMARY KEY (session_id, block_id)
      );
      CREATE INDEX IF NOT EXISTS idx_blocks_session_range ON blocks(session_id, start_seq, end_seq);

      CREATE TABLE IF NOT EXISTS ledger (
        item_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL,
        source_ref TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_session_status ON ledger(session_id, status);

      CREATE TABLE IF NOT EXISTS cache_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        request_seq INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        prefix_hash TEXT NOT NULL,
        miss_reason TEXT NOT NULL,
        repay_tokens INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cache_time ON cache_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_cache_session ON cache_events(session_id, id);

      CREATE TABLE IF NOT EXISTS loom_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        tokens_before INTEGER NOT NULL DEFAULT 0,
        tokens_saved INTEGER NOT NULL DEFAULT 0,
        items_affected INTEGER NOT NULL DEFAULT 0,
        detail TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_loom_events_session ON loom_events(session_id, id);
      CREATE INDEX IF NOT EXISTS idx_loom_events_kind_time ON loom_events(kind, created_at);

      CREATE TABLE IF NOT EXISTS turn_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        request_seq INTEGER NOT NULL,
        agent TEXT,
        model TEXT,
        original_tokens INTEGER NOT NULL DEFAULT 0,
        materialized_tokens INTEGER NOT NULL DEFAULT 0,
        calibrated_tokens INTEGER NOT NULL DEFAULT 0,
        saved_tokens INTEGER NOT NULL DEFAULT 0,
        compressible_tokens INTEGER NOT NULL DEFAULT 0,
        watermark_ratio REAL NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        prefix_hash TEXT NOT NULL,
        prefix_mutated INTEGER NOT NULL DEFAULT 0,
        mutation_reason TEXT,
        repay_tokens INTEGER NOT NULL DEFAULT 0,
        materialize_ms REAL NOT NULL DEFAULT 0,
        synthesized_tool_results INTEGER NOT NULL DEFAULT 0,
        dropped_orphan_tool_results INTEGER NOT NULL DEFAULT 0,
        retry_count INTEGER NOT NULL DEFAULT 0,
        host_summary_count INTEGER NOT NULL DEFAULT 0,
        redundant_reread_count INTEGER NOT NULL DEFAULT 0,
        context_window_tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_turn_metrics_session ON turn_metrics(session_id, id);
      CREATE INDEX IF NOT EXISTS idx_turn_metrics_time ON turn_metrics(created_at);
      CREATE INDEX IF NOT EXISTS idx_turn_metrics_request ON turn_metrics(session_id, created_at, request_seq);
      CREATE INDEX IF NOT EXISTS idx_turn_metrics_model ON turn_metrics(model, created_at);
    `);
    try {
      const tmCols = this.db.prepare(`PRAGMA table_info(turn_metrics)`).all();
      const tmNames = new Set(tmCols.map((c) => String(c.name)));
      if (!tmNames.has('context_window_tokens')) {
        this.db.exec(`ALTER TABLE turn_metrics ADD COLUMN context_window_tokens INTEGER NOT NULL DEFAULT 0`);
      }
    } catch {
      // ignore if table inspection unsupported
    }

    // Idempotent migration for existing databases created before `stub_text` existed on `observations`
    try {
      const obsCols = this.db.prepare(`PRAGMA table_info(observations)`).all();
      const obsColNames = new Set(obsCols.map((c) => String(c.name)));
      if (!obsColNames.has('stub_text')) {
        this.db.exec(`ALTER TABLE observations ADD COLUMN stub_text TEXT`);
      }
    } catch {
      // ignore if table inspection unsupported
    }

    // Idempotent migrations for existing databases created before `active` / `span_hash` columns existed
    const blockCols = this.db.prepare(`PRAGMA table_info(blocks)`).all();
    const blockColNames = new Set(blockCols.map((c) => String(c.name)));
    if (!blockColNames.has('active')) {
      this.db.exec(`ALTER TABLE blocks ADD COLUMN active INTEGER NOT NULL DEFAULT 1`);
    }
    if (!blockColNames.has('span_hash')) {
      this.db.exec(`ALTER TABLE blocks ADD COLUMN span_hash TEXT`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_blocks_session_active ON blocks(session_id, active, start_seq)`,
    );

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
          session_id UNINDEXED,
          ref_id UNINDEXED,
          ref_type UNINDEXED,
          title,
          body
        );
      `);
    } catch {
      this.ftsAvailable = false;
    }
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec('BEGIN IMMEDIATE');
      this.txDepth = 1;
      try {
        const res = fn();
        this.db.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore if transaction already rolled back
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const sp = `loom_sp_${++this.savepointSeq}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const res = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return res;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore rollback cleanup failure
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  ensureSession(sessionId: string, meta?: { agent?: string; model?: string; workspace?: string }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, agent, model, workspace, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           agent = COALESCE(excluded.agent, sessions.agent),
           model = COALESCE(excluded.model, sessions.model),
           workspace = COALESCE(excluded.workspace, sessions.workspace),
           updated_at = excluded.updated_at`,
      )
      .run(sessionId, meta?.agent ?? null, meta?.model ?? null, meta?.workspace ?? null, now, now);
  }

  private upsertFts(sessionId: string, refId: string, refType: string, title: string, body: string, replace = true): void {
    if (!this.ftsAvailable) return;
    try {
      // FTS5 has no index on these metadata columns. New archives have nothing to delete.
      if (replace) {
        this.db.prepare(`DELETE FROM archive_fts WHERE session_id = ? AND ref_id = ? AND ref_type = ?`)
          .run(sessionId, refId, refType);
      }
      this.db
        .prepare(`INSERT INTO archive_fts (session_id, ref_id, ref_type, title, body) VALUES (?, ?, ?, ?, ?)`)
        .run(sessionId, refId, refType, title, body.slice(0, 500_000));
    } catch {
      // Non-fatal: fallback LIKE search still works
    }
  }

  getLastRequest(sessionId: string) {
    const row = this.db.prepare(`SELECT created_at, model FROM turn_metrics WHERE session_id = ? ORDER BY id DESC LIMIT 1`).get(sessionId);
    return row ? { createdAt: Number(row.created_at), model: row.model ? String(row.model) : undefined } : undefined;
  }

  listCacheHistory(sinceMs: number): CacheHistoryRow[] {
    return this.db.prepare(`
      SELECT c.session_id, c.created_at, c.input_tokens, c.cached_tokens, c.miss_reason, t.model
      FROM cache_events c LEFT JOIN turn_metrics t
        ON t.session_id=c.session_id AND t.created_at=c.created_at AND t.request_seq=c.request_seq
      WHERE c.created_at >= ? ORDER BY c.created_at, c.id
    `).all(sinceMs).map(r => ({
      sessionId: String(r.session_id), model: r.model ? String(r.model) : undefined,
      createdAt: Number(r.created_at), inputTokens: Number(r.input_tokens), cachedTokens: Number(r.cached_tokens),
      missReason: r.miss_reason as CacheEvent['missReason'],
    }));
  }

  getLatestSessionId(): string | undefined {
    const row = this.db
      .prepare(`SELECT session_id FROM sessions ORDER BY updated_at DESC LIMIT 1`)
      .get();
    return row?.session_id ? String(row.session_id) : undefined;
  }

  saveObservation(obs: ArchivedObservation): void {
    if (this.metadata?.sessionId === obs.sessionId) this.metadata.observations = undefined;
    this.ensureSession(obs.sessionId);
    const existing = this.db.prepare('SELECT 1 FROM observations WHERE session_id = ? AND obs_id = ?')
      .get(obs.sessionId, obs.obsId);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO observations
         (obs_id, session_id, msg_seq, tool_name, call_id, summary_line, content_text, original_tokens, stub_tokens, blob_path, stub_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        obs.obsId,
        obs.sessionId,
        obs.msgSeq,
        obs.toolName,
        obs.callId,
        obs.summaryLine,
        obs.contentText,
        obs.originalTokens,
        obs.stubTokens,
        obs.blobPath ?? null,
        obs.stubText ?? null,
        obs.createdAt,
      );
    this.upsertFts(obs.sessionId, obs.obsId, 'observation', `${obs.toolName} ${obs.summaryLine}`, obs.contentText, Boolean(existing));
  }

  getObservation(sessionId: string, obsId: string): ArchivedObservation | undefined {
    const row = this.db
      .prepare(`SELECT * FROM observations WHERE session_id = ? AND obs_id = ?`)
      .get(sessionId, obsId);
    if (!row) return undefined;
    return mapObservationRow(row);
  }

  listObservations(sessionId: string): ArchivedObservation[] {
    const rows = this.db
      .prepare(`SELECT * FROM observations WHERE session_id = ? ORDER BY msg_seq ASC`)
      .all(sessionId);
    return rows.map(mapObservationRow);
  }

  listObservationMetas(sessionId: string): ObservationMeta[] {
    const cache = this.sessionMetadata(sessionId);
    if (cache?.observations) return cache.observations.map(obs => ({ ...obs }));
    const obsCols = this.getTableColumns('observations');
    const stubSelect = obsCols.has('stub_text') ? 'stub_text' : 'NULL AS stub_text';
    const rows = this.db
      .prepare(
        `SELECT obs_id, session_id, msg_seq, tool_name, call_id, summary_line, original_tokens, stub_tokens, blob_path, ${stubSelect}, created_at
         FROM observations WHERE session_id = ? ORDER BY msg_seq ASC`,
      )
      .all(sessionId);
    const observations = rows.map((r) => ({
      obsId: String(r.obs_id),
      sessionId: String(r.session_id),
      msgSeq: Number(r.msg_seq),
      toolName: String(r.tool_name),
      callId: String(r.call_id),
      summaryLine: String(r.summary_line),
      originalTokens: Number(r.original_tokens),
      stubTokens: Number(r.stub_tokens),
      blobPath: r.blob_path ? String(r.blob_path) : undefined,
      stubText: r.stub_text ? String(r.stub_text) : undefined,
      createdAt: Number(r.created_at),
    }));
    if (cache) cache.observations = observations.map(obs => ({ ...obs }));
    return observations;
  }

  saveBlock(block: FoldedBlock): void {
    if (this.metadata?.sessionId === block.sessionId) this.metadata.blocks = undefined;
    this.ensureSession(block.sessionId);
    const activeInt = block.active === false ? 0 : 1;
    this.db
      .prepare(
        `INSERT INTO blocks
         (block_id, session_id, start_seq, end_seq, topic, summary_markdown, original_messages_json, original_tokens, summary_tokens, spill_file_path, tier, created_at, active, span_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        block.blockId,
        block.sessionId,
        block.startSeq,
        block.endSeq,
        block.topic,
        block.summaryMarkdown,
        block.originalMessagesJson,
        block.originalTokens,
        block.summaryTokens,
        block.spillFilePath ?? null,
        block.tier,
        block.createdAt,
        activeInt,
        block.spanHash ?? null,
      );
    const readableOriginals = renderFoldedMessagesReadable(block.originalMessagesJson);
    this.upsertFts(
      block.sessionId,
      block.blockId,
      'block',
      block.topic,
      `${block.summaryMarkdown}\n${readableOriginals}`,
      false,
    );
  }

  getBlock(sessionId: string, blockId: string): FoldedBlock | undefined {
    const row = this.db
      .prepare(`SELECT * FROM blocks WHERE session_id = ? AND block_id = ?`)
      .get(sessionId, blockId);
    if (!row) return undefined;
    return mapBlockRow(row);
  }

  listBlocks(sessionId: string, options?: { includeInactive?: boolean; metadataOnly?: boolean }): FoldedBlock[] {
    const cache = options?.metadataOnly && !options.includeInactive ? this.sessionMetadata(sessionId) : undefined;
    if (cache?.blocks) return cache.blocks.map(block => ({ ...block }));
    // SHA-256 already covers the complete span (including message count). Only legacy rows need the payload.
    const columns = options?.metadataOnly
      ? `block_id, session_id, start_seq, end_seq, topic, summary_markdown, original_tokens, summary_tokens,
         spill_file_path, tier, created_at, active, span_hash,
         CASE WHEN NOT coalesce(length(span_hash), 0) THEN original_messages_json END AS original_messages_json`
      : '*';
    const sql = options?.includeInactive
      ? `SELECT ${columns} FROM blocks WHERE session_id = ? ORDER BY start_seq ASC`
      : `SELECT ${columns} FROM blocks WHERE session_id = ? AND active = 1 ORDER BY start_seq ASC`;
    const rows = this.db.prepare(sql).all(sessionId);
    const blocks = rows.map(mapBlockRow);
    if (cache && blocks.every(block => block.spanHash)) cache.blocks = blocks.map(block => ({ ...block }));
    return blocks;
  }

  deactivateBlocks(sessionId: string): number {
    if (this.metadata?.sessionId === sessionId) this.metadata.blocks = undefined;
    const res = this.db
      .prepare(`UPDATE blocks SET active = 0 WHERE session_id = ? AND active = 1`)
      .run(sessionId);
    return Number(res.changes ?? 0);
  }

  deactivateBlocksByIds(sessionId: string, blockIds: readonly string[]): number {
    if (!blockIds.length) return 0;
    if (this.metadata?.sessionId === sessionId) this.metadata.blocks = undefined;
    const res = this.db.prepare(
      `UPDATE blocks SET active = 0 WHERE session_id = ? AND active = 1
       AND block_id IN (SELECT value FROM json_each(?))`,
    ).run(sessionId, JSON.stringify(blockIds));
    return Number(res.changes);
  }

  deleteBlock(sessionId: string, blockId: string): boolean {
    if (this.metadata?.sessionId === sessionId) this.metadata.blocks = undefined;
    const res = this.db
      .prepare(`DELETE FROM blocks WHERE session_id = ? AND block_id = ?`)
      .run(sessionId, blockId);
    if (this.ftsAvailable) {
      try {
        this.db
          .prepare(`DELETE FROM archive_fts WHERE session_id = ? AND ref_id = ? AND ref_type = 'block'`)
          .run(sessionId, blockId);
      } catch {
        // ignore
      }
    }
    return res.changes > 0;
  }

  upsertLedger(entry: LedgerEntry): void {
    this.ensureSession(entry.sessionId);
    this.db
      .prepare(
        `INSERT OR REPLACE INTO ledger (item_id, session_id, kind, status, text, source_ref, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.sessionId,
        entry.kind,
        entry.status,
        entry.text,
        entry.sourceRef ?? null,
        entry.updatedAt,
      );
    this.upsertFts(entry.sessionId, entry.id, 'ledger', `${entry.kind}:${entry.status}`, entry.text);
  }

  listLedger(sessionId: string, filter?: { status?: LedgerStatus; kind?: LedgerKind }): LedgerEntry[] {
    const clauses = ['session_id = ?'];
    const params: unknown[] = [sessionId];
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.kind) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM ledger WHERE ${clauses.join(' AND ')} ORDER BY updated_at ASC`)
      .all(...params);
    return rows.map((r) => ({
      id: String(r.item_id),
      sessionId: String(r.session_id),
      kind: r.kind as LedgerKind,
      status: r.status as LedgerStatus,
      text: String(r.text),
      sourceRef: r.source_ref ? String(r.source_ref) : undefined,
      updatedAt: Number(r.updated_at),
    }));
  }

  recordCacheEvent(ev: CacheEvent): void {
    this.ensureSession(ev.sessionId);
    this.db
      .prepare(
        `INSERT INTO cache_events (session_id, request_seq, input_tokens, cached_tokens, output_tokens, prefix_hash, miss_reason, repay_tokens, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ev.sessionId,
        ev.requestSeq,
        ev.inputTokens,
        ev.cachedTokens,
        ev.outputTokens,
        ev.prefixHash,
        ev.missReason,
        ev.repayTokens,
        ev.createdAt,
      );
  }

  getCacheSummary(sessionId: string): CacheSummary {
    if (!this.hasTable('cache_events')) {
      return summarizeCacheRows([]);
    }
    const rows = this.db
      .prepare(`SELECT * FROM cache_events WHERE session_id = ?`)
      .all(sessionId);
    return summarizeCacheRows(rows);
  }

  listCacheEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): CacheEvent[] {
    if (!this.hasTable('cache_events')) return [];
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(
        `SELECT session_id, request_seq, input_tokens, cached_tokens, output_tokens, prefix_hash, miss_reason, repay_tokens, created_at
         FROM cache_events ${where} ORDER BY id ASC`,
      )
      .all(...params);
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      requestSeq: Number(r.request_seq ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      cachedTokens: Number(r.cached_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      prefixHash: String(r.prefix_hash ?? ''),
      missReason: String(r.miss_reason ?? 'new_tail_only') as CacheEvent['missReason'],
      repayTokens: Number(r.repay_tokens ?? 0),
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  recordLoomEvent(ev: LoomEvent): void {
    this.ensureSession(ev.sessionId);
    this.db
      .prepare(
        `INSERT INTO loom_events (session_id, kind, tokens_before, tokens_saved, items_affected, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ev.sessionId,
        ev.kind,
        Math.max(0, Math.round(ev.tokensBefore ?? 0)),
        Math.max(0, Math.round(ev.tokensSaved ?? 0)),
        Math.max(0, Math.round(ev.itemsAffected ?? 0)),
        ev.detail ? ev.detail.slice(0, 500) : null,
        ev.createdAt,
      );
  }

  listLoomEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): LoomEvent[] {
    if (!this.hasTable('loom_events')) return [];
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(
        `SELECT id, session_id, kind, tokens_before, tokens_saved, items_affected, detail, created_at
         FROM loom_events ${where} ORDER BY id ASC`,
      )
      .all(...params);
    return rows.map((r) => ({
      id: r.id !== undefined ? Number(r.id) : undefined,
      sessionId: String(r.session_id),
      kind: String(r.kind) as LoomEventKind,
      tokensBefore: Number(r.tokens_before ?? 0),
      tokensSaved: Number(r.tokens_saved ?? 0),
      itemsAffected: Number(r.items_affected ?? 0),
      detail: r.detail ? String(r.detail) : undefined,
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  getObservabilitySummary(options?: { sessionId?: string; sinceMs?: number }): LoomObservabilitySummary {
    if (!this.hasTable('loom_events')) {
      return summarizeLoomEventRows([], options?.sessionId);
    }
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(
        `SELECT session_id, kind, tokens_before, tokens_saved, items_affected, created_at
         FROM loom_events ${where} ORDER BY id ASC`,
      )
      .all(...params);
    return summarizeLoomEventRows(rows, options?.sessionId);
  }

  recordTurnMetric(metric: TurnMetric): void {
    this.ensureSession(metric.sessionId, { agent: metric.agent, model: metric.model });
    this.db
      .prepare(
        `INSERT INTO turn_metrics (
           session_id, request_seq, agent, model,
           original_tokens, materialized_tokens, calibrated_tokens, saved_tokens, compressible_tokens, watermark_ratio,
           input_tokens, cached_tokens, output_tokens,
           prefix_hash, prefix_mutated, mutation_reason, repay_tokens,
           materialize_ms, synthesized_tool_results, dropped_orphan_tool_results,
           retry_count, host_summary_count, redundant_reread_count, context_window_tokens, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        metric.sessionId,
        Math.max(1, Math.round(metric.requestSeq)),
        metric.agent ?? null,
        metric.model ?? null,
        Math.max(0, Math.round(metric.originalTokens)),
        Math.max(0, Math.round(metric.materializedTokens)),
        Math.max(0, Math.round(metric.calibratedTokens)),
        Math.max(0, Math.round(metric.savedTokens)),
        Math.max(0, Math.round(metric.compressibleTokens)),
        Number.isFinite(metric.watermarkRatio) ? metric.watermarkRatio : 0,
        Math.max(0, Math.round(metric.inputTokens)),
        Math.max(0, Math.round(metric.cachedTokens)),
        Math.max(0, Math.round(metric.outputTokens)),
        metric.prefixHash || 'init',
        metric.prefixMutated ? 1 : 0,
        metric.mutationReason ?? null,
        Math.max(0, Math.round(metric.repayTokens)),
        Number.isFinite(metric.materializeMs) ? Math.max(0, metric.materializeMs) : 0,
        Math.max(0, Math.round(metric.synthesizedToolResults)),
        Math.max(0, Math.round(metric.droppedOrphanToolResults)),
        Math.max(0, Math.round(metric.retryCount)),
        Math.max(0, Math.round(metric.hostSummaryCount)),
        Math.max(0, Math.round(metric.redundantRereadCount)),
        Math.max(0, Math.round(metric.contextWindowTokens ?? 0)),
        metric.createdAt,
      );
  }

  listTurnMetrics(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): TurnMetric[] {
    if (!this.hasTable('turn_metrics')) return [];
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(`SELECT * FROM turn_metrics ${where} ORDER BY id ASC`)
      .all(...params);
    return rows.map((r) => ({
      id: r.id !== undefined ? Number(r.id) : undefined,
      sessionId: String(r.session_id),
      requestSeq: Number(r.request_seq ?? 0),
      agent: r.agent ? String(r.agent) : undefined,
      model: r.model ? String(r.model) : undefined,
      originalTokens: Number(r.original_tokens ?? 0),
      materializedTokens: Number(r.materialized_tokens ?? 0),
      calibratedTokens: Number(r.calibrated_tokens ?? 0),
      savedTokens: Number(r.saved_tokens ?? 0),
      compressibleTokens: Number(r.compressible_tokens ?? 0),
      watermarkRatio: Number(r.watermark_ratio ?? 0),
      inputTokens: Number(r.input_tokens ?? 0),
      cachedTokens: Number(r.cached_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      prefixHash: String(r.prefix_hash ?? ''),
      prefixMutated: Number(r.prefix_mutated ?? 0) !== 0,
      mutationReason: r.mutation_reason ? String(r.mutation_reason) : undefined,
      repayTokens: Number(r.repay_tokens ?? 0),
      materializeMs: Number(r.materialize_ms ?? 0),
      synthesizedToolResults: Number(r.synthesized_tool_results ?? 0),
      droppedOrphanToolResults: Number(r.dropped_orphan_tool_results ?? 0),
      retryCount: Number(r.retry_count ?? 0),
      hostSummaryCount: Number(r.host_summary_count ?? 0),
      redundantRereadCount: Number(r.redundant_reread_count ?? 0),
      contextWindowTokens: Number(r.context_window_tokens ?? 0),
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  listSessions(): SessionRecord[] {
    if (!this.hasTable('sessions')) return [];
    const rows = this.db
      .prepare(`SELECT session_id, agent, model, workspace, created_at, updated_at FROM sessions ORDER BY updated_at DESC`)
      .all();
    return rows.map((r) => ({
      sessionId: String(r.session_id),
      agent: r.agent ? String(r.agent) : undefined,
      model: r.model ? String(r.model) : undefined,
      workspace: r.workspace ? String(r.workspace) : undefined,
      createdAt: Number(r.created_at ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    }));
  }

  listAllObservationMetas(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): ObservationMeta[] {
    if (!this.hasTable('observations')) return [];
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(
        `SELECT obs_id, session_id, msg_seq, tool_name, call_id, summary_line, original_tokens, stub_tokens, blob_path, created_at
         FROM observations ${where} ORDER BY created_at ASC, msg_seq ASC`,
      )
      .all(...params);
    return rows.map((r) => ({
      obsId: String(r.obs_id),
      sessionId: String(r.session_id),
      msgSeq: Number(r.msg_seq),
      toolName: String(r.tool_name),
      callId: String(r.call_id),
      summaryLine: String(r.summary_line),
      originalTokens: Number(r.original_tokens),
      stubTokens: Number(r.stub_tokens),
      blobPath: r.blob_path ? String(r.blob_path) : undefined,
      createdAt: Number(r.created_at),
    }));
  }

  listAllBlocksMeta(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): BlockMeta[] {
    if (!this.hasTable('blocks')) return [];
    const cols = this.getTableColumns('blocks');
    const activeExpr = cols.has('active') ? 'active' : '1 AS active';
    const { where, params } = buildFilterWhere(options);
    const rows = this.db
      .prepare(
        `SELECT block_id, session_id, start_seq, end_seq, topic, original_tokens, summary_tokens, tier, created_at, ${activeExpr}
         FROM blocks ${where} ORDER BY created_at ASC, start_seq ASC`,
      )
      .all(...params);
    return rows.map((r) => ({
      blockId: String(r.block_id),
      sessionId: String(r.session_id),
      startSeq: Number(r.start_seq),
      endSeq: Number(r.end_seq),
      topic: String(r.topic),
      originalTokens: Number(r.original_tokens),
      summaryTokens: Number(r.summary_tokens),
      tier: Number(r.tier ?? 1),
      createdAt: Number(r.created_at),
      active: r.active === undefined || r.active === null ? true : Number(r.active) !== 0,
    }));
  }

  search(sessionId: string, query: string, limit = 8): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    const hits: SearchHit[] = [];

    if (this.ftsAvailable) {
      try {
        // Quote each token so special punctuation (/, :, -) never causes FTS5 syntax errors
        const safeQuery = q
          .split(/\s+/)
          .filter(Boolean)
          .map((tok) => `"${tok.replace(/"/g, '""')}"`)
          .join(' OR ');
        const rows = this.db
          .prepare(
            `SELECT ref_id, ref_type, title, snippet(archive_fts, 4, '[', ']', '…', 20) AS snip
             FROM archive_fts
             WHERE session_id = ? AND archive_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(sessionId, safeQuery, limit);
        for (const r of rows) {
          hits.push({
            refId: String(r.ref_id),
            refType: r.ref_type as SearchHit['refType'],
            title: String(r.title),
            snippet: String(r.snip ?? ''),
          });
        }
        if (hits.length > 0) return hits;
      } catch {
        // Fall through to substring search
      }
    }

    // Reliable substring fallback (especially helpful for CJK phrases without spaces)
    const pattern = `%${q}%`;
    const blockRows = this.db
      .prepare(
        `SELECT block_id, topic, summary_markdown, original_tokens FROM blocks
         WHERE session_id = ? AND (topic LIKE ? OR summary_markdown LIKE ? OR original_messages_json LIKE ?)
         LIMIT ?`,
      )
      .all(sessionId, pattern, pattern, pattern, limit);
    for (const r of blockRows) {
      hits.push({
        refId: String(r.block_id),
        refType: 'block',
        title: String(r.topic),
        snippet: extractSnippet(String(r.summary_markdown), q),
        tokens: Number(r.original_tokens),
      });
    }

    const obsRows = this.db
      .prepare(
        `SELECT obs_id, tool_name, summary_line, content_text, original_tokens FROM observations
         WHERE session_id = ? AND (summary_line LIKE ? OR content_text LIKE ?)
         LIMIT ?`,
      )
      .all(sessionId, pattern, pattern, Math.max(1, limit - hits.length));
    for (const r of obsRows) {
      hits.push({
        refId: String(r.obs_id),
        refType: 'observation',
        title: `${r.tool_name}: ${r.summary_line}`,
        snippet: extractSnippet(String(r.content_text), q),
        tokens: Number(r.original_tokens),
      });
    }

    return hits.slice(0, limit);
  }

  writeBlob(content: string | Buffer, ext: string): string {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 20);
    const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '') || 'txt';
    const filePath = path.join(this.dataDir, 'blobs', `${hash}.${safeExt}`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buf);
    }
    return filePath;
  }

  readBlob(blobPath: string): Buffer | undefined {
    try {
      return fs.readFileSync(blobPath);
    } catch {
      return undefined;
    }
  }

  close(): void {
    this.db.close();
  }
}

class MemoryLoomStore implements LoomStore {
  readonly backend = 'memory' as const;
  readonly dataDir: string;
  private sessions = new Map<string, SessionRecord>();
  private observations = new Map<string, Map<string, ArchivedObservation>>();
  private blocks = new Map<string, Map<string, FoldedBlock>>();
  private blockUndo?: Array<() => void>;
  private ledger = new Map<string, Map<string, LedgerEntry>>();
  private cacheEvents = new Map<string, CacheEvent[]>();
  private loomEvents: LoomEvent[] = [];
  private turnMetrics: TurnMetric[] = [];

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  runInTransaction<T>(fn: () => T): T {
    // Retain only changed entries, including nested folds until the outer transaction commits.
    const outer = this.blockUndo;
    const undo = this.blockUndo ??= [];
    const start = undo.length;
    try {
      return fn();
    } catch (error) {
      while (undo.length > start) undo.pop()!();
      throw error;
    } finally {
      this.blockUndo = outer;
    }
  }

  private setBlock(blocks: Map<string, FoldedBlock>, id: string, block?: FoldedBlock): void {
    const previous = blocks.get(id);
    this.blockUndo?.push(() => previous ? blocks.set(id, previous) : blocks.delete(id));
    if (block) blocks.set(id, block);
    else blocks.delete(id);
  }

  ensureSession(sessionId: string, meta?: { agent?: string; model?: string; workspace?: string }): void {
    const now = Date.now();
    const prev = this.sessions.get(sessionId);
    this.sessions.set(sessionId, {
      sessionId,
      agent: meta?.agent ?? prev?.agent,
      model: meta?.model ?? prev?.model,
      workspace: meta?.workspace ?? prev?.workspace,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
    });
  }

  getLastRequest(sessionId: string) {
    return this.turnMetrics.findLast(t => t.sessionId === sessionId);
  }

  listCacheHistory(sinceMs: number): CacheHistoryRow[] {
    const models = new Map(this.turnMetrics.map(t => [`${t.sessionId}:${t.createdAt}:${t.requestSeq}`, t.model]));
    return this.listCacheEvents({ sinceMs }).map(e => ({
      ...e, model: models.get(`${e.sessionId}:${e.createdAt}:${e.requestSeq}`),
    }));
  }

  getLatestSessionId(): string | undefined {
    let latestId: string | undefined;
    let latestTs = -1;
    for (const [sid, rec] of this.sessions.entries()) {
      if (rec.updatedAt >= latestTs) {
        latestTs = rec.updatedAt;
        latestId = sid;
      }
    }
    return latestId;
  }

  saveObservation(obs: ArchivedObservation): void {
    this.ensureSession(obs.sessionId);
    let m = this.observations.get(obs.sessionId);
    if (!m) {
      m = new Map();
      this.observations.set(obs.sessionId, m);
    }
    m.set(obs.obsId, obs);
  }

  getObservation(sessionId: string, obsId: string): ArchivedObservation | undefined {
    return this.observations.get(sessionId)?.get(obsId);
  }

  listObservations(sessionId: string): ArchivedObservation[] {
    return [...(this.observations.get(sessionId)?.values() ?? [])].sort((a, b) => a.msgSeq - b.msgSeq);
  }

  listObservationMetas(sessionId: string): ObservationMeta[] {
    return this.listObservations(sessionId).map(({ contentText: _ignored, ...meta }) => meta);
  }

  saveBlock(block: FoldedBlock): void {
    this.ensureSession(block.sessionId);
    let m = this.blocks.get(block.sessionId);
    if (!m) {
      m = new Map();
      this.blocks.set(block.sessionId, m);
    }
    this.setBlock(m, block.blockId, { ...block, active: block.active !== false });
  }

  getBlock(sessionId: string, blockId: string): FoldedBlock | undefined {
    return this.blocks.get(sessionId)?.get(blockId);
  }

  listBlocks(sessionId: string, options?: { includeInactive?: boolean; metadataOnly?: boolean }): FoldedBlock[] {
    const all = [...(this.blocks.get(sessionId)?.values() ?? [])];
    const filtered = options?.includeInactive ? all : all.filter((b) => b.active !== false);
    return filtered.sort((a, b) => a.startSeq - b.startSeq);
  }

  deactivateBlocks(sessionId: string): number {
    return this.deactivateBlocksByIds(sessionId, [...(this.blocks.get(sessionId)?.keys() ?? [])]);
  }

  deactivateBlocksByIds(sessionId: string, blockIds: readonly string[]): number {
    const m = this.blocks.get(sessionId);
    if (!m) return 0;
    let count = 0;
    for (const id of blockIds) {
      const blk = m.get(id);
      if (blk && blk.active !== false) {
        this.setBlock(m, id, { ...blk, active: false });
        count++;
      }
    }
    return count;
  }

  deleteBlock(sessionId: string, blockId: string): boolean {
    const blocks = this.blocks.get(sessionId);
    if (!blocks?.has(blockId)) return false;
    this.setBlock(blocks, blockId);
    return true;
  }

  upsertLedger(entry: LedgerEntry): void {
    this.ensureSession(entry.sessionId);
    let m = this.ledger.get(entry.sessionId);
    if (!m) {
      m = new Map();
      this.ledger.set(entry.sessionId, m);
    }
    m.set(entry.id, entry);
  }

  listLedger(sessionId: string, filter?: { status?: LedgerStatus; kind?: LedgerKind }): LedgerEntry[] {
    return [...(this.ledger.get(sessionId)?.values() ?? [])]
      .filter((e) => (!filter?.status || e.status === filter.status) && (!filter?.kind || e.kind === filter.kind))
      .sort((a, b) => a.updatedAt - b.updatedAt);
  }

  recordCacheEvent(ev: CacheEvent): void {
    this.ensureSession(ev.sessionId);
    const arr = this.cacheEvents.get(ev.sessionId) ?? [];
    arr.push(ev);
    this.cacheEvents.set(ev.sessionId, arr);
  }

  getCacheSummary(sessionId: string): CacheSummary {
    const arr = this.cacheEvents.get(sessionId) ?? [];
    return summarizeCacheRows(
      arr.map((e) => ({
        input_tokens: e.inputTokens,
        cached_tokens: e.cachedTokens,
        output_tokens: e.outputTokens,
        miss_reason: e.missReason,
        repay_tokens: e.repayTokens,
      })),
    );
  }

  listCacheEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): CacheEvent[] {
    const all: CacheEvent[] = [];
    if (options?.sessionId) {
      all.push(...(this.cacheEvents.get(options.sessionId) ?? []));
    } else {
      for (const arr of this.cacheEvents.values()) all.push(...arr);
    }
    return all
      .filter((e) => matchesFilter(e.sessionId, e.createdAt, options))
      .sort((a, b) => a.createdAt - b.createdAt || a.requestSeq - b.requestSeq);
  }

  recordLoomEvent(ev: LoomEvent): void {
    this.ensureSession(ev.sessionId);
    this.loomEvents.push({ ...ev, id: this.loomEvents.length + 1 });
  }

  listLoomEvents(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): LoomEvent[] {
    return this.loomEvents
      .filter((e) => matchesFilter(e.sessionId, e.createdAt, options))
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }

  getObservabilitySummary(options?: { sessionId?: string; sinceMs?: number }): LoomObservabilitySummary {
    const filtered = this.loomEvents.filter(
      (e) =>
        (!options?.sessionId || e.sessionId === options.sessionId) &&
        (options?.sinceMs === undefined || e.createdAt >= options.sinceMs),
    );
    return summarizeLoomEventRows(
      filtered.map((e) => ({
        session_id: e.sessionId,
        kind: e.kind,
        tokens_before: e.tokensBefore ?? 0,
        tokens_saved: e.tokensSaved ?? 0,
        items_affected: e.itemsAffected ?? 0,
        created_at: e.createdAt,
      })),
      options?.sessionId,
    );
  }

  recordTurnMetric(metric: TurnMetric): void {
    this.ensureSession(metric.sessionId, { agent: metric.agent, model: metric.model });
    this.turnMetrics.push({ ...metric, id: this.turnMetrics.length + 1 });
  }

  listTurnMetrics(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): TurnMetric[] {
    return this.turnMetrics
      .filter((m) => matchesFilter(m.sessionId, m.createdAt, options))
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }

  listSessions(): SessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  listAllObservationMetas(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): ObservationMeta[] {
    const all: ObservationMeta[] = [];
    const maps = options?.sessionId
      ? [this.observations.get(options.sessionId)].filter(Boolean)
      : [...this.observations.values()];
    for (const m of maps) {
      if (!m) continue;
      for (const obs of m.values()) {
        if (matchesFilter(obs.sessionId, obs.createdAt, options)) {
          const { contentText: _ignored, ...meta } = obs;
          all.push(meta);
        }
      }
    }
    return all.sort((a, b) => a.createdAt - b.createdAt || a.msgSeq - b.msgSeq);
  }

  listAllBlocksMeta(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): BlockMeta[] {
    const all: BlockMeta[] = [];
    const maps = options?.sessionId
      ? [this.blocks.get(options.sessionId)].filter(Boolean)
      : [...this.blocks.values()];
    for (const m of maps) {
      if (!m) continue;
      for (const b of m.values()) {
        if (matchesFilter(b.sessionId, b.createdAt, options)) {
          all.push({
            blockId: b.blockId,
            sessionId: b.sessionId,
            startSeq: b.startSeq,
            endSeq: b.endSeq,
            topic: b.topic,
            originalTokens: b.originalTokens,
            summaryTokens: b.summaryTokens,
            tier: b.tier,
            createdAt: b.createdAt,
            active: b.active !== false,
          });
        }
      }
    }
    return all.sort((a, b) => a.createdAt - b.createdAt || a.startSeq - b.startSeq);
  }

  search(sessionId: string, query: string, limit = 8): SearchHit[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const hits: SearchHit[] = [];

    for (const b of this.listBlocks(sessionId, { includeInactive: true })) {
      if (
        b.topic.toLowerCase().includes(q) ||
        b.summaryMarkdown.toLowerCase().includes(q) ||
        b.originalMessagesJson.toLowerCase().includes(q)
      ) {
        hits.push({
          refId: b.blockId,
          refType: 'block',
          title: b.topic,
          snippet: extractSnippet(b.summaryMarkdown, query),
          tokens: b.originalTokens,
        });
      }
    }
    for (const o of this.listObservations(sessionId)) {
      if (o.summaryLine.toLowerCase().includes(q) || o.contentText.toLowerCase().includes(q)) {
        hits.push({
          refId: o.obsId,
          refType: 'observation',
          title: `${o.toolName}: ${o.summaryLine}`,
          snippet: extractSnippet(o.contentText, query),
          tokens: o.originalTokens,
        });
      }
    }
    for (const l of this.listLedger(sessionId)) {
      if (l.text.toLowerCase().includes(q)) {
        hits.push({
          refId: l.id,
          refType: 'ledger',
          title: `${l.kind}:${l.status}`,
          snippet: l.text.slice(0, 180),
        });
      }
    }
    return hits.slice(0, limit);
  }

  writeBlob(content: string | Buffer, ext: string): string {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    const hash = createHash('sha256').update(buf).digest('hex').slice(0, 20);
    const safeExt = ext.replace(/[^a-zA-Z0-9]/g, '') || 'txt';
    const filePath = path.join(this.dataDir, 'blobs', `${hash}.${safeExt}`);
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, buf);
    }
    return filePath;
  }

  readBlob(blobPath: string): Buffer | undefined {
    try {
      return fs.readFileSync(blobPath);
    } catch {
      return undefined;
    }
  }

  close(): void {
    // no-op
  }
}

function mapObservationRow(r: Record<string, unknown>): ArchivedObservation {
  return {
    obsId: String(r.obs_id),
    sessionId: String(r.session_id),
    msgSeq: Number(r.msg_seq),
    toolName: String(r.tool_name),
    callId: String(r.call_id),
    summaryLine: String(r.summary_line),
    contentText: String(r.content_text),
    originalTokens: Number(r.original_tokens),
    stubTokens: Number(r.stub_tokens),
    blobPath: r.blob_path ? String(r.blob_path) : undefined,
    stubText: r.stub_text ? String(r.stub_text) : undefined,
    createdAt: Number(r.created_at),
  };
}

function mapBlockRow(r: Record<string, unknown>): FoldedBlock {
  return {
    blockId: String(r.block_id),
    sessionId: String(r.session_id),
    startSeq: Number(r.start_seq),
    endSeq: Number(r.end_seq),
    topic: String(r.topic),
    summaryMarkdown: String(r.summary_markdown),
    originalMessagesJson: String(r.original_messages_json ?? ''),
    originalTokens: Number(r.original_tokens),
    summaryTokens: Number(r.summary_tokens),
    spillFilePath: r.spill_file_path ? String(r.spill_file_path) : undefined,
    tier: Number(r.tier),
    createdAt: Number(r.created_at),
    active: r.active === undefined || r.active === null ? true : Number(r.active) !== 0,
    spanHash: r.span_hash ? String(r.span_hash) : undefined,
  };
}

function summarizeCacheRows(rows: Record<string, unknown>[]): CacheSummary {
  let totalInput = 0;
  let totalCached = 0;
  let totalOutput = 0;
  let epochMaskRepay = 0;
  let foldRepay = 0;
  let upstreamMiss = 0;

  for (const r of rows) {
    totalInput += Number(r.input_tokens ?? 0);
    totalCached += Number(r.cached_tokens ?? 0);
    totalOutput += Number(r.output_tokens ?? 0);
    const reason = String(r.miss_reason ?? '');
    const repay = Number(r.repay_tokens ?? 0);
    if (reason === 'epoch_mask_repay') epochMaskRepay += repay;
    else if (reason === 'fold_repay') foldRepay += repay;
    else if (reason === 'upstream_ttl_or_rewrite') upstreamMiss++;
  }

  const denom = totalInput + totalCached;
  return {
    totalRequests: rows.length,
    totalInputTokens: totalInput,
    totalCachedTokens: totalCached,
    totalOutputTokens: totalOutput,
    hitRate: denom > 0 ? totalCached / denom : 0,
    epochMaskRepayTokens: epochMaskRepay,
    foldRepayTokens: foldRepay,
    upstreamMissCount: upstreamMiss,
  };
}

function summarizeLoomEventRows(
  rows: Record<string, unknown>[],
  sessionId?: string,
): LoomObservabilitySummary {
  let nudgesInjected = 0;
  let harvestedNudges = 0;
  let pruneCalls = 0;
  let foldCalls = 0;
  let statusCalls = 0;
  let searchCalls = 0;
  let restoreCalls = 0;
  let emergencyMasks = 0;
  let totalTokensSavedByPrune = 0;
  let totalTokensSavedByFold = 0;
  let totalTokensSavedByEmergency = 0;

  // Per-session flag tracking whether the most recent nudge has been answered by a ctx_prune/ctx_fold
  const pendingNudgeBySession = new Map<string, boolean>();

  for (const r of rows) {
    const sid = String(r.session_id ?? '');
    const kind = String(r.kind ?? '') as LoomEventKind;
    const saved = Number(r.tokens_saved ?? 0);
    const affected = Number(r.items_affected ?? 0);

    switch (kind) {
      case 'nudge_injected':
        nudgesInjected++;
        pendingNudgeBySession.set(sid, true);
        break;
      case 'pending_prune_flush':
        totalTokensSavedByPrune += saved;
        break;
      case 'tool_ctx_prune':
        pruneCalls++;
        totalTokensSavedByPrune += saved;
        if (affected > 0 && pendingNudgeBySession.get(sid)) {
          harvestedNudges++;
          pendingNudgeBySession.set(sid, false);
        }
        break;
      case 'tool_ctx_fold':
        foldCalls++;
        totalTokensSavedByFold += saved;
        if (affected > 0 && pendingNudgeBySession.get(sid)) {
          harvestedNudges++;
          pendingNudgeBySession.set(sid, false);
        }
        break;
      case 'tool_ctx_status':
        statusCalls++;
        break;
      case 'tool_ctx_search':
        searchCalls++;
        break;
      case 'tool_ctx_restore':
        restoreCalls++;
        break;
      case 'emergency_mask':
        emergencyMasks++;
        totalTokensSavedByEmergency += saved;
        break;
    }
  }

  return {
    sessionId,
    nudgesInjected,
    harvestedNudges,
    harvestRate: nudgesInjected > 0 ? harvestedNudges / nudgesInjected : 0,
    pruneCalls,
    foldCalls,
    statusCalls,
    searchCalls,
    restoreCalls,
    emergencyMasks,
    totalTokensSavedByPrune,
    totalTokensSavedByFold,
    totalTokensSavedByEmergency,
  };
}

function buildFilterWhere(options?: { sessionId?: string; sinceMs?: number; untilMs?: number }): {
  where: string;
  params: unknown[];
} {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options?.sessionId) {
    clauses.push('session_id = ?');
    params.push(options.sessionId);
  }
  if (typeof options?.sinceMs === 'number' && Number.isFinite(options.sinceMs) && options.sinceMs > 0) {
    clauses.push('created_at >= ?');
    params.push(options.sinceMs);
  }
  if (typeof options?.untilMs === 'number' && Number.isFinite(options.untilMs) && options.untilMs > 0) {
    clauses.push('created_at <= ?');
    params.push(options.untilMs);
  }
  return {
    where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function matchesFilter(
  sessionId: string,
  createdAt: number,
  options?: { sessionId?: string; sinceMs?: number; untilMs?: number },
): boolean {
  if (options?.sessionId && sessionId !== options.sessionId) return false;
  if (typeof options?.sinceMs === 'number' && Number.isFinite(options.sinceMs) && options.sinceMs > 0) {
    if (createdAt < options.sinceMs) return false;
  }
  if (typeof options?.untilMs === 'number' && Number.isFinite(options.untilMs) && options.untilMs > 0) {
    if (createdAt > options.untilMs) return false;
  }
  return true;
}

function extractSnippet(text: string, query: string): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.trim().toLowerCase());
  if (idx === -1) return text.slice(0, 180).replace(/\s+/g, ' ');
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + query.length + 120);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}
