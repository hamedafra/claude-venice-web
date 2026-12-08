import test from 'node:test'
import assert from 'node:assert/strict'
import { collectPlainChatStream, collectStream, hasRepetitionLoop } from '../src/lib/server.mjs'
import {
  DROPPED_NATIVE_REMINDER,
  EMPTY_MARKER,
  NATIVE_CALL_REMINDER,
  countTokens,
  dedupeCalls,
  isCompactionNoToolsRequest,
  parseNativeCalls,
  preferAnswer,
  serializeToolsForPrompt,
  serverLoopMessage,
  shouldRetry,
  toPlainChatRequest,
  toVeniceRequest,
  stripToolMarkup,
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

test('collectStream reads a loop to the end when stopping is off (last retry)', async () => {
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
  assert.equal(huge.request.modelId, 'deepseek-v4-1-flash')
})

test('countTokens accounts for non-ASCII (Persian) characters realistically', () => {
  const en = countTokens('hello world '.repeat(100))
  const fa = countTokens('سلام دنیای من '.repeat(100))
  assert.ok(en > 300 && en < 450, `unexpected English token estimate: ${en}`)
  assert.ok(fa > en * 2, `expected Persian estimate (${fa}) to be much higher than English (${en})`)
})
