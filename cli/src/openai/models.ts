import {
  FREEBUFF_DEFAULT_CONTEXT_WINDOW,
  FREEBUFF_MODEL_CONTEXT_WINDOWS,
  FREEBUFF_MODELS,
  getFreebuffModelsForAccessTier,
} from '@codebuff/common/constants/freebuff-models'

import type { FreebuffModelOption } from '@codebuff/common/constants/freebuff-models'

/** One entry of an OpenAI `/v1/models` listing. */
export type OpenAiModel = {
  id: string
  object: 'model'
  created: number
  owned_by: string
  /** Extra fields are ignored by OpenAI clients but useful in a picker. */
  name: string
  description: string
  context_window: number
}

/**
 * The Freebuff models this server offers: the full-access grid first, then any
 * rows a limited account can still pick. Every id is exactly what the
 * chat-completions endpoint accepts in `model`, so a client can list and then
 * call any of them; the server decides which rows the account may run.
 */
export function listOpenAiModels(now: number = Date.now()): OpenAiModel[] {
  const created = Math.floor(now / 1000)
  const seen = new Set<string>()
  const rows: FreebuffModelOption[] = []
  for (const model of [
    ...FREEBUFF_MODELS,
    ...getFreebuffModelsForAccessTier(null, false),
  ]) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    rows.push(model)
  }

  return rows.map((model) => ({
    id: model.id,
    object: 'model' as const,
    created,
    owned_by: 'freebuff',
    name: model.displayName,
    description: model.tagline,
    context_window:
      FREEBUFF_MODEL_CONTEXT_WINDOWS[model.id] ?? FREEBUFF_DEFAULT_CONTEXT_WINDOW,
  }))
}
