import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  discoverLocalModels,
  localModelRows,
  resetLocalCache,
  resolveLocalTarget,
  toLocalAnthropicId,
} from '../src/lib/local.mjs'

test('toLocalAnthropicId formats reasoning and [1m] suffixes for Claude Desktop', () => {
  assert.match(toLocalAnthropicId('pc', 'qwen4-35b', { reasoning: true, context: 524288 }), /^claude-mythos-local-[0-9a-f]{8}\[1m\]$/)
  assert.match(toLocalAnthropicId('pc', 'small-7b', { reasoning: false, context: 32768 }), /^claude-local-[0-9a-f]{8}$/)
})

test('discoverLocalModels queries local /v1/models, resolves IDs, and ignores offline upstreams', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [{ id: 'qwen4-35b-a3b-basalt', meta: { n_ctx: 524288 } }],
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'venice-local-test-'))
  const cfgPath = path.join(tmpDir, 'local-upstreams.json')
  writeFileSync(
    cfgPath,
    JSON.stringify([
      { id: 'pc-local', label: 'PC Local', baseUrl: `http://127.0.0.1:${port}`, apiKey: 'none', reasoning: true },
      { id: 'offline', label: 'Offline', baseUrl: 'http://127.0.0.1:1', apiKey: 'none' },
    ]),
  )

  try {
    resetLocalCache()
    const found = await discoverLocalModels({ filePath: cfgPath, force: true, timeoutMs: 1000 })
    assert.equal(found.length, 1)
    assert.equal(found[0].realModelId, 'qwen4-35b-a3b-basalt')
    assert.equal(found[0].context, 524288)
    assert.equal(found[0].displayName, 'qwen4-35b-a3b-basalt (PC Local)')
    assert.match(found[0].anthropicId, /^claude-mythos-local-[0-9a-f]{8}\[1m\]$/)

    const rows = localModelRows(found, { anthropic: true })
    assert.equal(rows[0].id, found[0].anthropicId)
    assert.equal(rows[0].display_name, 'qwen4-35b-a3b-basalt (PC Local)')

    const byAnthropic = await resolveLocalTarget(found[0].anthropicId, { filePath: cfgPath })
    assert.equal(byAnthropic?.realModelId, 'qwen4-35b-a3b-basalt')
    const byBare = await resolveLocalTarget(found[0].anthropicId.replace(/\[1m\]$/, ''), { filePath: cfgPath })
    assert.equal(byBare?.realModelId, 'qwen4-35b-a3b-basalt')
    const byRaw = await resolveLocalTarget('qwen4-35b-a3b-basalt', { filePath: cfgPath })
    assert.equal(byRaw?.realModelId, 'qwen4-35b-a3b-basalt')
  } finally {
    resetLocalCache()
    server.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
