import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyMessage,
  ContextLoomEngine,
  createLoomStore,
  estimateMessageTokens,
  getLoomToolSchemas,
  sanitizeProtocol,
} from '@context-loom/core';
import {
  appendAnthropicSystemGuidance,
  decodeAnthropicMessages,
  decodeGeminiContents,
  decodeOpenAIChat,
  decodeOpenAIResponses,
  decodePiMessages,
  encodeAnthropicMessages,
  encodeGeminiContents,
  encodeOpenAIChat,
  encodeOpenAIResponses,
  encodePiMessages,
  extractUsageAnthropic,
  extractUsageAnthropicSse,
  extractUsageGemini,
  extractUsageOpenAIChat,
  extractUsageOpenAIResponses,
  injectToolsAnthropic,
  injectToolsGemini,
  injectToolsOpenAIResponses,
  unwrapGeminiBody,
} from '@context-loom/codecs';

describe('OpenAI Responses Codec', () => {
  it('round-trips reasoning encrypted_content, function_call, and function_call_output', () => {
    const payload = {
      model: 'codex/gpt-6.3-astra',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run tests' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking' }], encrypted_content: 'ENC_SIG_123' },
        { type: 'function_call', call_id: 'call_abc', name: 'bash', arguments: '{"command":"npm test"}' },
        { type: 'function_call_output', call_id: 'call_abc', output: 'All 42 tests passed' },
      ],
    };

    const decoded = decodeOpenAIResponses(payload);
    // reasoning + function_call from same assistant turn group cleanly into 1 canonical assistant message
    expect(decoded.length).toBe(3);
    const reencoded = encodeOpenAIResponses(payload, decoded);
    const out = reencoded.input as Record<string, unknown>[];
    expect(out.length).toBe(4);
    expect(out.some((i) => i.type === 'reasoning' && i.encrypted_content === 'ENC_SIG_123')).toBe(true);
    expect(out.some((i) => i.type === 'function_call' && i.call_id === 'call_abc')).toBe(true);
    expect(out.some((i) => i.type === 'function_call_output' && i.output === 'All 42 tests passed')).toBe(true);

    const withTools = injectToolsOpenAIResponses(reencoded, getLoomToolSchemas());
    expect((withTools.tools as unknown[]).length).toBe(7);

    const usage = extractUsageOpenAIResponses({
      usage: { input_tokens: 10000, input_tokens_details: { cached_tokens: 8500 }, output_tokens: 300 },
    });
    expect(usage).toEqual({ inputTokens: 1500, cachedTokens: 8500, outputTokens: 300 });
  });
});

describe('Gemini & CloudCode v1internal Codec', () => {
  it('unwraps CloudCode v1internal and preserves thoughtSignature verbatim', () => {
    const envelope = {
      project: 'p-123',
      model: 'gemini-4-neon-high',
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Check file' }] },
          {
            role: 'model',
            parts: [
              { thought: true, text: 'Need to read file', thoughtSignature: 'SIG_THOUGHT_A' },
              { functionCall: { id: 'fc_1', name: 'read_file', args: { Path: '/tmp/a.ts' } }, thoughtSignature: 'SIG_FC_B' },
            ],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { id: 'fc_1', name: 'read_file', response: { output: 'export const x = 1;' } } }],
          },
        ],
      },
    };

    const { inner, wrapped } = unwrapGeminiBody('/v1internal:streamGenerateContent?alt=sse', envelope);
    expect(wrapped).toBe(true);
    const decoded = decodeGeminiContents(inner);
    expect(decoded.length).toBe(3);

    const encoded = encodeGeminiContents(inner, decoded);
    const modelTurn = (encoded.contents as Array<{ role: string; parts: Record<string, unknown>[] }>)[1]!;
    expect(modelTurn.parts[0]!.thoughtSignature).toBe('SIG_THOUGHT_A');
    expect(modelTurn.parts[1]!.thoughtSignature).toBe('SIG_FC_B');

    const withTools = injectToolsGemini(encoded, getLoomToolSchemas());
    const decls = ((withTools.tools as Record<string, unknown>[])[0]!.functionDeclarations as unknown[]);
    expect(decls.length).toBe(7);

    expect(
      extractUsageGemini({
        response: { usageMetadata: { promptTokenCount: 50000, cachedContentTokenCount: 45000, candidatesTokenCount: 400 } },
      }),
    ).toEqual({ inputTokens: 5000, cachedTokens: 45000, outputTokens: 400 });
  });
});

