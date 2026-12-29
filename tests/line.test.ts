import { expect, it } from 'vitest'
import { openLine } from '../src/system/line'
import { startProgram } from '../src/system/programs'

const signal = new AbortController().signal
const open = (cwd: string, script: string) => {
  const program = startProgram(process.execPath, ['-e', script], { cwd, env: process.env }, signal)
  return openLine(program, signal, { refused: ({ message }) => new Error(`refused: ${message}`), ended: (errors, started) => new Error(`${started ? 'ended' : 'never started'}: ${errors.trim()}`) })
}

it('tells a program that never started from one that ended too early', async () => {
  // Windows gives this error for a missing folder, and now and then on a very busy computer.
  await expect(open('Z:/not/there', '').ask('hello')).rejects.toThrow(/^never started: spawn .* ENOENT$/)
  await expect(open('.', 'console.error("bye"); process.exit(3)').ask('hello')).rejects.toThrow('ended: bye')
})
it('answers what the program asks, and passes on errors', async () => {
  const line = open('.', `
    const say = (m) => console.log(JSON.stringify(m))
    require('readline').createInterface({ input: process.stdin }).on('line', (text) => {
      const m = JSON.parse(text)
      if (m.method === 'start') say({ id: 7, method: 'may I', params: { x: 1 } })
      else if (m.id === 7) say({ id: 1, result: m.result })
      else say({ id: m.id, error: { code: 1, message: 'no' } })
    })`)
  line.listen(() => {}, async (method, params) => ({ method, params }), () => {})
  expect(await line.ask('start')).toEqual({ method: 'may I', params: { x: 1 } })
  await expect(line.ask('other')).rejects.toThrow('refused: no')
  await line.end()
})
