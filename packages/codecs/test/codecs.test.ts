import { describe, expect, it } from 'vitest';
import { getLoomToolSchemas, sanitizeProtocol } from '@context-loom/core';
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
    expect((withTools.tools as unknown[]).length).toBe(6);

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
    expect(decls.length).toBe(6);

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
    expect((withTools.tools as unknown[]).length).toBe(6);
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
});
