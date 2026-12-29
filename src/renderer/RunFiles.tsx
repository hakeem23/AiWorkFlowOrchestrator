import { useEffect, useRef, useState } from 'react'
import type { AiState, Live, Run, StepState } from '../shared/run'
import { ANSWERS, CHANGES } from '../shared/workflow'
import { call } from './client'
import { many } from './format'

// The files of a run, and what a step is writing right now.

export function useFile(run: Run, path: string): { file: string | null; error: string } {
  const [file, setFile] = useState<string | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!path) return
    let here = true
    call('readRunFile', run, path).then(
      (found) => here && (found === null ? setError('This file is not in the folder any more.') : setFile(found)),
      (problem: Error) => here && setError(problem.message)
    )
    return () => void (here = false)
  }, [])
  return { file, error }
}

/** "round-2/report.md" becomes "report.md, round 2". */
function fileTitle(step: StepState, path: string): string {
  const parts = path.slice(step.id.length + 1).split('/')
  const name = parts.at(-1)!
  const title = name === 'prompt.md' ? 'What it was sent' : name === 'notes.md' ? 'Your notes' : name === ANSWERS ? 'Its questions and your answers' : name
  return parts.length > 1 ? `${title}, ${parts[0]!.replace('-', ' ')}` : title
}

export function RunFile({ run, step, path, onLook }: { run: Run; step: AiState; path: string; onLook(path: string): void }) {
  const { file: text, error } = useFile(run, path)
  const [files, setFiles] = useState<string[]>([])
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    let here = true
    call('runFiles', run, step.id).then((all) => here && setFiles(all), () => {})
    return () => void (here = false)
  }, [])
  const title = path.endsWith('/prompt.md') ? `What ${step.name} was sent` : path.split('/').at(-1)!
  return (
    <section aria-label={title}>
      <div className="split head">
        <h3 className="file">{title}</h3>
        <div className="acts flat">
          {files.length > 2 && (
            <select aria-label={`All files of ${step.name}`} value={path} onChange={(e) => onLook(e.target.value)}>
              {files.map((f) => (
                <option key={f} value={f}>
                  {fileTitle(step, f)}
                </option>
              ))}
            </select>
          )}
          {text !== null && (
            <button
              className="btn"
              onClick={() =>
                void navigator.clipboard.writeText(text).then(() => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 2000)
                })
              }
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
        </div>
      </div>
      {error ? <p className="err">{error}</p> : path.endsWith(`/${CHANGES}`) ? <Diff text={text ?? ''} /> : <pre className="paper">{text}</pre>}
    </section>
  )
}

/** Code changes, with new lines in green and removed ones in red. */
export function Diff({ text }: { text: string }) {
  const kind = (line: string): string =>
    /^(diff |index |\+\+\+|---|new file|deleted file|similarity|rename )/.test(line) ? 'info' : line[0] === '+' ? 'plus' : line[0] === '-' ? 'minus' : line.startsWith('@@') ? 'info' : ''
  const blocks: { kind: string; lines: string[] }[] = []
  for (const line of text.split('\n')) {
    const now = kind(line)
    if (blocks.at(-1)?.kind === now) blocks.at(-1)!.lines.push(line)
    else blocks.push({ kind: now, lines: [line] })
  }
  return (
    <pre className="paper diff" tabIndex={0}>
      {blocks.map((b, i) => (
        <span key={i} className={b.kind}>
          {b.lines.join('\n') + (i < blocks.length - 1 ? '\n' : '')}
        </span>
      ))}
    </pre>
  )
}

/** What a step has written so far. With `still`, the page does not follow it. */
export function LiveText({ step, live, still }: { step: AiState; live: Live | undefined; still: boolean }) {
  const end = useRef<HTMLDivElement>(null)
  const height = useRef(Infinity)
  // Keeps the newest line in view, unless the person scrolled up to read, or a question waits at the top.
  // It looks at the height before the new lines came in. Many at once would otherwise count as scrolled up.
  useEffect(() => {
    const page = end.current?.closest('.page')
    if (!page) return
    const before = Math.min(height.current, page.scrollHeight)
    if (!still && before - page.scrollTop - page.clientHeight < 160) page.scrollTop = page.scrollHeight
    height.current = page.scrollHeight
  }, [live?.text])
  const waiting = live?.asks.length ? `Waiting for your answer${live.asks.length > 1 ? ` to ${many(live.asks.length, 'question')}` : ''}` : ''
  return (
    <section aria-label={`${step.name} so far`}>
      <div className="split head">
        <h3 className="file">{step.writes}</h3>
        <span className="small dim" role="status">
          {waiting || live?.notice || (live?.text ? 'Writing' : 'Waiting for the first words. Models often think for a while first.')}
        </span>
      </div>
      {live?.text && <pre className="paper">{live.text}</pre>}
      <div ref={end} />
    </section>
  )
}
