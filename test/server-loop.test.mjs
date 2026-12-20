import test from 'node:test'
import { MODELS } from '../src/lib/models.mjs'
import assert from 'node:assert/strict'
import { collectPlainChatStream, collectStream, hasRepetitionLoop, openaiChunks, sendChatOnce } from '../src/lib/server.mjs'
import {
  DROPPED_NATIVE_REMINDER,
  EMPTY_MARKER,
  NATIVE_CALL_REMINDER,
  countTokens,
  dedupeCalls,
  isCompactionNoToolsRequest,
  parseAdHocToolReply,
  parseNativeCalls,
  preferAnswer,
  serializeToolsForPrompt,
  serverLoopMessage,
  shouldRetry,
  toPlainChatRequest,
  toVeniceRequest,
  stripToolMarkup,
  withAdHocToolGuard,
  withRetryReminder,
} from '../src/lib/emulate.mjs'

const sse = (events, { close = true } = {}) => {
  const text = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      // an open stream is what a live upstream looks like; only then does cancel() reach it
      if (close) controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return { body, wasCancelled: () => cancelled }
}

// one Venice agent step: a tool_call_generation item, with the native call it detected
const step = (n, name = 'bash') => [
  { type: 'response.output_item.added', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}` } },
  { type: 'veniceai:tool_call_generation.in_progress', item_id: `tcg_agent-node:llm:${n}`, detected_tools: [{ type: 'Unrecognized', name }] },
  { type: 'response.output_item.done', output_index: n, item: { type: 'veniceai:tool_call_generation', id: `tcg_agent-node:llm:${n}`, status: 'completed' } },
]
const message = (index, text) => [
  { type: 'response.output_item.added', output_index: index, item: { type: 'message' } },
  { type: 'response.output_text.delta', output_index: index, delta: text },
  { type: 'response.completed' },
]

async function drain(generator) {
  for (;;) {
    const { value, done } = await generator.next()
    if (done) return value
  }
}

const mapping = { emulatedTools: true, request: { modelId: 'm' } }
const chunk = (delta) => ({ delta })

test('collectStream stops a Venice tool loop past three steps', async () => {
  const events = [...step(0), ...step(1), ...step(2), ...step(3), ...step(4), ...message(5, 'gave up')]
  const { body, wasCancelled } = sse(events, { close: false })
  const state = await drain(collectStream(body, mapping, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 4)
  assert.deepEqual([...state.nativeTools], ['bash'])
  assert.equal(state.text, '')
  assert.equal(wasCancelled(), true)
})

test('collectStream stops immediately on step 1 for any Unrecognized native call with client tools and drops buffered reasoning', async () => {
  const reasoningEvents = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'Hmm, tools not found' },
  ]
  const events = [...reasoningEvents, ...step(1, 'bash'), ...message(2, 'Task tools not available')]
  const { body, wasCancelled } = sse(events, { close: false })
  const withTools = { ...mapping, toolNames: new Set(['TaskCreate', 'Write', 'mcp__workspace__bash']) }
  const yielded = []
  const gen = collectStream(body, withTools, chunk, { stopServerLoop: true, bufferReasoning: true })
  let cur
  while (!(cur = await gen.next()).done) yielded.push(cur.value)
  const state = cur.value
  assert.equal(state.serverLoop, true)
  assert.equal(state.steps.size, 1)
  assert.deepEqual([...state.nativeTools], ['bash'])
  assert.equal(state.text, '')
  assert.deepEqual(yielded, [])
  assert.deepEqual(state.chunks, [])
  assert.equal(wasCancelled(), true)
})

test('collectStream keeps buffered reasoning in state.chunks when no server loop occurs', async () => {
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'plan step' },
    ...message(1, '{"content":"ok","status":"done","tool_calls":[]}'),
  ]
  const yielded = []
  const gen = collectStream(sse(events).body, mapping, chunk, { stopServerLoop: true, bufferReasoning: true })
  let cur
  while (!(cur = await gen.next()).done) yielded.push(cur.value)
  assert.deepEqual(yielded, [])
  assert.deepEqual(cur.value.chunks, [{ delta: { reasoning_content: 'plan step' } }])
  assert.equal(cur.value.serverLoop, false)
})

test('collectStream lets a short recovery through', async () => {
  const events = [...step(0), ...step(1), ...message(2, '{"content":"","status":"continue","tool_calls":[]}')]
  const state = await drain(collectStream(sse(events).body, mapping, chunk, { stopServerLoop: true }))
  assert.equal(state.serverLoop, false)
  assert.equal(state.terminal, true)
  assert.match(state.text, /status/)
})

test('collectStream reads a loop to the end when stopping is off', async () => {
  const events = [...step(0), ...step(1), ...step(2), ...step(3), ...step(4), ...message(5, 'gave up')]
  const state = await drain(collectStream(sse(events).body, mapping, chunk, { stopServerLoop: false }))
  assert.equal(state.serverLoop, false)
  assert.equal(state.text, 'gave up')
})

test('shouldRetry: a stopped Venice loop is retried with the native-call reminder', () => {
  assert.deepEqual(shouldRetry({ message: serverLoopMessage(), lastRole: 'tool' }), {
    retry: true,
    reason: 'venice tool loop',
    reminder: NATIVE_CALL_REMINDER,
  })
})

test('preferAnswer: any real reply beats a stopped loop', () => {
  const answer = { content: 'Toplam 20', tool_calls: null, sawEnvelope: true }
  assert.equal(preferAnswer(answer, serverLoopMessage()), true)
  assert.equal(preferAnswer(serverLoopMessage(), answer), false)
})

const ndjson = (lines) =>
  new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'))
      controller.close()
    },
  })

test('collectPlainChatStream parses NDJSON reasoning, content, and servingModelId', async () => {
  const body = ndjson([
    { kind: 'meta', servingModelId: 'zai-org-glm-5.2', servingModelName: 'GLM 5.2' },
    { kind: 'content', content: '', reasoning_content: 'thinking...' },
    { kind: 'content', content: '{"content":"ok","status":"done","tool_calls":[]}', reasoning_content: '' },
  ])
  const yielded = []
  const gen = collectPlainChatStream(body, mapping, chunk)
  let step
  while (!(step = await gen.next()).done) yielded.push(step.value)
  assert.equal(step.value.terminal, true)
  assert.equal(step.value.servingModelId, 'zai-org-glm-5.2')
  assert.equal(step.value.reasoning, 'thinking...')
  assert.equal(step.value.text, '{"content":"ok","status":"done","tool_calls":[]}')
  assert.equal(step.value.serverLoop, false)
  assert.deepEqual(yielded, [{ delta: { reasoning_content: 'thinking...' } }])

  // Suppressing reasoning on retries (`() => null`) must not yield null chunks
  const silentYielded = []
  const gen2 = collectPlainChatStream(
    ndjson([{ kind: 'content', content: '', reasoning_content: 'retry thought' }]),
    mapping,
    () => null,
  )
  let step2
  while (!(step2 = await gen2.next()).done) silentYielded.push(step2.value)
  assert.deepEqual(silentYielded, [])
})

test('toPlainChatRequest disables Venice system prompt and merges consecutive same-role messages', () => {
  const req = toPlainChatRequest(
    {
      modelId: 'z-ai-glm-5-3-flash',
      systemPrompt: { instructions: 'sys' },
      messages: [
        { role: 'user', content: [{ type: 'output_text', text: 'hello' }] },
        { role: 'user', content: [{ type: 'output_text', text: '(format reminder) reply JSON' }] },
      ],
      reasoningMode: 'adaptive',
    },
    { userId: 'u_1', temperature: 0.2 },
  )
  assert.equal(req.modelId, 'z-ai-glm-5-3-flash')
  assert.equal(req.includeVeniceSystemPrompt, false)
  assert.equal(req.webEnabled, false)
  assert.equal(req.reasoning, true)
  assert.equal(req.temperature, 0.2)
  assert.equal(req.systemPrompt, 'sys')
  assert.deepEqual(req.prompt, [{ role: 'user', content: 'hello\n\n(format reminder) reply JSON' }])
})

test('parseNativeCalls extracts XML <tool_call> blocks', () => {
  const calls = parseNativeCalls('<tool_call>\n{"name":"shell","arguments":{"command":"ls"}}\n</tool_call>')
  assert.deepEqual(calls, [{ name: 'shell', arguments: { command: 'ls' } }])
})

test('shouldRetry skips redundant user-turn retry on credit models when status is done', () => {
  const msg = { content: 'Done answer', status: 'done', tool_calls: null, sawEnvelope: true }
  assert.equal(shouldRetry({ message: msg, lastRole: 'user', credit: false }).retry, true)
  assert.equal(shouldRetry({ message: msg, lastRole: 'user', credit: true }).retry, false)
})

test('shouldRetry disables reasoning and uses dropped-native reminder on reasoning-only empty reply', () => {
  const decision = shouldRetry({
    message: { content: '', tool_calls: null, sawEnvelope: false, droppedNativeCall: true },
    lastRole: 'tool',
  })
  assert.equal(decision.retry, true)
  assert.equal(decision.disableReasoning, true)
  assert.equal(decision.reminder, DROPPED_NATIVE_REMINDER)
})

test('toVeniceRequest drops bare "(empty reply)" assistant placeholders from history', () => {
  const mapped = toVeniceRequest({
    model: 'deepseek-v4-1-flash',
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: EMPTY_MARKER },
      { role: 'user', content: 'second' },
    ],
  })
  const roles = mapped.request.messages.map((m) => m.role)
  assert.deepEqual(roles, ['user', 'user'])
})

test('dedupeCalls collapses repeated AskUserQuestion calls to one and drops exact duplicates', () => {
  const calls = [
    { id: '1', type: 'function', function: { name: 'AskUserQuestion', arguments: '{"q":"v1"}' } },
    { id: '2', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
    { id: '3', type: 'function', function: { name: 'Read', arguments: '{"path":"a"}' } },
    { id: '4', type: 'function', function: { name: 'AskUserQuestion', arguments: '{"q":"v2"}' } },
    { id: '5', type: 'function', function: { name: 'AskUserQuestion', arguments: '{"q":"v3"}' } },
  ]
  const out = dedupeCalls(calls)
  assert.equal(out.length, 2)
  assert.equal(out[0].function.name, 'Read')
  assert.equal(out[1].function.name, 'AskUserQuestion')
  assert.equal(out[1].function.arguments, '{"q":"v3"}')
})

test('serializeToolsForPrompt compacts huge tool lists while preserving schema fields', () => {
  const hugeTools = Array.from({ length: 30 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `Tool ${i} does something. ` + 'Very long boilerplate docs. '.repeat(40),
      parameters: {
        type: 'object',
        properties: {
          arg1: { type: 'string', description: 'Verbose parameter description. '.repeat(20) },
          mode: { type: 'string', enum: ['fast', 'full'] },
        },
        required: ['arg1'],
      },
    },
  }))
  const raw = JSON.stringify(hugeTools.map((t) => t.function))
  const compact = serializeToolsForPrompt(hugeTools)
  assert.ok(compact.length < raw.length / 4, `expected >4x reduction: ${compact.length} vs ${raw.length}`)
  const parsed = JSON.parse(compact)
  assert.equal(parsed.length, 30)
  assert.equal(parsed[0].name, 'tool_0')
  assert.deepEqual(parsed[0].parameters.required, ['arg1'])
  assert.deepEqual(parsed[0].parameters.properties.mode.enum, ['fast', 'full'])
})

test('stripToolMarkup removes Venice <system_warning> blocks and stray </think> tags', () => {
  const dirty = 'در حال نوشتن\n<system_warning>Malformed tool call: bad JSON</system_warning>\n</think>\nتمام شد'
  assert.equal(stripToolMarkup(dirty), 'در حال نوشتن\n\nتمام شد')
})

test('collectStream stops runaway reasoning on buffered ad-hoc tool streams', async () => {
  const events = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'a'.repeat(50) },
    { type: 'response.output_text.delta', output_index: 0, delta: 'b'.repeat(60) },
    ...message(1, '{"content":"late","status":"done","tool_calls":[]}'),
  ]
  const { body, wasCancelled } = sse(events, { close: false })
  const state = await drain(
    collectStream(body, mapping, chunk, { stopServerLoop: true, bufferReasoning: true, maxReasoningChars: 100 }),
  )
  assert.equal(state.serverLoop, true)
  assert.equal(state.runawayReasoning, true)
  assert.deepEqual(state.chunks, [])
  assert.equal(wasCancelled(), true)
})

test('collectStream stops a silent buffered ad-hoc stream at maxReasoningMs and cancels upstream', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      // Emit 1 reasoning char then hang silently forever (the L465 / L396 pattern).
      const init =
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } })}\n\n` +
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'x' })}\n\n`
      controller.enqueue(new TextEncoder().encode(init))
    },
    cancel() {
      cancelled = true
    },
  })
  const started = Date.now()
  const state = await drain(
    collectStream(body, mapping, chunk, {
      stopServerLoop: true,
      bufferReasoning: true,
      maxReasoningMs: 60,
      idleTimeoutMs: 500,
      maxStreamMs: 1000,
    }),
  )
  assert.ok(Date.now() - started < 400, 'should abort promptly at maxReasoningMs')
  assert.equal(state.serverLoop, true)
  assert.equal(state.runawayReasoning, true)
  assert.equal(state.stalled, true)
  assert.deepEqual(state.chunks, [])
  assert.equal(cancelled, true)
})

test('collectStream stops a keepalive-only buffered stream that produces no answer text', async () => {
  let cancelled = false
  let timer = null
  const body = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder()
      timer = setInterval(() => {
        try {
          controller.enqueue(enc.encode(': keepalive\n\n'))
        } catch {
          clearInterval(timer)
        }
      }, 15)
    },
    cancel() {
      cancelled = true
      if (timer) clearInterval(timer)
    },
  })
  const state = await drain(
    collectStream(body, mapping, chunk, {
      stopServerLoop: true,
      bufferReasoning: true,
      maxReasoningMs: 60,
      idleTimeoutMs: 500,
      maxStreamMs: 1000,
    }),
  )
  assert.equal(state.serverLoop, true)
  assert.equal(state.runawayReasoning, true)
  assert.equal(state.stalled, true)
  assert.equal(cancelled, true)
})

test('collectStream stops a stream that stalls mid-text or exceeds maxTextChars', async () => {
  let cancelled1 = false
  const stalledBody = new ReadableStream({
    start(controller) {
      const msg =
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } })}\n\n` +
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: '{"content":"half' })}\n\n`
      controller.enqueue(new TextEncoder().encode(msg))
    },
    cancel() {
      cancelled1 = true
    },
  })
  const s1 = await drain(
    collectStream(stalledBody, mapping, chunk, {
      stopServerLoop: true,
      bufferReasoning: true,
      maxReasoningMs: 500,
      idleTimeoutMs: 60,
      maxStreamMs: 1000,
    }),
  )
  assert.equal(s1.stalled, true)
  assert.equal(s1.terminal, false)
  assert.equal(cancelled1, true)

  const { body: hugeBody, wasCancelled } = sse(
    [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'z'.repeat(120) },
    ],
    { close: false },
  )
  const s2 = await drain(
    collectStream(hugeBody, mapping, chunk, {
      stopServerLoop: true,
      maxTextChars: 100,
    }),
  )
  assert.equal(s2.stalled, true)
  assert.equal(s2.terminal, false)
  assert.match(s2.stalledReason, /exceeded 100 chars/)
  assert.equal(wasCancelled(), true)
})

test('collectPlainChatStream stops a silent NDJSON stream on idle timeout and cancels upstream', async () => {
  let cancelled = false
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ kind: 'meta', servingModelId: 'm' })}\n`))
    },
    cancel() {
      cancelled = true
    },
  })
  const state = await drain(collectPlainChatStream(body, mapping, chunk, { idleTimeoutMs: 60 }))
  assert.equal(state.stalled, true)
  assert.equal(state.terminal, false)
  assert.equal(cancelled, true)
})

