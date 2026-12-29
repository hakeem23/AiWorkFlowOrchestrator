import type { Adapter } from '../engine/runner'
import type { Billing, Connection, Model } from '../shared/connection'
import { claudeCodeAdapter } from './claude-code'
import { codexAdapter } from './codex'
import { grokAdapter } from './grok'
import { messagesAdapter } from './messages'
import { openaiAdapter } from './openai'

export interface Check {
  /** The sign-in in words. Never an email, a name or a key. */
  account: string
  billing: Billing
  models: Model[]
}

/** For a sign-in on a page. The person can stop waiting for it. */
export interface Browser {
  open(url: string): Promise<void>
  signal: AbortSignal
}

export interface ModelAdapter extends Adapter {
  /** Tests the sign-in and lists the models. Free of charge. With `browser`, the person signs in on a page first. */
  check(browser?: Browser): Promise<Check>
  /** Ends a sign-in that was made for this app. */
  signOut?(): Promise<void>
}

/** `home` is a folder for a program that keeps the sign-in of a person by itself. */
export function adapterFor(connection: Connection, key: string, home: string): ModelAdapter {
  const { provider } = connection
  if (connection.signIn === 'plan') {
    return provider === 'openai' ? codexAdapter(connection, home) : provider === 'grok' ? grokAdapter(connection, home) : claudeCodeAdapter(connection)
  }
  return provider === 'openai' || provider === 'grok' ? openaiAdapter(connection, key) : messagesAdapter({ ...connection, provider }, key)
}
