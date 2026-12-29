import { join } from 'node:path'
import { z } from 'zod'
import { Connection } from '../shared/connection'
import { json, read, readJson, save, saveIfChanged } from './files'

/** Keeps API keys and sign-ins, encrypted. `get` returns '' when there is none. */
export interface Secrets {
  get(id: string): Promise<string>
  set(id: string, key: string): Promise<void>
  remove(id: string): Promise<void>
}

const Stored = z.object({ version: z.literal(1), connections: z.array(Connection) })

const FIRST_INSTRUCTIONS = 'Write clearly. If something is missing, say so. Do not guess.'

/** The connections, without their keys, and the instructions that every workflow shares. */
export class SettingsStore {
  constructor(
    private readonly configDir: string,
    private readonly root: string
  ) {}

  async connections(): Promise<Connection[]> {
    return (await readJson(join(this.configDir, 'connections.json'), Stored))?.connections ?? []
  }

  saveConnections(connections: Connection[]): Promise<void> {
    return save(join(this.configDir, 'connections.json'), json({ version: 1, connections }))
  }

  async general(): Promise<string> {
    return (await read(join(this.root, 'instructions.md'))) ?? FIRST_INSTRUCTIONS
  }

  saveGeneral(text: string): Promise<void> {
    return saveIfChanged(join(this.root, 'instructions.md'), text)
  }
}