test('hasRepetitionLoop catches repeated loops and ignores legitimate code/prose', () => {
  assert.equal(hasRepetitionLoop('const x = 1;\n'.repeat(30)), true)
  assert.equal(hasRepetitionLoop('x'.repeat(450)), true)
  assert.equal(hasRepetitionLoop('    '.repeat(40) + 'return ok;'), false)
  assert.equal(
    hasRepetitionLoop('Step 1: inspect the binary.\nStep 2: check key derivation.\nStep 3: verify AES-CTR output.\n'.repeat(3)),
    false,
  )
})

test('collectStream allows long active thinking without cutting off, and stops true repetition loops', async () => {
  // Active thinking that emits steady deltas over >80ms must NOT be cut off by default
  const chunks = Array.from({ length: 5 }, (_, i) => `Thinking carefully about step ${i + 1} of key derivation. `)
  const activeBody = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder()
      controller.enqueue(
        enc.encode(
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning' } })}\n\n`,
        ),
      )
      for (const text of chunks) {
        await new Promise((r) => setTimeout(r, 15))
        controller.enqueue(
          enc.encode(
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: text })}\n\n`,
          ),
        )
      }
      for (const ev of message(1, '{"content":"solved","status":"done","tool_calls":[]}')) {
        controller.enqueue(enc.encode(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`))
      }
      controller.close()
    },
  })
  const okState = await drain(
    collectStream(activeBody, mapping, chunk, {
      stopServerLoop: true,
      bufferReasoning: true,
      idleTimeoutMs: 200,
    }),
  )
  assert.equal(okState.stalled, false)
  assert.equal(okState.serverLoop, false)
  assert.equal(okState.terminal, true)
  assert.match(okState.text, /solved/)

  // True repetition loop in output text MUST stop early and cancel upstream
  const { body: loopBody, wasCancelled } = sse(
    [
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'repeat-phrase-12345 '.repeat(35) },
    ],
    { close: false },
  )
  const loopState = await drain(collectStream(loopBody, mapping, chunk, { stopServerLoop: true }))
  assert.equal(loopState.stalled, true)
  assert.equal(loopState.terminal, false)
  assert.match(loopState.stalledReason, /repetition loop/)
  assert.equal(wasCancelled(), true)
})

