import { z } from 'zod'

/** What happens when a model uses a tool: it goes ahead, the person is asked first, or it never happens. */
export const Rule = z.enum(['allow', 'ask', 'block'])
export type Rule = z.infer<typeof Rule>

export const Tool = z.object({
  name: z.string().min(1),
  title: z.string(),
  description: z.string(),
  /** True when it only reads. Everything else changes or sends something, or might. */
  reads: z.boolean(),
  /** True when it writes to other people. The person always sees that first, so it can never be set to "allow". */
  sends: z.boolean().optional(),
  rule: Rule
})
export type Tool = z.infer<typeof Tool>

/** How a service lets this app in: through a page in the browser, with a key, or without anything. */
export const ServiceSignIn = z.enum(['browser', 'key', 'none'])
export type ServiceSignIn = z.infer<typeof ServiceSignIn>

/** Something outside the app that offers tools over MCP. It has either an address or a command, never both. */
export const Service = z.object({
  id: z.string().regex(/^[\p{L}\p{M}\p{N}-]+$/u),
  name: z.string().min(1).max(120),
  /** Set for a service this app knows more about. */
  preset: z.string().optional(),
  address: z.string().optional(),
  /** A program on this computer, with its arguments. */
  command: z.string().optional(),
  signIn: ServiceSignIn,
  tools: z.array(Tool)
})
export type Service = z.infer<typeof Service>

/** `ready` is true once it was reached and its sign-in is still there. */
export type ServiceView = Service & { ready: boolean }

/** What the person enters to connect a service. Fields that do not apply are ''. */
export interface NewService {
  preset?: string
  name: string
  address: string
  command: string
  signIn: ServiceSignIn
  key: string
  /** For a service that wants an email together with the key. */
  email: string
  /** The header that carries the key, if it is not "Authorization". */
  header: string
  /** Environment variables for a command, one "NAME=value" per line. */
  env: string
  /** For a service that only lets in apps that the person registered there. */
  clientId: string
  clientSecret: string
}
/** What can be entered again later, for example when a key has run out. */
export type NewSecrets = Pick<NewService, 'key' | 'email' | 'header' | 'env' | 'clientId' | 'clientSecret'>

/** The tools for the project folder of a workflow. They belong to the app and are always there. */
export const PROJECT = 'project'
export const PROJECT_TOOLS: Tool[] = [
  { name: 'read', title: 'Read files', description: 'Only inside the project folder of the workflow.', reads: true, rule: 'allow' },
  {
    name: 'edit',
    title: 'Edit files',
    description: 'On a separate branch and in a separate folder for each run. Your own copy stays as it is.',
    reads: false,
    rule: 'ask'
  },
  {
    name: 'run',
    title: 'Run commands',
    description: 'A command can do anything that you can do on this computer. Commands that send something, such as git push, always ask you.',
    reads: false,
    rule: 'ask'
  }
]

/** Steps point to a tool as "service.tool". */
export const toolRef = (service: string, tool: string): string => `${service}.${tool}`
export const PROJECT_READ = toolRef(PROJECT, 'read')
export const PROJECT_EDIT = toolRef(PROJECT, 'edit')
export const PROJECT_RUN = toolRef(PROJECT, 'run')

export function splitRef(ref: string): { service: string; tool: string } {
  const dot = ref.indexOf('.')
  return dot < 0 ? { service: ref, tool: '' } : { service: ref.slice(0, dot), tool: ref.slice(dot + 1) }
}

export function findTool(services: ServiceView[], ref: string): { service?: ServiceView; tool?: Tool } {
  const { service: id, tool: name } = splitRef(ref)
  const service = services.find((s) => s.id === id)
  return { service, tool: service?.tools.find((t) => t.name === name) }
}

/** A readable name for a tool that may not be connected here, such as "Jira: Get issue". */
export function toolTitle(services: ServiceView[], ref: string): string {
  const { service, tool } = findTool(services, ref)
  const { service: id, tool: name } = splitRef(ref)
  const title = service?.name ?? words(id)
  return `${title}: ${tool?.title ?? words(name, title)}`
}

/** "getJiraIssue" and "get_jira_issue" become "Get jira issue", or "Get Jira issue" when `names` has the word "Jira". */
export function words(name: string, names = ''): string {
  const text = name
    .replace(/([\p{Ll}\d])(\p{Lu})/gu, '$1 $2')
    .replace(/[_\-.\s]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(' ')
    .map((word) => names.split(' ').find((n) => n.toLowerCase() === word) ?? word)
    .join(' ')
  return text ? text[0]!.toUpperCase() + text.slice(1) : name
}
