import { PROJECT_READ, findTool, splitRef, type ServiceView } from '../shared/tool'
import { GMAIL } from './gmail'

/** What the app knows about a service before it is connected. */
export interface Preset {
  name: string
  /** Words with capitals that show up in the names of its tools. */
  names: string
  address: string
  /** What to ask for in the browser. Less than the service would offer. */
  scope: string
  /** Matches the names of the tools that only read, for a service that does not say so itself. */
  reads: RegExp
  /** Matches the tools that write to other people. They ask every time, whatever a rule says. */
  sends?: RegExp
  /** Matches the tools that this app does not offer. */
  skip?: RegExp
  /** Set when the person has to register an app at the service first. */
  ownClient?: { id: RegExp; hint: string }
  /** Something harmless to ask for, to see whether the sign-in works. */
  probe?: { tool: string; input: Record<string, unknown> }
  /** The only inputs that are passed on, by tool, in the order in which the person sees them. Tools that are not here take everything. */
  takes?: Record<string, string[]>
  /** How to find out what is behind an id, by the name of the input. */
  lookUps?: Record<string, LookUp>
  /** Looks for something about a call that the person should look at twice, or returns ''. */
  warn?(tool: string, input: Record<string, unknown>, ask: AskService): Promise<string>
  /**
   * Carries out a call that the service alone does not do well enough. Returns null for all others, which go to the service as they are.
   * `facts` is what the app has found out about the service since it was started.
   */
  carryOut?(tool: string, input: Record<string, unknown>, ask: AskService, facts: Record<string, unknown>): Promise<object | null>
}

/** Uses another tool of the same service, one that only reads. */
export type AskService = (tool: string, input: Record<string, unknown>) => Promise<any>

/** Turns an id into something the person can judge, by asking the service itself. */
export interface LookUp {
  /** What to call it, such as "Email". */
  label: string
  tool: string
  /** What to show when the input is missing. Without this, nothing is. */
  none?: string
  input(id: string): Record<string, unknown>
  // The answer comes from outside. Whoever shows it has to expect that parts are missing.
  show(answer: any, id: string): string
}

export const PRESETS: Record<string, Preset> = {
  jira: {
    name: 'Jira',
    names: 'Jira Atlassian JQL',
    // The official server of Atlassian. With "tools=all" it lists its tools one by one, so that each can have its own rule.
    address: 'https://mcp.atlassian.com/v2/mcp?tools=all',
    // Reading, searching and changing work items. Not deleting, not managing projects, and nothing from other products.
    scope: 'read:me read:account read:jira:agent-interface search:jira:agent-interface write:jira:agent-interface offline_access',
    reads: /^(get|list|search|lookup)[A-Z]|^atlassianUserInfo$/
  },
  gmail: GMAIL
}

export const presetOf = ({ preset }: { preset?: string }): Preset | undefined =>
  preset !== undefined && Object.hasOwn(PRESETS, preset) ? PRESETS[preset] : undefined

/** Whether a tool is known to only read. Unknown tools count as tools that change something. */
export function onlyReads(services: ServiceView[], ref: string): boolean {
  if (ref === PROJECT_READ) return true
  const { service, tool } = findTool(services, ref)
  if (service) return tool?.reads ?? false
  const { service: id, tool: name } = splitRef(ref)
  return presetOf({ preset: id })?.reads.test(name) ?? false
}