test('toVeniceRequest strips tools on /compact summarization requests and upgrades overflowing 524K chats to 1M model', () => {
  const compactPrompt =
    'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nYour task is to create a detailed summary of the conversation inside <summary>...</summary>.'
  const tools = [{ type: 'function', function: { name: 'Bash', description: 'run', parameters: { type: 'object' } } }]

  const small = toVeniceRequest({
    model: 'deepseek-v4-1-flash-uncensored',
    tools,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: compactPrompt },
    ],
  })
  assert.equal(isCompactionNoToolsRequest({ messages: [{ role: 'user', content: compactPrompt }] }), true)
  assert.equal(small.compaction, true)
  assert.equal(small.emulatedTools, false)
  assert.equal(small.toolNames.size, 0)
  assert.equal(small.request.modelId, 'deepseek-v4-1-flash-uncensored')

  // Overflowing 524K chat (>80% of 524,288) automatically routes compaction to 1M deepseek-v4-1-flash
  const huge = toVeniceRequest({
    model: 'deepseek-v4-1-flash-uncensored',
    tools,
    messages: [
      { role: 'user', content: 'سلام دنیا '.repeat(60_000) },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: compactPrompt },
    ],
  })
  assert.equal(huge.compaction, true)
  assert.equal(huge.emulatedTools, false)
  assert.equal(MODELS[huge.request.modelId].adHocId, 'deepseek-v4-1-flash')
  assert.ok(MODELS[huge.request.modelId].context >= 1_000_000)
})

