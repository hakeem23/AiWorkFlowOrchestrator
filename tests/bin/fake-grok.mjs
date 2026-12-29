import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const { AIWF_REAL_GROK, AIWF_FAKE_URL: url, AIWF_GROK_SAID: said } = process.env
const child = spawn(AIWF_REAL_GROK, process.argv.slice(2), {
  stdio: ['inherit', 'inherit', 'pipe'],
  env: {
    ...process.env,
    GROK_OIDC_ISSUER: `${url}/grok-login`,
    GROK_OIDC_CLIENT_ID: 'fake-client',
    GROK_CLI_CHAT_PROXY_BASE_URL: `${url}/grok`,
    GROK_XAI_API_BASE_URL: `${url}/grok`,
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost'
  }
})
// The page for the sign-in is only named here.
child.stderr.on('data', (part) => {
  appendFileSync(said, part)
  process.stderr.write(part)
})
child.on('close', (code) => process.exit(code ?? 1))
