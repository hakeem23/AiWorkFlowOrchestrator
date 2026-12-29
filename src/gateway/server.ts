import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { Server, createMcpHandler, type Tool } from '@modelcontextprotocol/server'
import type { ToolDef, ToolResult } from '../engine/runner'

export interface Gate {
  address: string
  /** Opens the tools of one step, and only while that step runs. */
  token: string
  close(): Promise<void>
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} }

/** Offers the tools of one step to a program on this computer. Nothing else can use them: not a web page, not another device. */
export async function serve(bench: { tools: ToolDef[]; call(name: string, input: unknown): Promise<ToolResult> }): Promise<Gate> {
  const token = randomBytes(32).toString('base64url')
  const expected = Buffer.from(`Bearer ${token}`)

  const handler = createMcpHandler(
    () => {
      const server = new Server({ name: 'app', version: '1' }, { capabilities: { tools: {} } })
      server.setRequestHandler('tools/list', () => ({
        tools: bench.tools.map(
          ({ name, description, input }) =>
            ({
              name,
              description,
              inputSchema: { ...input, type: 'object' },
              // Without this, Claude Code replaces a long answer with a short preview. The workbench already cuts them.
              _meta: { 'anthropic/maxResultSizeChars': 200_000 }
            }) as Tool
        )
      }))
      server.setRequestHandler('tools/call', async ({ params }) => {
        const { text, failed } = await bench.call(params.name, params.arguments ?? {})
        return { content: [{ type: 'text', text }], isError: failed }
      })
      return server
    },
    { onerror() {}, logger: quiet, maxRequestBodySize: 32 * 1024 * 1024 }
  )
  const answer = toNodeHandler(handler, { onerror() {}, maxRequestBodySize: 32 * 1024 * 1024 })

  const http = createServer((req, res) => {
    const sent = Buffer.from(req.headers.authorization ?? '')
    const here = `127.0.0.1:${(http.address() as AddressInfo | null)?.port}`
    // A web page always names its origin, and one that tricks the browser into calling this address has another host.
    if (req.headers.origin !== undefined || req.headers.host !== here) return void res.writeHead(403).end()
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) return void res.writeHead(401).end()
    void answer(req, res)
  })
  // A tool can wait for the person for hours.
  http.requestTimeout = 0
  await new Promise<void>((done, fail) => http.once('error', fail).listen(0, '127.0.0.1', done))
  return {
    address: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    token,
    async close() {
      http.closeAllConnections()
      await new Promise((done) => http.close(done))
      await handler.close()
    }
  }
}