test('countTokens accounts for non-ASCII (Persian) characters realistically', () => {
  const en = countTokens('hello world '.repeat(100))
  const fa = countTokens('سلام دنیای من '.repeat(100))
  assert.ok(en > 300 && en < 450, `unexpected English token estimate: ${en}`)
  assert.ok(fa > en * 2, `expected Persian estimate (${fa}) to be much higher than English (${en})`)
})

const toolBody = {
  model: 'deepseek-v4-1-flash',
  messages: [{ role: 'user', content: 'check' }],
  tools: [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object', required: ['command'] } } }],
}
const toolStream = (events, send, signal) =>
  openaiChunks(toolBody, toVeniceRequest(toolBody), sse(events).body, signal, { send })
const toolReply = (args) => message(0, JSON.stringify({
  content: '', status: 'continue', tool_calls: [{ name: 'Bash', arguments: args }],
}))
const agentReply = (events) => ({ mode: 'agent', response: { ok: true, body: sse(events).body } })

test('a late Unrecognized detection on .done is retried and only the repaired call is forwarded', async () => {
  const events = [
    { type: 'veniceai:tool_call_generation.done', detected_tools: [{ type: 'Unrecognized', name: 'Bash' }] },
    ...toolReply({ command: 'stale' }),
  ]
  const output = await Array.fromAsync(toolStream(events, async (request) => {
    assert.equal(request.reasoningMode, 'disabled')
    return agentReply(toolReply({ command: 'fixed' }))
  }))
  const calls = output.flatMap((part) => part.choices[0].delta.tool_calls ?? [])
  assert.deepEqual(calls.map((call) => JSON.parse(call.function.arguments)), [{ command: 'fixed' }])
})

test('repeated native calls fail explicitly without leaking partial text or emitting a successful stop', async () => {
  const events = [{ type: 'response.output_text.delta', delta: 'partial' }, ...step(1, 'Bash')]
  let retries = 0
  const stream = toolStream(events, async () => {
    retries++
    return agentReply(events)
  })
  await assert.rejects(async () => {
    for await (const part of stream) {
      assert.equal(part.choices[0].finish_reason, null)
      assert.equal(part.choices[0].delta.content, '')
    }
  }, /native tool call/)
  assert.equal(retries, 3)
})

test('a missing required field after retries cannot reach a client as a tool call', async () => {
  const invalid = toolReply({})
  await assert.rejects(Array.fromAsync(toolStream(invalid, async () => agentReply(invalid))), /invalid tool call/)
})

test('a disconnected client cancels the retry instead of generating an empty reply', async () => {
  const controller = new AbortController()
  const stream = toolStream(step(0), async () => {
    controller.abort()
    throw controller.signal.reason
  }, controller.signal)
  await assert.rejects(Array.fromAsync(stream), { name: 'AbortError' })
})

test('a failed HTTP retry releases the response body and cannot turn a stopped loop into success', async () => {
  const { body, wasCancelled } = sse([], { close: false })
  const stream = toolStream(step(0), async () => ({ mode: 'agent', response: { ok: false, status: 503, body } }))
  await assert.rejects(Array.fromAsync(stream), /native tool call/)
  assert.equal(wasCancelled(), true)
})

test('an invalid batch can still be repaired by a later retry', async () => {
  const invalid = toolReply({})
  let attempts = 0
  const stream = toolStream(invalid, async () => agentReply(++attempts === 1 ? invalid : toolReply({ command: 'fixed' })))
  const parts = await Array.fromAsync(stream)
  const calls = parts.flatMap((part) => part.choices[0].delta.tool_calls ?? [])
  assert.equal(attempts, 2)
  assert.deepEqual(calls.map((call) => JSON.parse(call.function.arguments)), [{ command: 'fixed' }])
  assert.equal(parts.at(-1).choices[0].finish_reason, 'tool_calls')
})

test('DeepSeek reasoning turns carry the JSON example on the first attempt without changing effort', () => {
  for (const [effort, expected] of [['high', 'enabled'], ['medium', 'adaptive'], ['none', 'disabled']]) {
    const { request } = toVeniceRequest({ ...toolBody, reasoning_effort: effort })
    const payload = withAdHocToolGuard(request)
    const reminder = payload.messages.at(-1).content[0].text
    assert.equal(payload.reasoningMode, expected)
    assert.equal(reminder.includes('{"content":"","status":"continue","client_actions":['), expected !== 'disabled')
    assert.doesNotMatch(request.messages.at(-1).content[0].text, /client_actions/)
  }
  const other = toVeniceRequest({ ...toolBody, model: 'z-ai-glm-5-3-flash', reasoning_effort: 'high' })
  assert.doesNotMatch(withAdHocToolGuard(other.request).messages.at(-1).content[0].text, /Start your answer/)
})

test('DeepSeek only describes client-side Glob when its schema and tool choice allow it', () => {
  const parameters = { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] }
  const glob = { type: 'function', function: { name: 'Glob', parameters } }
  const body = { ...toolBody, reasoning_effort: 'high', tools: [...toolBody.tools, glob] }
  const hint = /"operation":"Glob","input":\{"pattern":"<pattern>"\}/
  const reminder = (options = {}) => {
    const { request } = toVeniceRequest({ ...body, ...options })
    assert.doesNotMatch(request.messages.at(-1).content[0].text, hint)
    return withAdHocToolGuard(request).messages.at(-1).content[0].text
  }
  assert.match(reminder(), hint)
  assert.match(reminder({ reasoning_effort: 'medium', tool_choice: 'required' }), hint)
  assert.match(reminder({ tool_choice: { type: 'function', function: { name: 'Glob' } } }), hint)
  assert.doesNotMatch(reminder({ tool_choice: { type: 'function', function: { name: 'Bash' } } }), hint)
  assert.doesNotMatch(reminder({ tools: toolBody.tools }), hint)
  assert.doesNotMatch(reminder({ tools: [{ type: 'function', function: { name: 'Glob', parameters: {} } }] }), hint)
  assert.doesNotMatch(reminder({ model: 'z-ai-glm-5-3-flash' }), hint)
  assert.doesNotMatch(reminder({ reasoning_effort: 'none' }), hint)
  assert.doesNotMatch(reminder({ tool_choice: 'none' }), hint)
})

