import { MODELS } from './models.mjs'

/**
 * Join the active web catalogue to Venice's agent picker. A versioned web ID
 * can have a stable agent ID. Only trust unique, exact display names when
 * the ID itself does not exist in the catalogue. Never guess from a suffix.
 */
export function matchAgentModels(models, options) {
  if (!Array.isArray(options) || !options.length) throw new Error('Venice returned no agentModelOptions')
  const byId = new Map(models.map((m) => [m.id, m]))
  const byName = new Map()
  for (const model of byId.values()) {
    const name = model.friendly_name?.trim()
    if (name) byName.set(name, byName.has(name) ? null : model)
  }
  const matches = new Map()
  const unmatched = []
  const seen = new Set()
  // Resolve exact IDs first, independent of the picker order.
  for (const option of options) {
    const id = option?.id
    if (typeof id !== 'string' || !id.trim() || seen.has(id)) throw new Error('Invalid or duplicate agent model ID')
    seen.add(id)
    if (id === 'default') continue
    if (byId.has(id)) {
      if (option.pricing != null && !byId.get(id).usesCredits) throw new Error(`Conflicting pricing for ${id}`)
      matches.set(id, id)
    } else unmatched.push(option)
  }
  const skipped = []
  for (const { id, name, pricing } of unmatched) {
    const model = byName.get(name?.trim())
    if (!model || (pricing != null && !model.usesCredits)) {
      skipped.push(id)
      continue
    }
    if (matches.has(model.id)) throw new Error(`Ambiguous agent options for ${model.id}`)
    matches.set(model.id, id)
  }
  if (!matches.size) throw new Error('No agent models matched the active Venice catalogue')
  return { matches, skipped }
}

// Accept stable agent IDs in existing clients without adding duplicate picker rows.
const modelAliases = new Map()
for (const [id, model] of Object.entries(MODELS)) {
  if (model.adHocId && !Object.hasOwn(MODELS, model.adHocId)) modelAliases.set(model.adHocId, id)
}
const legacy = 'deepseek-v4-1-flash-free'
const uncensored = 'deepseek-v4-1-flash-uncensored'
if (MODELS[legacy] && !MODELS[legacy].adHocId && MODELS[uncensored]?.credit === false) {
  modelAliases.set(legacy, uncensored)
}

export function plainModelId(id) {
  return modelAliases.get(id) ?? id
}
