import { createHash } from 'node:crypto';
import { extractCleanHumanIntent } from './classifier.js';
import type { LoomStore } from './store.js';
import type { CanonicalMessage, LedgerEntry, LedgerKind, LedgerStatus } from './types.js';

function stableLedgerId(kind: LedgerKind, text: string): string {
  const norm = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const hash = createHash('sha256').update(`${kind}:${norm}`).digest('hex').slice(0, 10);
  return `${kind.slice(0, 3)}_${hash}`;
}

function parseSourceSeq(sourceRef?: string): number | null {
  if (!sourceRef) return null;
  const m = /^seq:(\d+)$/.exec(sourceRef.trim());
  return m ? Number(m[1]) : null;
}

export class AnchoredLedger {
  constructor(private readonly store: LoomStore) {}

  /**
   * Incrementally record genuine human intents into the session's objective ledger.
   * Ignores platform envelopes, host summaries, and trivial one-word acknowledgements ("ok", "？").
   * Distinguishes same-message replay (`sourceRef = seq:<msg.seq>`) from a fresh user re-request
   * at a newer seq so repeated tasks reopen cleanly once previously completed.
   */
  ingestMessages(sessionId: string, messages: readonly CanonicalMessage[]): LedgerEntry[] {
    const added: LedgerEntry[] = [];
    const existingById = new Map<string, LedgerEntry>();
    for (const e of this.store.listLedger(sessionId)) {
      existingById.set(e.id, e);
    }

    for (const msg of messages) {
      if (msg.kind !== 'human_intent') continue;
      const raw = msg.parts
        .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      const cleaned = extractCleanHumanIntent(raw);
      if (cleaned.length < 6) continue;
      if (/^(ok+|okk|好的|行|可以|继续|嗯+|收到|谢谢|[?？!！.。]+)$/i.test(cleaned)) continue;

      const concise = cleaned.length > 260 ? `${cleaned.slice(0, 257).trim()}...` : cleaned;
      const id = stableLedgerId('objective', cleaned);
      const sourceRef = `seq:${msg.seq}`;
      const prev = existingById.get(id);

      if (prev) {
        const prevSeq = parseSourceSeq(prev.sourceRef);
        if (prev.status === 'open') {
          if (prevSeq !== null && msg.seq > prevSeq) {
            const refreshed: LedgerEntry = { ...prev, sourceRef, updatedAt: Date.now() };
            this.store.upsertLedger(refreshed);
            existingById.set(id, refreshed);
          }
          continue;
        }
        // Already done/superseded: skip if same or earlier seq replay, reopen on a newer seq re-request
        if (prevSeq !== null && msg.seq <= prevSeq) {
          continue;
        }
        const reopened: LedgerEntry = {
          ...prev,
          status: 'open',
          text: concise.replace(/\s+/g, ' '),
          sourceRef,
          updatedAt: Date.now(),
        };
        this.store.upsertLedger(reopened);
        existingById.set(id, reopened);
        added.push(reopened);
        continue;
      }

      const entry: LedgerEntry = {
        id,
        sessionId,
        kind: 'objective',
        status: 'open',
        text: concise.replace(/\s+/g, ' '),
        sourceRef,
        updatedAt: Date.now(),
      };
      this.store.upsertLedger(entry);
      existingById.set(id, entry);
      added.push(entry);
    }

    return added;
  }

  upsert(
    sessionId: string,
    kind: LedgerKind,
    text: string,
    opts?: { id?: string; status?: LedgerStatus; sourceRef?: string },
  ): LedgerEntry {
    const cleanText = text.trim().replace(/\s+/g, ' ');
    const id = opts?.id || stableLedgerId(kind, cleanText);
    const entry: LedgerEntry = {
      id,
      sessionId,
      kind,
      status: opts?.status ?? 'open',
      text: cleanText.slice(0, 400),
      sourceRef: opts?.sourceRef,
      updatedAt: Date.now(),
    };
    this.store.upsertLedger(entry);
    return entry;
  }

  setStatus(sessionId: string, id: string, status: LedgerStatus): LedgerEntry | undefined {
    const all = this.store.listLedger(sessionId);
    const target = all.find((e) => e.id === id);
    if (!target) return undefined;
    const updated: LedgerEntry = { ...target, status, updatedAt: Date.now() };
    this.store.upsertLedger(updated);
    return updated;
  }

  list(sessionId: string, filter?: { status?: LedgerStatus; kind?: LedgerKind }): LedgerEntry[] {
    return this.store.listLedger(sessionId, filter);
  }

  /**
   * Render a compact, bounded Markdown view of active objectives, decisions, artifacts, and constraints.
   * Completed/superseded objectives are excluded so this summary stays O(1) bounded forever.
   */
  renderActiveSummary(sessionId: string, maxEntries = 24): string {
    const openObjectives = this.store
      .listLedger(sessionId, { kind: 'objective', status: 'open' })
      .slice(-Math.ceil(maxEntries * 0.4));
    const decisions = this.store
      .listLedger(sessionId, { kind: 'decision', status: 'open' })
      .slice(-Math.ceil(maxEntries * 0.25));
    const constraints = this.store
      .listLedger(sessionId, { kind: 'constraint', status: 'open' })
      .slice(-Math.ceil(maxEntries * 0.2));
    const artifacts = this.store
      .listLedger(sessionId, { kind: 'artifact', status: 'open' })
      .slice(-Math.ceil(maxEntries * 0.15));

    if (
      openObjectives.length === 0 &&
      decisions.length === 0 &&
      constraints.length === 0 &&
      artifacts.length === 0
    ) {
      return '';
    }

    const lines: string[] = ['[ContextLoom Active Ledger]'];
    if (openObjectives.length > 0) {
      lines.push('Open Objectives:');
      for (const e of openObjectives) {
        lines.push(`- (${e.id}${e.sourceRef ? `, ${e.sourceRef}` : ''}) ${e.text}`);
      }
    }
    if (constraints.length > 0) {
      lines.push('Constraints:');
      for (const e of constraints) {
        lines.push(`- (${e.id}) ${e.text}`);
      }
    }
    if (decisions.length > 0) {
      lines.push('Decisions:');
      for (const e of decisions) {
        lines.push(`- (${e.id}) ${e.text}`);
      }
    }
    if (artifacts.length > 0) {
      lines.push('Key Artifacts:');
      for (const e of artifacts) {
        lines.push(`- (${e.id}) ${e.text}`);
      }
    }
    return lines.join('\n');
  }
}