test('a short agent request reformats only proxy-generated history and reminders', async () => {
  const input = { command: 'echo "tool_calls"' }
  const user = '(format reminder) "tool_calls" is user text'
  const { request } = toVeniceRequest({
    ...toolBody,
    messages: [
      { role: 'system', content: 'a\0b' },
      { role: 'user', content: user },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'one', type: 'function', function: { name: 'Bash', arguments: JSON.stringify(input) } },
      ] },
      { role: 'tool', tool_call_id: 'one', content: 'tool_calls' },
    ],
  })
  const retry = withRetryReminder(request, NATIVE_CALL_REMINDER)
  const sent = []
  await sendChatOnce(retry, { emulatedTools: true }, {
    sessionForChat: async () => ({}),
    send: async payload => {
      sent.push(payload)
      return new Response('')
    },
  })
  assert.equal(sent.length, 1)
  const [agent] = sent
  assert.match(retry.systemPrompt.instructions, /"tool_calls"/)
  assert.match(agent.systemPrompt.instructions, /a b/)
  assert.match(agent.systemPrompt.instructions, /"client_actions"/)
  assert.doesNotMatch(agent.systemPrompt.instructions, /tool_calls|Tool not found/)
  const texts = agent.messages.map(m => m.content[0].text)
  assert.equal(texts[0], user)
  assert.deepEqual(JSON.parse(texts[1]).client_actions, [{ id: 'one', operation: 'Bash', input }])
  assert.equal(JSON.parse(texts[2]).tool_result.content, 'tool_calls')
  for (const reminder of texts.slice(-2)) {
    assert.match(reminder, /client_actions/)
    assert.doesNotMatch(reminder, /tool_calls|Tool not found/)
  }
  assert.equal(JSON.parse(request.messages[1].content[0].text).tool_calls[0].name, 'Bash')
})

