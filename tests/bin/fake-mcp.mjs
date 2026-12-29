// A tiny MCP server that is started by a command. It needs a variable, and its tool says which other variables it can see.
import { createInterface } from 'node:readline'

if (process.env.FAKE_TOKEN !== 'fake-token') {
  console.error('FAKE_TOKEN is missing')
  process.exit(1)
}
const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })
  if (method === 'tools/list') reply(id, { tools: [{ name: 'see', inputSchema: { type: 'object' } }] })
  if (method === 'tools/call') reply(id, { content: [{ type: 'text', text: Object.keys(process.env).join(' ') }] })
}
