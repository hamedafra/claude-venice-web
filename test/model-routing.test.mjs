import test from 'node:test'
import assert from 'node:assert/strict'
import { MODELS, DEFAULT_MODEL } from '../src/lib/models.mjs'
import { matchAgentModels, plainModelId } from '../src/lib/model-routing.mjs'
import { anthropicModelList, resolveAnthropicModel, toAnthropicModelId } from '../src/lib/anthropic.mjs'
import { buildJudgeRequest, toVeniceRequest, withRetryReminder } from '../src/lib/emulate.mjs'
import { sendChatOnce } from '../src/lib/server.mjs'
import { CHAT_PATH, INFERENCE_PATH } from '../src/lib/venice.mjs'

const agent = 'deepseek-v4-1-flash'
const plain = plainModelId(agent)
const model = (id, friendly_name, usesCredits = false) => ({ id, friendly_name, usesCredits })

test('merge the two model lists by ID or unique exact name, ignoring Auto and unrelated options', () => {
  const name = 'DeepSeek V4.1 Flash (1214)'
  const models = [model(agent + '-1214', name), model('same', 'Other'), model('paid', 'Paid', true)]
  const { matches, skipped } = matchAgentModels(models, [
    { id: 'default', name: 'Auto' },
    { id: agent, name },
    { id: 'same', name: 'New label' },
    { id: 'paid', name: 'Paid', pricing: { inputPricePerMToken: 1 } },
    { id: 'unknown', name: 'Other (v2)' },
  ])
  assert.equal(matches.get(agent + '-1214'), agent)
  assert.equal(matches.get('same'), 'same')
  assert.equal(matches.get('paid'), 'paid')
  assert.equal(matches.size, 3)
  assert.deepEqual(skipped, ['unknown'])
})

test('skip ambiguous labels and paid aliases of free models without guessing', () => {
  const models = [model('a', 'Twin'), model('b', 'Twin'), model('c', 'Free')]
  const { matches, skipped } = matchAgentModels(models, [
    { id: 'a', name: 'Twin' }, { id: 'other', name: 'Twin' }, { id: 'billable', name: 'Free', pricing: {} },
  ])
  assert.deepEqual([...matches], [['a', 'a']])
  assert.deepEqual(skipped, ['other', 'billable'])
})

test('invalid or empty agent responses fail before the catalogue can be replaced', () => {
  const models = [model('a', 'Model')]
  for (const options of [null, [], [{}], [{ id: 'default' }], [{ id: 'a' }, { id: 'a' }],
    [{ id: 'a', pricing: {} }], [{ id: 'x', name: 'Model' }, { id: 'y', name: 'Model' }]]) {
    assert.throws(() => matchAgentModels(models, options))
  }
})

test('old Claude picker hashes and both DeepSeek names resolve to the free current catalogue entry', () => {
  assert.equal(plain, DEFAULT_MODEL)
  assert.equal(MODELS[plain].credit, false)
  assert.equal(MODELS[plain].adHocId, agent)
  const picker = 'claude-mythos-venice-99bf0ffb[1m]'
  for (const id of [agent, plain]) {
    assert.equal(toAnthropicModelId(id), picker)
    assert.equal(resolveAnthropicModel(id), plain)
  }
  assert.equal(resolveAnthropicModel(picker), plain)
  assert.equal(anthropicModelList().data.filter(m => m.id === picker).length, 1)
  assert.equal(plainModelId('deepseek-v4-1-flash-free'), 'deepseek-v4-1-flash-uncensored')
})

function fakeTransport(...statuses) {
  const sent = []
  return {
    sent,
    sessionForChat: async () => ({ uid: 'offline' }),
    send: async (body, route, signal, images) => {
      sent.push({ id: body.modelId, route, images })
      return new Response('', { status: statuses.shift() ?? 200 })
    },
  }
}
function request(modelId, size) {
  return toVeniceRequest({ model: modelId, messages: [{ role: 'user', content: 'a'.repeat(size) }] }).request
}

test('mapped models use ad-hoc from the first character through long sessions and retries', async () => {
  const transport = fakeTransport()
  for (const id of [agent, plain, 'z-ai-glm-5-3-flash']) {
    const expected = id === plain ? agent : id
    const short = request(id, 1)
    for (const turn of [short, withRetryReminder(short), request(id, 135000), request(id, 135001)]) {
      const { mode } = await sendChatOnce(turn, {}, transport)
      assert.equal(mode, 'agent')
      assert.deepEqual(transport.sent.shift(), { route: INFERENCE_PATH, id: expected, images: [] })
    }
    assert.equal(short.modelId, plainModelId(id))
  }
})

test('only models without an agent ID use plain chat, including the judge', async () => {
  const transport = fakeTransport()
  const unmapped = 'qwen-3-8-27b'
  const short = request(unmapped, 1)
  for (const turn of [short, withRetryReminder(short), request(unmapped, 160000)]) {
    const { mode } = await sendChatOnce(turn, {}, transport)
    assert.equal(mode, 'plain')
    assert.deepEqual(transport.sent.shift(), { route: CHAT_PATH, id: unmapped, images: undefined })
  }
  for (const id of [agent, unmapped]) {
    const judge = buildJudgeRequest({ messages: [] }, { content: 'ok' }, id)
    await sendChatOnce(judge, {}, transport)
  }
  assert.deepEqual(transport.sent.map(x => [x.route, x.id]), [[INFERENCE_PATH, agent], [CHAT_PATH, unmapped]])
})

test('multipart vision uses the agent ID without mutating the retry template', async () => {
  const transport = fakeTransport()
  const images = [{ mediaId: 'image' }]
  const original = request(plain, 10)
  await sendChatOnce(original, { images, emulatedTools: true }, transport)
  assert.deepEqual(transport.sent, [{ id: agent, route: INFERENCE_PATH, images }])
  assert.deepEqual(original.messages[0].content[0].text, 'a'.repeat(10))
  assert.equal(original.modelId, plain)
})

test('HTTP errors do not silently change the route or model', async () => {
  for (const status of [400, 404]) {
    const transport = fakeTransport(status, status)
    const unmapped = 'qwen-3-8-27b'
    for (const id of [plain, unmapped]) {
      const { response } = await sendChatOnce(request(id, 1), {}, transport)
      assert.equal(response.status, status)
    }
    assert.deepEqual(transport.sent.map(x => [x.route, x.id]), [
      [INFERENCE_PATH, agent], [CHAT_PATH, unmapped],
    ])
  }
})

test('unmapped vision cannot lose its images or silently switch models', async () => {
  const transport = fakeTransport()
  await assert.rejects(sendChatOnce(request('qwen-3-8-27b', 1), { images: [{}] }, transport), /ad-hoc model/)
  assert.equal(transport.sent.length, 0)
})
