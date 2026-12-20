import test from 'node:test'
import assert from 'node:assert/strict'
import { MODELS, DEFAULT_MODEL } from '../src/lib/models.mjs'
import { matchAgentModels, plainModelId } from '../src/lib/model-routing.mjs'
import { anthropicModelList, resolveAnthropicModel, toAnthropicModelId } from '../src/lib/anthropic.mjs'
import { toVeniceRequest, withRetryReminder } from '../src/lib/emulate.mjs'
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

test('map the wire ID at the 135000 character boundary and when a reminder crosses it', async () => {
  const transport = fakeTransport()
  for (const id of [agent, plain]) {
    const short = request(id, 135000)
    assert.equal(short.modelId, plain)
    await sendChatOnce(short, {}, transport)
    await sendChatOnce(request(id, 135001), {}, transport)
    await sendChatOnce(withRetryReminder(short), {}, transport)
    assert.equal(short.modelId, plain)
    assert.deepEqual(transport.sent.splice(0).map(x => [x.route, x.id]), [
      [CHAT_PATH, plain], [INFERENCE_PATH, agent], [INFERENCE_PATH, agent],
    ])
  }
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

test('a 400/404 fallback translates the ID, but unmapped text stays on plain chat', async () => {
  for (const status of [400, 404]) {
    const transport = fakeTransport(status, 200, status)
    await sendChatOnce(request(plain, 1), {}, transport)
    const unmapped = 'qwen-3-8-27b'
    const { response } = await sendChatOnce(request(unmapped, 160000), {}, transport)
    assert.equal(response.status, status)
    assert.deepEqual(transport.sent.map(x => [x.route, x.id]), [
      [CHAT_PATH, plain], [INFERENCE_PATH, agent], [CHAT_PATH, unmapped],
    ])
  }
})
