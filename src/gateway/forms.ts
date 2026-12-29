import type { Form, FormAnswers, FormField } from '../shared/run'
import { words } from '../shared/tool'

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** Turns a question of a service into something the page can show. Returns null for a kind of question that the app does not know. */
export function formOf(params: { mode?: unknown; message?: unknown; requestedSchema?: unknown }): Form | null {
  const { mode = 'form', message, requestedSchema: schema } = params
  if (mode !== 'form' || !isObject(schema) || !isObject(schema.properties)) return null
  const required = Array.isArray(schema.required) ? schema.required : []
  const fields = Object.entries(schema.properties).map(([name, property]) => fieldOf(name, property, required.includes(name)))
  return fields.every((f) => f !== null) ? { text: text(message), fields } : null
}

function fieldOf(name: string, property: unknown, required: boolean): FormField | null {
  if (!isObject(property)) return null
  const field = { name, label: text(property.title) || words(name), hint: text(property.description), options: [], required }
  const options = optionsOf(property)
  if (options) return { ...field, kind: 'one', options }
  if (property.type === 'string') return { ...field, kind: 'text' }
  if (property.type === 'number' || property.type === 'integer') return { ...field, kind: 'number' }
  if (property.type === 'boolean') return { ...field, kind: 'yesno' }
  const several = property.type === 'array' && isObject(property.items) ? optionsOf(property.items) : null
  return several && { ...field, kind: 'many', options: several }
}

/** What there is to choose from. The protocol has three ways to write this down. */
function optionsOf(property: Json): FormField['options'] | null {
  if (Array.isArray(property.enum)) {
    const names = Array.isArray(property.enumNames) ? property.enumNames : []
    return property.enum.map((value, i) => ({ value: String(value), label: text(names[i]) || String(value) }))
  }
  const titled = property.oneOf ?? property.anyOf
  if (!Array.isArray(titled) || !titled.every((o) => isObject(o) && 'const' in o)) return null
  return titled.map((o) => ({ value: String(o.const), label: text(o.title) || String(o.const) }))
}

/** The answers as the service expects them, or null when something is missing or was never offered. */
export function contentOf({ fields }: Form, answers: FormAnswers): FormAnswers | null {
  const content: FormAnswers = {}
  for (const { name, kind, options, required } of fields) {
    const value = Object.hasOwn(answers, name) ? answers[name] : undefined
    if (value === undefined || value === '') {
      if (required) return null
      continue
    }
    const offered = (v: unknown): boolean => options.some((o) => o.value === v)
    const fits = {
      text: () => typeof value === 'string',
      number: () => typeof value === 'number' && Number.isFinite(value),
      yesno: () => typeof value === 'boolean',
      one: () => offered(value),
      many: () => Array.isArray(value) && value.every(offered)
    }[kind]()
    if (!fits) return null
    content[name] = value
  }
  return content
}
