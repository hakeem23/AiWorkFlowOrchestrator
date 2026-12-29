import { join } from 'node:path'
import { safeStorage } from 'electron'
import { z } from 'zod'
import { json, readJson, save } from '../store/files'
import type { Secrets } from '../store/settings'
import { SYSTEM } from '../system/computer'

const Stored = z.object({ version: z.literal(1), keys: z.record(z.string(), z.string()) })

/** API keys and sign-ins in keys.json, encrypted by the system for this user on this computer. */
export function encryptedSecrets(configDir: string): Secrets {
  const path = join(configDir, 'keys.json')
  async function load(): Promise<Record<string, string>> {
    try {
      return (await readJson(path, Stored))?.keys ?? {}
    } catch (error) {
      // Only a damaged file counts as empty. One that cannot be read right now must not be replaced, it still holds keys.
      if ((error as NodeJS.ErrnoException).code) throw error
      return {}
    }
  }

  let last: Promise<unknown> = Promise.resolve()
  function change(edit: (keys: Record<string, string>) => void): Promise<void> {
    const next = last.then(async () => {
      const keys = await load()
      edit(keys)
      await save(path, json({ version: 1, keys }))
    })
    last = next.catch(() => {})
    return next
  }

  return {
    async get(id) {
      const text = (await load())[id]
      if (!text) return ''
      try {
        return (await safeStorage.decryptStringAsync(Buffer.from(text, 'base64'))).result
      } catch {
        return '' // Copied from another computer or user. The person signs in again.
      }
    },
    async set(id, key) {
      if (!(await safeStorage.isAsyncEncryptionAvailable())) {
        throw new Error(`${SYSTEM} cannot encrypt the key right now, so it was not saved.`)
      }
      const text = (await safeStorage.encryptStringAsync(key)).toString('base64')
      await change((keys) => (keys[id] = text))
    },
    remove: (id) => change((keys) => delete keys[id])
  }
}
