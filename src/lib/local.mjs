/**
 * Optional local OpenAI/Anthropic-compatible upstream servers (such as Basalt,
 * llama.cpp, vLLM, or LM Studio running on a LAN PC) exposed alongside Venice
 * models in Claude Desktop Gateway and Claude Code CLI.
 *
 * Configured via `~/.claude-venice/local-upstreams.json` (or the path in
 * `VENICE_WEB_LOCAL_UPSTREAMS`), kept outside git so LAN IPs stay private:
 *
 *   [
 *     {
 *       "id": "pc-local",
 *       "label": "PC Local",
 *       "baseUrl": "http://192.168.1.50:8080",
 *       "apiKey": "none",
 *       "context": 524288,
 *       "reasoning": true
 *     }
 *   ]
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { warn } from './log.mjs'

export const LOCAL_REASONING_PREFIX = 'claude-mythos-local-'
export const LOCAL_MODEL_PREFIX = 'claude-local-'

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8)
}

export function localConfigPath() {
  if (process.env.VENICE_WEB_LOCAL_UPSTREAMS) return path.resolve(process.env.VENICE_WEB_LOCAL_UPSTREAMS)
  const base = process.env.CLAUDE_VENICE_HOME || path.join(os.homedir(), '.claude-venice')
  return path.join(base, 'local-upstreams.json')
}

export function loadLocalUpstreams(filePath = localConfigPath()) {
  if (!existsSync(filePath)) return []
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.upstreams) ? raw.upstreams : []
    return list
      .filter((u) => u && typeof u.baseUrl === 'string' && /^https?:\/\//i.test(u.baseUrl.trim()))
      .map((u, idx) => ({
        id: String(u.id || `local-${idx + 1}`),
        label: String(u.label || u.name || 'Local'),
        baseUrl: u.baseUrl.trim().replace(/\/+$/, '').replace(/\/v1$/i, ''),
        apiKey: typeof u.apiKey === 'string' ? u.apiKey : '',
        context: Number(u.context) > 0 ? Number(u.context) : 524288,
        reasoning: u.reasoning !== false,
        displayName: typeof u.displayName === 'string' && u.displayName.trim() ? u.displayName.trim() : null,
      }))
  } catch (error) {
    warn(`local-upstreams.json could not be read: ${error.message}`)
    return []
  }
}

export function toLocalAnthropicId(upstreamId, realModelId, { reasoning = true, context = 524288 } = {}) {
  const prefix = reasoning ? LOCAL_REASONING_PREFIX : LOCAL_MODEL_PREFIX
  const suffix = context > 200_000 ? '[1m]' : ''
  return `${prefix}${shortHash(`${upstreamId}:${realModelId}`)}${suffix}`
}

function formatDisplayName(realModelId, upstream) {
  if (upstream.displayName) return `${upstream.displayName} (${upstream.label})`
  return `${realModelId} (${upstream.label})`
}

let cachedModels = []
let lookupMap = new Map()
let lastDiscoveryAt = 0
const DISCOVERY_TTL_MS = 10_000

function rebuildLookup(entries) {
  const next = new Map()
  for (const entry of entries) {
    const bareAnthropic = entry.anthropicId.replace(/\[1m\]$/i, '')
    next.set(entry.anthropicId, entry)
    next.set(bareAnthropic, entry)
    next.set(entry.realModelId, entry)
    next.set(`local:${entry.realModelId}`, entry)
    next.set(`${entry.upstream.id}/${entry.realModelId}`, entry)
  }
  cachedModels = entries
  lookupMap = next
}

async function fetchUpstreamModels(upstream, timeoutMs) {
  const headers = { accept: 'application/json' }
  if (upstream.apiKey && upstream.apiKey !== 'none') {
    headers.authorization = `Bearer ${upstream.apiKey}`
  }
  try {
    const res = await fetch(`${upstream.baseUrl}/v1/models`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return []
    const data = await res.json()
    const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : []
    return rawList
      .filter((m) => m && typeof m.id === 'string' && m.id.trim())
      .map((m) => {
        const realModelId = m.id.trim()
        const context = Number(m.meta?.n_ctx ?? m.context_length ?? m.max_input_tokens ?? upstream.context) || upstream.context
        const reasoning = upstream.reasoning
        const anthropicId = toLocalAnthropicId(upstream.id, realModelId, { reasoning, context })
        return {
          upstream,
          realModelId,
          anthropicId,
          displayName: formatDisplayName(realModelId, upstream),
          context,
          reasoning,
        }
      })
  } catch {
    // Offline/sleeping LAN server: fail silently so Venice stays instant.
    return []
  }
}

/**
 * Discovers currently loaded models on all configured local upstreams.
 * Never throws; unreachable servers are skipped within `timeoutMs`.
 */
