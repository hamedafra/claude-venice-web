#!/usr/bin/env node
/**
 * claude-venice-web sync - writes per-model `autoCompactWindow` limits for all
 * Venice web models into the isolated Claude config (`~/.claude-venice/config/settings.json`)
 * without touching your main `~/.claude/settings.json`.
 *
 *   node src/sync.mjs                       # write/update isolated Claude settings
 *   node src/sync.mjs --remove              # remove our modelSettings entries
 *   node src/sync.mjs --config <path>       # target another settings.json file
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { toAnthropicModelId } from './lib/anthropic.mjs'
import { discoverLocalModels } from './lib/local.mjs'
import { MODELS } from './lib/models.mjs'
import { log, warn } from './lib/log.mjs'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : fallback
}

const defaultClaudeVeniceHome = process.env.CLAUDE_VENICE_HOME || path.join(os.homedir(), '.claude-venice')
const configPath = path.resolve(flag('config') ?? path.join(defaultClaudeVeniceHome, 'config', 'settings.json'))

const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {}

const canonicalKeys = new Set()
const modelEntries = Object.entries(MODELS).filter(([id]) => id !== 'deepseek-v4-1-flash-free')
for (const [id] of modelEntries) {
  canonicalKeys.add(toAnthropicModelId(id).replace(/\[1m\]$/i, ''))
  canonicalKeys.add(id)
}

if (args.includes('--remove')) {
  if (config.modelSettings && typeof config.modelSettings === 'object') {
    for (const key of canonicalKeys) delete config.modelSettings[key]
    if (Object.keys(config.modelSettings).length === 0) delete config.modelSettings
  }
} else {
  config.env = {
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_ATTRIBUTION_HEADER: '0',
    ...(config.env ?? {}),
  }
  config.modelSettings = { ...(config.modelSettings ?? {}) }
  for (const [id, model] of modelEntries) {
    const canonicalGatewayId = toAnthropicModelId(id).replace(/\[1m\]$/i, '')
    // Claude enforces a minimum of 100,000 tokens for `autoCompactWindow`; models
    // with >= 1M context use `"auto"` (the full 1M window).
    const autoCompactWindow = model.context >= 1_000_000 ? 'auto' : Math.max(100_000, model.context)
    for (const key of [canonicalGatewayId, id]) {
      config.modelSettings[key] = {
        ...(config.modelSettings[key] ?? {}),
        autoCompactWindow,
      }
    }
  }
  const localEntries = await discoverLocalModels({ force: true })
  for (const entry of localEntries) {
    const canonicalLocalId = entry.anthropicId.replace(/\[1m\]$/i, '')
    const autoCompactWindow = entry.context >= 1_000_000 ? 'auto' : Math.max(100_000, entry.context)
    for (const key of [canonicalLocalId, entry.realModelId]) {
      config.modelSettings[key] = {
        ...(config.modelSettings[key] ?? {}),
        autoCompactWindow,
      }
    }
  }
}

mkdirSync(path.dirname(configPath), { recursive: true })
const tmp = `${configPath}.tmp`
writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`)
renameSync(tmp, configPath)

if (args.includes('--remove')) {
  warn(`removed Venice modelSettings from ${configPath}`)
} else {
  const localCount = (await discoverLocalModels()).length
  log(`updated ${configPath} - synced autoCompactWindow for ${modelEntries.length} Venice + ${localCount} local models`)
}