describe('Anthropic & OpenAI Chat & Pi Native Codecs', () => {
  it('merges consecutive same-role turns in Anthropic encoding and preserves thinking signature', () => {
    const payload = {
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'ANTH_SIG' },
            { type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'pwd' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '/repo' }] },
      ],
    };

    const decoded = decodeAnthropicMessages(payload);
    const { messages } = sanitizeProtocol(decoded);
    const encoded = encodeAnthropicMessages(payload, messages);
    expect((encoded.messages as unknown[]).length).toBe(3);
    const withTools = injectToolsAnthropic(encoded, getLoomToolSchemas());
    expect((withTools.tools as unknown[]).length).toBe(7);
  });

  it('resolves real tool_result names from tool_use and preserves cache_control & opaque Anthropic blocks losslessly', () => {
    const imgToolResult = {
      type: 'tool_result',
      tool_use_id: 'tu_read',
      content: [
        { type: 'text', text: 'Screenshot captured' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
      cache_control: { type: 'ephemeral' },
    };
    const redactedBlock = { type: 'redacted_thinking', data: 'ENCRYPTED_DATA_BLOB' };
    const docBlock = {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0x' },
      cache_control: { type: 'ephemeral' },
    };
    const webResultBlock = {
      type: 'web_search_tool_result',
      tool_use_id: 'srvtoolu_1',
      content: [{ type: 'web_search_result', url: 'https://example.com', title: 'Example' }],
    };

    const payload = {
      model: 'claude-sonnet-4-6',
      system: [{ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect files', cache_control: { type: 'ephemeral' } },
            docBlock,
          ],
        },
        {
          role: 'assistant',
          content: [
            redactedBlock,
            { type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: 'a.ts' }, cache_control: { type: 'ephemeral' } },
            { type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: 'screen.png' } },
            { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'npm test' } },
            webResultBlock,
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_edit', content: 'File updated' },
            imgToolResult,
            { type: 'tool_result', tool_use_id: 'tu_bash', content: 'huge output...', is_error: true, cache_control: { type: 'ephemeral' } },
          ],
        },
      ],
      tools: [
        { name: 'Bash', description: 'Run bash', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } },
        { name: 'mcp__context-loom__ctx_status', description: 'MCP status', input_schema: { type: 'object' } },
      ],
    };

    const decoded = decodeAnthropicMessages(payload);
    const toolResultMsg = decoded[2]!;
    expect(toolResultMsg.parts[0]).toMatchObject({ type: 'tool_result', callId: 'tu_edit', name: 'Edit' });
    expect(toolResultMsg.parts[1]).toMatchObject({ type: 'tool_result', callId: 'tu_read', name: 'Read' });
    expect(toolResultMsg.parts[2]).toMatchObject({ type: 'tool_result', callId: 'tu_bash', name: 'Bash', isError: true });

    // Simulate masking ONLY the Bash tool_result while leaving Read (with image) and Edit untouched
    const bashPart = toolResultMsg.parts[2]!;
    if (bashPart.type === 'tool_result') {
      bashPart.maskedObsId = 'obs_abcd1234';
      bashPart.content = '[ContextLoom archived obs_abcd1234 | 2.0K tok | Bash[ERR]]';
    }

    const encoded = encodeAnthropicMessages(payload, decoded);
    const outMsgs = encoded.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;

    // User 0: text cache_control + document block preserved verbatim
    expect(outMsgs[0]!.content[0]).toEqual({ type: 'text', text: 'Inspect files', cache_control: { type: 'ephemeral' } });
    expect(outMsgs[0]!.content[1]).toEqual(docBlock);

    // Assistant 1: redacted_thinking, tool_use cache_control, and web_search_tool_result preserved verbatim
    expect(outMsgs[1]!.content[0]).toEqual(redactedBlock);
    expect(outMsgs[1]!.content[1]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(outMsgs[1]!.content[4]).toEqual(webResultBlock);

    // User 2: untouched multi-part image tool_result emitted verbatim; masked Bash tool_result retains cache_control + is_error
    expect(outMsgs[2]!.content[1]).toEqual(imgToolResult);
    expect(outMsgs[2]!.content[2]).toEqual({
      type: 'tool_result',
      tool_use_id: 'tu_bash',
      content: '[ContextLoom archived obs_abcd1234 | 2.0K tok | Bash[ERR]]',
      is_error: true,
      cache_control: { type: 'ephemeral' },
    });

    // appendAnthropicSystemGuidance appends trailing block idempotently without mutating existing system cache_control
    const withSys1 = appendAnthropicSystemGuidance(encoded);
    const withSys2 = appendAnthropicSystemGuidance(withSys1);
    const sysBlocks = withSys2.system as Array<Record<string, unknown>>;
    expect(sysBlocks.length).toBe(2);
    expect(sysBlocks[0]).toEqual({ type: 'text', text: 'System prompt', cache_control: { type: 'ephemeral' } });
    expect(String(sysBlocks[1]!.text)).toContain('Context management is handled by Context Loom');

    // injectToolsAnthropic skips MCP-prefixed mcp__context-loom__ctx_status and preserves existing tools' cache_control
    const withTools = injectToolsAnthropic(withSys2, getLoomToolSchemas());
    const toolList = withTools.tools as Array<Record<string, unknown>>;
    expect(toolList[0]!.cache_control).toEqual({ type: 'ephemeral' });
    expect(toolList.filter((t) => String(t.name).endsWith('ctx_status')).length).toBe(1);
    expect(toolList.some((t) => t.name === 'ctx_fold')).toBe(true);
    // Calling again is completely idempotent
    expect((injectToolsAnthropic(withTools, getLoomToolSchemas()).tools as unknown[]).length).toBe(toolList.length);
  });

  it('extracts Anthropic token usage accurately for both JSON and merged SSE streams', () => {
    // Non-streaming JSON
    expect(
      extractUsageAnthropic({
        usage: {
          input_tokens: 1200,
          cache_creation_input_tokens: 300,
          cache_read_input_tokens: 18500,
          output_tokens: 420,
        },
      }),
    ).toEqual({ inputTokens: 1500, cachedTokens: 18500, outputTokens: 420 });

    // SSE message_start + message_delta combined
    const sse = [
      `event: message_start`,
      `data: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_1',
          usage: {
            input_tokens: 400,
            cache_creation_input_tokens: 100,
            cache_read_input_tokens: 9500,
            output_tokens: 1,
          },
        },
      })}`,
      ``,
      `event: message_delta`,
      `data: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 260 },
      })}`,
      ``,
    ].join('\n');

    expect(extractUsageAnthropicSse(sse)).toEqual({
      inputTokens: 500,
      cachedTokens: 9500,
      outputTokens: 260,
    });
  });

  it('round-trips OpenAI Chat and Pi AgentMessage[] losslessly', () => {
    const chat = {
      model: 'gpt-6.2-sol',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'tc1', name: 'read', content: 'ok' },
      ],
    };
    const decChat = decodeOpenAIChat(chat);
    const encChat = encodeOpenAIChat(chat, decChat);
    expect((encChat.messages as unknown[]).length).toBe(3);

    const piMsgs = [
      { role: 'user', content: [{ type: 'text', text: 'check' }], timestamp: 1700000001000 },
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'pi_1', name: 'bash', arguments: { command: 'ls' } }],
        model: 'codex/gpt-6.3-astra',
        stopReason: 'toolUse',
        timestamp: 1700000002000,
      },
      {
        role: 'toolResult',
        toolCallId: 'pi_1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'file.ts' }],
        isError: false,
        timestamp: 1700000003000,
      },
    ];
    const decPi = decodePiMessages(piMsgs);
    const encPi = encodePiMessages(decPi);
    expect(encPi[1]!.stopReason).toBe('toolUse');
    expect(encPi[1]!.model).toBe('codex/gpt-6.3-astra');
    expect(encPi[2]!.toolCallId).toBe('pi_1');
  });

  it('pairs Gemini parallel no-ID tool calls ([read, grep] & [read, read]) in FIFO order without leaking synthetic IDs', () => {
    const inner = {
      contents: [
        { role: 'user', parts: [{ text: 'Inspect files' }] },
        {
          role: 'model',
          parts: [
            { functionCall: { name: 'read', args: { path: 'a.ts' } } },
            { functionCall: { name: 'grep', args: { pattern: 'foo' } } },
            { functionCall: { name: 'read', args: { path: 'b.ts' } } },
          ],
        },
        {
          role: 'user',
          parts: [
            { functionResponse: { name: 'read', response: { output: 'content A' } } },
            { functionResponse: { name: 'grep', response: { output: 'match foo' } } },
            { functionResponse: { name: 'read', response: { output: 'content B' } } },
          ],
        },
      ],
    };

    const decoded = decodeGeminiContents(inner);
    const sanitized = sanitizeProtocol(decoded);
    expect(sanitized.report.synthesizedToolResults).toBe(0);
    expect(sanitized.report.droppedOrphanToolResults).toBe(0);

    // Mask only the first read response; leave grep & second read unmasked
    const toolTurn = sanitized.messages[2]!;
    expect(toolTurn.parts.length).toBe(3);
    const firstRead = toolTurn.parts[0]!;
    if (firstRead.type === 'tool_result') {
      firstRead.maskedObsId = 'obs_gem1';
      firstRead.content = '[ContextLoom archived obs_gem1]';
    }

    const encoded = encodeGeminiContents(inner, sanitized.messages);
    const contents = encoded.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelParts = contents[1]!.parts;
    const respParts = contents[2]!.parts;

    // Neither functionCall nor functionResponse (masked or unmasked) leaks synthetic IDs
    for (const p of modelParts) {
      expect((p.functionCall as Record<string, unknown>).id).toBeUndefined();
    }
    for (const p of respParts) {
      expect((p.functionResponse as Record<string, unknown>).id).toBeUndefined();
    }
    expect((respParts[0]!.functionResponse as Record<string, unknown>).response).toEqual({
      output: '[ContextLoom archived obs_gem1]',
    });
    expect((respParts[1]!.functionResponse as Record<string, unknown>).response).toEqual({ output: 'match foo' });
    expect((respParts[2]!.functionResponse as Record<string, unknown>).response).toEqual({ output: 'content B' });

    // Missing response on a no-ID functionCall synthesizes an error response WITHOUT leaking synthetic ID
    const orphanInner = {
      contents: [
        { role: 'user', parts: [{ text: 'Read missing' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read', args: { path: 'x.ts' } } }] },
      ],
    };
    const orphanSan = sanitizeProtocol(decodeGeminiContents(orphanInner));
    expect(orphanSan.report.synthesizedToolResults).toBe(1);
    const orphanEnc = encodeGeminiContents(orphanInner, orphanSan.messages);
    const synthFr = ((orphanEnc.contents as Array<{ parts: Array<Record<string, unknown>> }>)[2]!.parts[0]!.functionResponse) as Record<string, unknown>;
    expect(synthFr.id).toBeUndefined();
    expect(typeof (synthFr.response as Record<string, unknown>).error).toBe('string');
  });

  it('preserves Gemini fileData, executableCode, text thoughtSignature, and functionResponse.error losslessly', () => {
    const fileDataPart = { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/spec.pdf' } };
    const execCodePart = { executableCode: { language: 'PYTHON', code: 'print(1 + 1)' } };
    const execResultPart = { codeExecutionResult: { outcome: 'OUTCOME_OK', output: '2\n' } };
    const signedTextPart = { text: 'Done computing.', thoughtSignature: 'SIG_TEXT_XYZ' };
    const errFrPart = {
      functionResponse: {
        name: 'read_file',
        response: { error: 'ENOENT: missing', code: 404 },
      },
    };
    const structuredFrPart = {
      functionResponse: {
        id: 'fc_struct',
        name: 'query_db',
        response: { status: 'ok', rows: [1, 2, 3] },
      },
    };

    const inner = {
      contents: [
        // PDF-only message must never disappear
        { role: 'user', parts: [fileDataPart] },
        {
          role: 'model',
          parts: [
            execCodePart,
            execResultPart,
            { functionCall: { name: 'read_file', args: { path: 'nope.ts' } } },
            { functionCall: { id: 'fc_struct', name: 'query_db', args: {} } },
            signedTextPart,
          ],
        },
        { role: 'user', parts: [errFrPart, structuredFrPart] },
      ],
    };

    const decoded = decodeGeminiContents(inner);
    expect(decoded.length).toBe(3);

    const errResult = decoded[2]!.parts[0]!;
    expect(errResult.type).toBe('tool_result');
    if (errResult.type === 'tool_result') {
      expect(errResult.isError).toBe(true);
      expect(errResult.content).toBe('ENOENT: missing');
    }

    // Unmasked round-trip preserves every part verbatim
    const encodedUnmasked = encodeGeminiContents(inner, decoded);
    const outUnmasked = encodedUnmasked.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(outUnmasked[0]!.parts[0]).toEqual(fileDataPart);
    expect(outUnmasked[1]!.parts[0]).toEqual(execCodePart);
    expect(outUnmasked[1]!.parts[1]).toEqual(execResultPart);
    expect(outUnmasked[1]!.parts[4]).toEqual(signedTextPart);
    expect(outUnmasked[2]!.parts[0]).toEqual(errFrPart);
    expect(outUnmasked[2]!.parts[1]).toEqual(structuredFrPart);

    // Masking an error functionResponse emits { error: ... } instead of { output: ... } and does not leak synthetic id
    const cloned = structuredClone(decoded);
    const clonedErr = cloned[2]!.parts[0]!;
    if (clonedErr.type === 'tool_result') {
      clonedErr.maskedObsId = 'obs_err1';
      clonedErr.content = '[ContextLoom archived obs_err1 | ERR]';
    }
    const encodedMasked = encodeGeminiContents(inner, cloned);
    const outMasked = encodedMasked.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const maskedFr = outMasked[2]!.parts[0]!.functionResponse as Record<string, unknown>;
    expect(maskedFr.id).toBeUndefined();
    expect(maskedFr.response).toEqual({ error: '[ContextLoom archived obs_err1 | ERR]', code: 404 });
  });

  it('keeps Anthropic mixed [tool_result, text("new instruction")] as role=user, protected human_intent, and preserves document blocks on mask', async () => {
    const docBlock = {
      type: 'document',
      title: 'arch.pdf',
      source: { type: 'text', media_type: 'text/plain', data: 'Architecture notes' },
    };
    const payload = {
      model: 'claude-sonnet-4-6',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'First task' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'read', input: { path: 'a.ts' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'pure tool output' }],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_2', name: 'read', input: { path: 'b.ts' } }],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_2',
              content: [{ type: 'text', text: 'tool body text' }, docBlock],
            },
            { type: 'text', text: 'Stop refactoring and fix the login crash instead' },
          ],
        },
      ],
    };

    const decoded = decodeAnthropicMessages(payload);
    // Pure tool_result user message stays role='tool'
    expect(decoded[2]!.role).toBe('tool');
    // Mixed [tool_result, text] message stays role='user' and classifies as human_intent
    expect(decoded[4]!.role).toBe('user');
    expect(classifyMessage(decoded[4]!)).toBe('human_intent');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-anth-mixed-'));
    try {
      const store = await createLoomStore(tmpDir);
      const engine = new ContextLoomEngine(store);
      const mat = engine.materialize('sess_mixed', decoded);
      expect(mat.messages[4]!.protected).toBe(true);

      // Attempting to fold the latest protected mixed message must skip it
      const foldRes = engine.fold('sess_mixed', decoded, [
        { startSeq: 4, endSeq: 5, topic: 'Should skip protected tail', summary: 'nope' },
      ]);
      expect(foldRes.committed.length).toBe(0);
      expect(foldRes.skipped.length).toBe(1);

      // Masking tool_result with document block & offloaded image preserves document block and blob path
      const mixedTr = decoded[4]!.parts[0]!;
      expect(mixedTr.type).toBe('tool_result');
      if (mixedTr.type === 'tool_result') {
        expect(mixedTr.content).toContain('[Attached document: arch.pdf, text/plain]');
        mixedTr.maskedObsId = 'obs_doc1';
        mixedTr.content = '[ContextLoom archived obs_doc1 | 1.2K tok]';
        mixedTr.images = [{ type: 'image', mimeType: 'image/png', blobRef: '/tmp/blobs/img1.png' }];
      }

      const encoded = encodeAnthropicMessages(payload, decoded);
      const outMsgs = encoded.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      expect(outMsgs[4]!.role).toBe('user');
      expect(outMsgs[4]!.content.length).toBe(2);
      const encodedTr = outMsgs[4]!.content[0]!;
      expect(encodedTr.type).toBe('tool_result');
      const trContent = encodedTr.content as Array<Record<string, unknown>>;
      expect(Array.isArray(trContent)).toBe(true);
      expect(String(trContent[0]!.text)).toContain('obs_doc1');
      expect(String(trContent[0]!.text)).toContain('/tmp/blobs/img1.png');
      expect(trContent[1]).toEqual(docBlock);
      expect(outMsgs[4]!.content[1]).toEqual({
        type: 'text',
        text: 'Stop refactoring and fix the login crash instead',
      });

      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles OpenAI Responses string input, item_reference, compaction, input_file, array function_call_output, and remote HTTPS images', () => {
    // 1. String input round-trips cleanly (never emits input: [])
    const strPayload = { model: 'gpt-6.3-astra', input: 'Explain this stack trace' };
    const decStr = decodeOpenAIResponses(strPayload);
    expect(decStr.length).toBe(1);
    expect(decStr[0]!.role).toBe('user');
    const encStr = encodeOpenAIResponses(strPayload, decStr);
    expect(encStr.input).toBe('Explain this stack trace');

    // 2. Native items + remote HTTPS image + array-typed function_call_output
    const itemRef = { type: 'item_reference', id: 'msg_prev_99' };
    const compactionItem = { type: 'compaction', id: 'cmp_1', encrypted_content: 'ENC_COMPACTION' };
    const remoteImage = { type: 'input_image', image_url: 'https://example.com/chart.png', detail: 'high' };
    const inputFile = { type: 'input_file', filename: 'spec.pdf', file_id: 'file-abc' };
    const arrayFnOut = {
      type: 'function_call_output',
      call_id: 'call_arr',
      output: [
        { type: 'input_text', text: 'Screenshot ready' },
        { type: 'input_image', image_url: 'https://example.com/shot.png' },
      ],
    };

    const richPayload = {
      model: 'gpt-6.3-astra',
      input: [
        itemRef,
        compactionItem,
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Check this chart and PDF' }, remoteImage, inputFile],
        },
        { type: 'function_call', id: 'fc_arr', call_id: 'call_arr', name: 'capture', arguments: '{}' },
        arrayFnOut,
      ],
    };

    const decRich = decodeOpenAIResponses(richPayload);
    expect(decRich[0]!.kind).toBe('platform_envelope');
    expect(decRich[1]!.kind).toBe('host_summary');

    const encRich = encodeOpenAIResponses(richPayload, decRich);
    const outItems = encRich.input as Array<Record<string, unknown>>;
    expect(outItems[0]).toEqual(itemRef);
    expect(outItems[1]).toEqual(compactionItem);
    const userContent = outItems[2]!.content as Array<Record<string, unknown>>;
    expect(userContent[1]).toEqual(remoteImage);
    expect(userContent[2]).toEqual(inputFile);
    expect(outItems[4]).toEqual(arrayFnOut);

    // Offloaded image (blobRef set, dataBase64 cleared) emits archived placeholder
    const offloaded = structuredClone(decRich);
    const imgPart = offloaded[2]!.parts[1]!;
    if (imgPart.type === 'image') {
      imgPart.blobRef = '/tmp/blobs/offloaded.png';
      imgPart.dataBase64 = undefined;
    }
    const encOff = encodeOpenAIResponses(richPayload, offloaded);
    const offUserContent = (encOff.input as Array<Record<string, unknown>>)[2]!.content as Array<Record<string, unknown>>;
    expect(offUserContent[1]).toEqual({
      type: 'input_text',
      text: '[ContextLoom archived image: /tmp/blobs/offloaded.png]',
    });
  });

  it('preserves OpenAI Chat remote HTTPS images and extracts OpenAI Chat usage accurately', () => {
    const remoteImgBlock = {
      type: 'image_url',
      image_url: { url: 'https://example.com/photo.jpg', detail: 'high' },
    };
    const chatPayload = {
      model: 'gpt-6.2-sol',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'What is in this photo?' }, remoteImgBlock],
        },
      ],
    };

    const dec = decodeOpenAIChat(chatPayload);
    const enc = encodeOpenAIChat(chatPayload, dec);
    const content = ((enc.messages as Array<Record<string, unknown>>)[0]!.content) as Array<Record<string, unknown>>;
    expect(content[1]).toEqual(remoteImgBlock);

    // Offloaded image emits archived notice only when blobRef is set
    const cloned = structuredClone(dec);
    const img = cloned[0]!.parts[1]!;
    if (img.type === 'image') {
      img.blobRef = '/tmp/blobs/chat.png';
      img.dataBase64 = undefined;
    }
    const encOff = encodeOpenAIChat(chatPayload, cloned);
    const offContent = ((encOff.messages as Array<Record<string, unknown>>)[0]!.content) as Array<Record<string, unknown>>;
    expect(offContent[1]).toEqual({ type: 'text', text: '[ContextLoom archived image: /tmp/blobs/chat.png]' });

    // extractUsageOpenAIChat
    expect(
      extractUsageOpenAIChat({
        usage: {
          prompt_tokens: 10000,
          prompt_tokens_details: { cached_tokens: 7500 },
          completion_tokens: 320,
        },
      }),
    ).toEqual({ inputTokens: 2500, cachedTokens: 7500, outputTokens: 320 });

    expect(
      extractUsageOpenAIChat({
        usage: {
          prompt_tokens: 4000,
          cached_tokens: 1000,
          completion_tokens: 100,
        },
      }),
    ).toEqual({ inputTokens: 3000, cachedTokens: 1000, outputTokens: 100 });

    expect(extractUsageOpenAIChat({ choices: [] })).toBeUndefined();
    expect(extractUsageOpenAIChat({ usage: {} })).toBeUndefined();
  });

  it('preserves Pi bashExecution, compactionSummary, branchSummary, and multi-part toolResult [text A, image, text B] order', () => {
    const bashMsg = {
      role: 'bashExecution',
      command: 'npm test',
      output: 'All 50 tests passed cleanly',
      exitCode: 0,
      timestamp: 1700000010000,
    };
    const compMsg = {
      role: 'compactionSummary',
      summary: 'Earlier work refactored the order pricing pipeline.',
      tokensBefore: 42000,
      timestamp: 1700000011000,
    };
    const branchMsg = {
      role: 'branchSummary',
      summary: 'Branched from fix/tax-calc after verifying unit tests.',
      fromId: 'entry_99',
      timestamp: 1700000012000,
    };
    const multiPartToolResult = {
      role: 'toolResult',
      toolCallId: 'tc_multi',
      toolName: 'screenshot',
      content: [
        { type: 'text', text: 'Before screenshot caption' },
        { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
        { type: 'text', text: 'After screenshot notes' },
      ],
      isError: false,
      timestamp: 1700000013000,
    };

    const decoded = decodePiMessages([bashMsg, compMsg, branchMsg, multiPartToolResult]);

    // Real text decoded for accurate token estimation & non-human_intent kinds
    expect(decoded[0]!.kind).toBe('platform_envelope');
    expect(estimateMessageTokens(decoded[0]!)).toBeGreaterThan(10);
    expect(decoded[1]!.kind).toBe('host_summary');
    expect(estimateMessageTokens(decoded[1]!)).toBeGreaterThan(10);
    expect(decoded[2]!.kind).toBe('host_summary');

    // Re-encode preserves Pi special roles and [text A, image, text B] exact ordering verbatim
    const encoded = encodePiMessages(decoded);
    expect(encoded[0]).toEqual(bashMsg);
    expect(encoded[1]).toEqual(compMsg);
    expect(encoded[2]).toEqual(branchMsg);
    expect(encoded[3]).toEqual(multiPartToolResult);
    expect((encoded[3]!.content as Array<Record<string, unknown>>).map((c) => c.type)).toEqual([
      'text',
      'image',
      'text',
    ]);
  });

  it('preserves Gemini functionResponse.parts and extra response fields when output is masked (P1-07)', () => {
    const payload = {
      contents: [
        { role: 'user', parts: [{ text: 'Fetch chart report' }] },
        { role: 'model', parts: [{ functionCall: { id: 'fc_1', name: 'fetch_report', args: {} } }] },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc_1',
                name: 'fetch_report',
                response: { output: 'very long report body...', status: 'partial', code: 206 },
                parts: [{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } }],
              },
            },
          ],
        },
      ],
    };

    const decoded = decodeGeminiContents(payload);
    const tr = decoded[2]!.parts[0]!;
    expect(tr.type).toBe('tool_result');
    if (tr.type === 'tool_result') {
      tr.maskedObsId = 'obs_gem_extra';
      tr.content = '[ContextLoom archived obs_gem_extra | 2.0K tok]';
    }

    const encoded = encodeGeminiContents(payload, decoded);
    const outFr = (
      (encoded.contents as Array<{ parts: Array<{ functionResponse: Record<string, unknown> }> }>)[2]!.parts[0]!
        .functionResponse
    );
    expect(outFr.id).toBe('fc_1');
    expect(outFr.parts).toEqual([{ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0xLjQ=' } }]);
    expect(outFr.response).toEqual({
      output: '[ContextLoom archived obs_gem_extra | 2.0K tok]',
      status: 'partial',
      code: 206,
    });
  });
});
