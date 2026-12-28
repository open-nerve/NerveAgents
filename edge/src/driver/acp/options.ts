// 把适配器给的可选项整理成三项。传进来的是线路上的原样数据，不认识的忽略，不报错
import type { Choice, OptionChoice, OptionId, SessionOptions } from '@nerveagents/protocol'
import { isRecord } from './translate.js'

/** 按归类对应，不看名字 */
const CATEGORIES: Record<OptionId, string> = {
  model: 'model',
  effort: 'thought_level',
  mode: 'mode',
}
export const OPTION_IDS: OptionId[] = ['model', 'effort', 'mode']

export type AgentOptions = {
  options: SessionOptions
  /** 每一项在适配器那边的编号，改它时要用 */
  configIds: Partial<Record<OptionId, string>>
}

const filled = (value: unknown): value is string => typeof value === 'string' && value !== ''

/** 一项或一组；组摊平 */
function choicesOf(entry: unknown): Choice[] {
  if (!isRecord(entry)) return []
  if (Array.isArray(entry.options)) return entry.options.flatMap(choicesOf)
  const { value, name, description } = entry
  if (!filled(value)) return []
  return [
    { value, label: filled(name) ? name : value, ...(filled(description) && { description }) },
  ]
}

export function parseOptions(configOptions: unknown): AgentOptions {
  const parsed: AgentOptions = {
    options: { model: null, effort: null, mode: null },
    configIds: {},
  }
  if (!Array.isArray(configOptions)) return parsed
  for (const option of configOptions as unknown[]) {
    if (!isRecord(option) || option.type !== 'select') continue
    const { id, category, currentValue, options } = option
    const ours = OPTION_IDS.find((name) => CATEGORIES[name] === category)
    if (!ours || parsed.options[ours]) continue
    if (!filled(id) || !filled(currentValue) || !Array.isArray(options)) continue
    const choice: OptionChoice = { current: currentValue, choices: options.flatMap(choicesOf) }
    parsed.options[ours] = choice
    parsed.configIds[ours] = id
  }
  return parsed
}

export const toSessionOptions = (configOptions: unknown): SessionOptions =>
  parseOptions(configOptions).options
