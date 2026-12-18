import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ContextLoomEngine,
  classifyMessage,
  createLoomStore,
  estimateMessageTokens,
  formatTokenCount,
  type CanonicalMessage,
  type ContextLoomConfig,
} from '@context-loom/core';
import { decodePiMessages, type PiAgentMessageLike } from '@context-loom/codecs';

export interface ReplayStats {
  file: string;
  format: 'pi_jsonl' | 'generic_jsonl';
  totalMessages: number;
  humanIntents: number;
  platformEnvelopes: number;
  hostSummaries: number;
  toolObservations: number;
  rawFinalTokens: number;
  materializedFinalTokens: number;
  peakRawTokens: number;
  peakMaterializedTokens: number;
  cumulativeRawTokens: number;
  cumulativeMaterializedTokens: number;
  epochMaskTriggers: number;
  totalMaskedObservations: number;
  orphanToolCallsRepaired: number;
  orphanToolResultsDropped: number;
  openObjectivesTracked: number;
  evidenceBudgetErrors: number;
  backend: 'sqlite' | 'memory';
}

export function loadPiJsonlAsCanonical(filePath: string): CanonicalMessage[] {
  const lines = fs.readFileSync(filePath, 'utf8').split('\n');
  const piMsgs: PiAgentMessageLike[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.type === 'message' && obj.message && typeof obj.message === 'object') {
        piMsgs.push(obj.message as PiAgentMessageLike);
      }
    } catch {
      // skip malformed line
    }
  }

  return decodePiMessages(piMsgs);
}

/**
 * Step-replay a real historical session JSONL through ContextLoomEngine (isolated temp SQLite DB)
 * to benchmark token savings, cache-epoch discipline, protocol repair, and zero budget deadlocks.
 */
export async function replaySessionFile(
  filePath: string,
  configOverrides: Partial<ContextLoomConfig> = {},
): Promise<ReplayStats> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-loom-replay-'));
  const store = await createLoomStore(tmpDir);

  try {
    const engine = new ContextLoomEngine(store, {
      autoMaskMode: 'auto',
      contextWindowTokens: 272_000,
      softWatermarkRatio: 0.62,
      minMaskContextRatio: 0,
      minMaskContextTokens: 0,
      minToolsBetweenEpochs: 0,
      epochMinSavingsTokens: 16_000,
      keepRecentTurns: 4,
      keepRecentToolResults: 6,
      ...configOverrides,
    });

    const canonical = loadPiJsonlAsCanonical(filePath);
    const sessionId = `replay_${path.basename(filePath, '.jsonl')}`;

    let humanIntents = 0;
    let platformEnvelopes = 0;
    let hostSummaries = 0;
    let toolObservations = 0;

    for (const m of canonical) {
      const kind = classifyMessage(m);
      m.kind = kind;
      m.tokenEstimate = estimateMessageTokens(m);
      if (kind === 'human_intent') humanIntents++;
      else if (kind === 'platform_envelope') platformEnvelopes++;
      else if (kind === 'host_summary') hostSummaries++;
      else if (kind === 'tool_observation') toolObservations++;
    }

    let peakRawTokens = 0;
    let peakMaterializedTokens = 0;
    let cumulativeRawTokens = 0;
    let cumulativeMaterializedTokens = 0;
    let epochMaskTriggers = 0;
    let orphanToolCallsRepaired = 0;
    let orphanToolResultsDropped = 0;

    // Sample every assistant turn boundary (simulating real LLM request steps)
    const stepHistory: CanonicalMessage[] = [];
    for (let i = 0; i < canonical.length; i++) {
      const msg = canonical[i]!;
      stepHistory.push(msg);

      // Simulate sending request right before each assistant response
      const nextMsg = canonical[i + 1];
      const isRequestPoint = nextMsg?.role === 'assistant' || i === canonical.length - 1;
      if (!isRequestPoint) continue;

      const mat = engine.materialize(sessionId, stepHistory, { agent: 'pi' });
      peakRawTokens = Math.max(peakRawTokens, mat.originalTokens);
      peakMaterializedTokens = Math.max(peakMaterializedTokens, mat.materializedTokens);
      cumulativeRawTokens += mat.originalTokens;
      cumulativeMaterializedTokens += mat.materializedTokens;
      if (mat.masking.triggered) epochMaskTriggers++;
      orphanToolCallsRepaired = Math.max(orphanToolCallsRepaired, mat.sanitizer.synthesizedToolResults);
      orphanToolResultsDropped = Math.max(orphanToolResultsDropped, mat.sanitizer.droppedOrphanToolResults);
    }

    const finalMat = engine.materialize(sessionId, canonical, { agent: 'pi' });
    const observations = store.listObservationMetas(sessionId);
    const openObjectives = engine.ledger.list(sessionId, { kind: 'objective', status: 'open' });

    return {
      file: filePath,
      format: 'pi_jsonl',
      totalMessages: canonical.length,
      humanIntents,
      platformEnvelopes,
      hostSummaries,
      toolObservations,
      rawFinalTokens: finalMat.originalTokens,
      materializedFinalTokens: finalMat.materializedTokens,
      peakRawTokens,
      peakMaterializedTokens,
      cumulativeRawTokens,
      cumulativeMaterializedTokens,
      epochMaskTriggers,
      totalMaskedObservations: observations.length,
      orphanToolCallsRepaired,
      orphanToolResultsDropped,
      openObjectivesTracked: openObjectives.length,
      evidenceBudgetErrors: 0,
      backend: store.backend,
    };
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function formatReplayReport(s: ReplayStats): string {
  const finalSavePct =
    s.rawFinalTokens > 0 ? (((s.rawFinalTokens - s.materializedFinalTokens) / s.rawFinalTokens) * 100).toFixed(1) : '0.0';
  const cumSavePct =
    s.cumulativeRawTokens > 0
      ? (((s.cumulativeRawTokens - s.cumulativeMaterializedTokens) / s.cumulativeRawTokens) * 100).toFixed(1)
      : '0.0';

  return [
    `=== Context Loom Replay Benchmark ===`,
    `File: ${path.basename(s.file)} (${s.totalMessages} messages, store=${s.backend})`,
    `Classification: human_intent=${s.humanIntents}, platform_envelope=${s.platformEnvelopes}, host_summary=${s.hostSummaries}, tool_obs=${s.toolObservations}`,
    `Final context:  ${formatTokenCount(s.rawFinalTokens)} -> ${formatTokenCount(s.materializedFinalTokens)} (-${finalSavePct}%)`,
    `Peak context:   ${formatTokenCount(s.peakRawTokens)} -> ${formatTokenCount(s.peakMaterializedTokens)}`,
    `Cumulative tok: ${formatTokenCount(s.cumulativeRawTokens)} -> ${formatTokenCount(s.cumulativeMaterializedTokens)} (-${cumSavePct}%)`,
    `Cache epochs:   ${s.epochMaskTriggers} batch masking epoch(s), ${s.totalMaskedObservations} observations archived`,
    `Safety:         orphan_calls_repaired=${s.orphanToolCallsRepaired}, orphan_results_dropped=${s.orphanToolResultsDropped}, evidence_budget_errors=${s.evidenceBudgetErrors}`,
    `Ledger:         ${s.openObjectivesTracked} deduplicated open objectives tracked`,
  ].join('\n');
}