export async function discoverLocalModels({ timeoutMs = 1500, filePath, force = false } = {}) {
  const now = Date.now()
  if (!force && !filePath && lastDiscoveryAt && now - lastDiscoveryAt < DISCOVERY_TTL_MS && cachedModels.length) {
    return cachedModels
  }
  const upstreams = loadLocalUpstreams(filePath)
  if (!upstreams.length) {
    rebuildLookup([])
    lastDiscoveryAt = now
    return []
  }
  const batches = await Promise.all(upstreams.map((u) => fetchUpstreamModels(u, timeoutMs)))
  const entries = batches.flat()
  rebuildLookup(entries)
  lastDiscoveryAt = now
  return entries
}

/**
 * Resolves a requested model ID (Anthropic `claude-mythos-local-*`, raw model
 * ID, or `local:<id>`) to a discovered local upstream target, or `null`.
 */
export async function resolveLocalTarget(requestedModel, { filePath } = {}) {
  const raw = String(requestedModel ?? '').trim()
  if (!raw) return null
  const bare = raw.replace(/\[1m\]$/i, '')
  const hit = lookupMap.get(raw) ?? lookupMap.get(bare)
  if (hit) return hit
  const looksLocal =
    raw.startsWith(LOCAL_REASONING_PREFIX) ||
    raw.startsWith(LOCAL_MODEL_PREFIX) ||
    raw.startsWith('local:') ||
    !lastDiscoveryAt
  if (!looksLocal) return null
  await discoverLocalModels({ force: true, filePath })
  return lookupMap.get(raw) ?? lookupMap.get(bare) ?? null
}

/** Formats discovered local models for Anthropic or OpenAI `/v1/models`. */
export function localModelRows(entries, { anthropic = false } = {}) {
  return entries.map((entry) => ({
    id: anthropic ? entry.anthropicId : entry.realModelId,
    type: 'model',
    object: 'model',
    owned_by: entry.upstream.id,
    display_name: entry.displayName,
    name: entry.displayName,
    created_at: '2026-01-01T00:00:00Z',
    context_length: entry.context,
    credit: false,
    local: true,
  }))
}

/**
 * Streams a JSON POST request straight through to a local upstream endpoint
 * (native Anthropic `/v1/messages`, `/v1/messages/count_tokens`, or OpenAI
 * `/v1/chat/completions`) with full SSE streaming and abort propagation.
 */
export async function forwardLocalJson(req, res, { url, apiKey = '', body, anthropicVersion = '2023-06-01', anthropicBeta } = {}) {
  const abort = new AbortController()
  const onAbort = () => abort.abort()
  req.on('aborted', onAbort)
  res.on('close', onAbort)

  const headers = { 'content-type': 'application/json' }
  if (anthropicVersion) headers['anthropic-version'] = anthropicVersion
  if (anthropicBeta) headers['anthropic-beta'] = anthropicBeta
  if (apiKey && apiKey !== 'none') {
    headers.authorization = `Bearer ${apiKey}`
    headers['x-api-key'] = apiKey
  }

  let upstream
  try {
    upstream = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abort.signal,
    })
  } catch (error) {
    req.off('aborted', onAbort)
    res.off('close', onAbort)
    throw new Error(`local upstream ${url} unreachable: ${error.message}`)
  }

  const outHeaders = {
    'content-type': upstream.headers.get('content-type') || 'application/json',
  }
  if (outHeaders['content-type'].includes('text/event-stream')) {
    outHeaders['cache-control'] = 'no-cache'
    outHeaders.connection = 'keep-alive'
  }
  res.writeHead(upstream.status, outHeaders)

  if (!upstream.body) {
    req.off('aborted', onAbort)
    res.off('close', onAbort)
    res.end()
    return
  }

  const nodeStream = Readable.fromWeb(upstream.body)
  nodeStream.on('error', () => {
    if (!res.writableEnded) res.end()
  })
  nodeStream.on('end', () => {
    req.off('aborted', onAbort)
    res.off('close', onAbort)
  })
  nodeStream.pipe(res)
}

export function resetLocalCache() {
  cachedModels = []
  lookupMap = new Map()
  lastDiscoveryAt = 0
}