const action = { operation: 'Bash', input: { command: 'pwd' } }
const actions = (...items) => JSON.stringify({ content: '', status: 'continue', client_actions: items })

test('nested detection and structured tool errors recover only the regenerated arguments', async () => {
  for (const event of [
    { type: 'response.output_item.done', item: { type: 'veniceai:tool_call_generation',
      detected_tools: [{ type: 'Unrecognized', name: 'Bash' }] } },
    { type: 'response.failed', response: { error: { code: 'tool_not_found' } } },
    { type: 'error', message: 'Tool not found: Bash' },
    { type: 'veniceai:tool_call_generation.done', detected_tools: [{ type: 'Unrecognized' }] },
  ]) {
    const initial = [{ type: 'response.output_text.delta', delta: 'partial' }, event]
    const parts = await Array.fromAsync(toolStream(initial, async request => {
      assert.equal(request.reasoningMode, 'disabled')
      const reminder = withAdHocToolGuard(request).messages.at(-1).content[0].text
      if (event.item) assert.match(reminder, /"Bash"/)
      assert.match(reminder, /client_actions/)
      return agentReply(message(1, actions(action)))
    }))
    const calls = parts.flatMap(part => part.choices[0].delta.tool_calls ?? [])
    assert.deepEqual(calls.map(call => call.function), [{ name: 'Bash', arguments: '{"command":"pwd"}' }])
    assert.equal(parts.at(-1).choices[0].finish_reason, 'tool_calls')
  }
})

test('incomplete, mixed or quoted action batches never execute a subset', async () => {
  for (const text of [
    actions(action).slice(0, -2),
    actions(action, { operation: 'Bash' }),
    actions(action).replace('continue', 'done'),
    actions(action).replace('"content"', '"tool_calls":[],"content"'),
    'Example: ' + actions(action),
  ]) {
    const parsed = parseAdHocToolReply(text)
    assert.equal(parsed.tool_calls, null)
    assert.equal(parsed.brokenEnvelope, true)
  }
  const invalid = message(0, actions(action, { operation: 'Bash', input: {} }))
  await assert.rejects(Array.fromAsync(toolStream(invalid, async () => agentReply(invalid))), /invalid tool call/)
})

test('an ordinary answer discussing Tool not found is preserved', () => {
  const text = JSON.stringify({ content: 'Tool not found', status: 'done', client_actions: [] })
  const parsed = parseAdHocToolReply(text)
  assert.equal(parsed.content, 'Tool not found')
  assert.equal(parsed.tool_calls, null)
  assert.equal(parsed.status, 'done')
})
