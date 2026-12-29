import { useState } from 'react'
import type { ExportFile, ImportPreview } from '../shared/api'
import { unique, stepProblem, type StoredWorkflow } from '../shared/workflow'
import { setupFor, useApp } from './App'
import { Dialog, Err, Field, WorkButton, useWork } from './bits'
import { call } from './client'
import { many } from './format'

export function NewDialog({ onClose }: { onClose(): void }) {
  const { data, reload, openWorkflow } = useApp()
  const free = (text: string): string => unique(text, data.workflows.map((w) => w.name))
  const [name, setName] = useState(() => free('New workflow'))
  const [from, setFrom] = useState('')
  const template = data.templates.find((t) => t.id === from)
  const { error, setError, run } = useWork()
  const create = (): Promise<void> =>
    run(async () => {
      if (!name.trim()) throw new Error('Enter a name.')
      const empty = { name: name.trim(), instructions: '', folder: '', skills: [], memory: false, start: { type: 'manual' as const, fields: [] }, steps: [] }
      const { id } = await (template ? call('createFromTemplate', template.id, name.trim()) : call('createWorkflow', empty))
      await reload()
      onClose()
      openWorkflow(id)
    })
  return (
    <Dialog title="New workflow" close="Cancel" onClose={onClose}>
      <form onSubmit={(e) => e.preventDefault()}>
        <Field label="Name" hint="Its folder gets the same name." error={error}>
          {(id) => (
            <input
              id={id}
              type="text"
              dir="auto"
              maxLength={120}
              autoFocus
              onFocus={(e) => e.target.select()}
              value={name}
              onChange={(e) => {
                setName(e.target.value)
                setError('')
              }}
            />
          )}
        </Field>
        <Field label="Start with" hint={template?.about}>
          {(id) => (
            <select
              id={id}
              value={from}
              onChange={(e) => {
                const next = data.templates.find((t) => t.id === e.target.value)
                // A name that the person typed stays.
                if (name === free(template?.name ?? 'New workflow')) setName(free(next?.name ?? 'New workflow'))
                setFrom(e.target.value)
              }}
            >
              <option value="">An empty workflow</option>
              {data.templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <div className="acts">
          <WorkButton className="btn main" busy="Creating" work={create}>
            Create
          </WorkButton>
        </div>
      </form>
    </Dialog>
  )
}

/** Asks the questions of the workflow before it starts. */
export function RunDialog({ fields, onRun, onClose }: { fields: string[]; onRun(answers: string[]): Promise<void>; onClose(): void }) {
  const [answers, setAnswers] = useState(() => fields.map(() => ''))
  const { error, setError, run } = useWork()
  return (
    <Dialog title="Before it starts" close="Cancel" onClose={onClose}>
      {fields.map((label, i) => (
        <Field key={i} label={label}>
          {(id) => (
            <textarea
              id={id}
              className="low"
              dir="auto"
              autoFocus={i === 0}
              value={answers[i]}
              onChange={(e) => {
                setAnswers(answers.with(i, e.target.value))
                setError('')
              }}
            />
          )}
        </Field>
      ))}
      <Err text={error} />
      <div className="acts">
        <WorkButton
          className="btn main"
          busy="Starting"
          work={() =>
            run(async () => {
              if (answers.every((a) => !a.trim())) throw new Error('Enter something for the first step to work with.')
              await onRun(answers)
            })
          }
        >
          Run
        </WorkButton>
      </div>
    </Dialog>
  )
}

const MAX_SHOWN = 200_000

export function ExportDialog({ file: first, workflow, onClose }: { file: ExportFile; workflow: StoredWorkflow; onClose(): void }) {
  const { say } = useApp()
  const { error, run } = useWork()
  const [id, setId] = useState<string | null>(workflow.id)
  const [file, setFile] = useState(first)
  return (
    <Dialog title="Export" onClose={onClose}>
      <Field label="What to export" hint="API keys, sign-ins, project folders, memory and past runs are never included.">
        {(box) => (
          <select
            id={box}
            value={id === null ? 'all' : 'one'}
            onChange={(e) => {
              const next = e.target.value === 'all' ? null : workflow.id
              setId(next)
              void run(async () => setFile(await call('exportFile', next)))
            }}
          >
            <option value="one">This workflow: {workflow.name}</option>
            <option value="all">Everything: all workflows, skills, connections, tool rules and general instructions</option>
          </select>
        )}
      </Field>
      {file.key && (
        <Err text={`Your instructions or skills contain something that looks like a key (${file.key}...). Remove it before you share this file.`} />
      )}
      <pre className="tall" tabIndex={0} aria-label="File contents">
        {file.text.length > MAX_SHOWN ? `${file.text.slice(0, MAX_SHOWN)}\n\n(And ${file.text.length - MAX_SHOWN} more characters. The file has all of them.)` : file.text}
      </pre>
      <Err text={error} />
      <div className="acts">
        <WorkButton
          className="btn main"
          busy="Saving"
          work={() =>
            run(async () => {
              const path = await call('saveExport', id)
              if (!path) return
              onClose()
              say(`Saved to ${path}`)
            })
          }
        >
          Save {file.name}
        </WorkButton>
      </div>
    </Dialog>
  )
}

export function ImportDialog({ preview, onClose }: { preview: ImportPreview; onClose(): void }) {
  const { data, reload, openWorkflow, say } = useApp()
  const [replace, setReplace] = useState(() => preview.workflows.map(() => false))
  const [choices, setChoices] = useState<Record<string, string>>(() =>
    Object.fromEntries(preview.connections.map((c) => [c.id, c.match ?? (c.canAdd ? 'new' : '')]))
  )
  const [general, setGeneral] = useState(false)
  const { error, setError, run } = useWork()

  const apply = (): Promise<void> =>
    run(async () => {
      const open = preview.connections.find((c) => !choices[c.id])
      if (open) throw new Error(`Choose a connection for ${open.name}.`)
      const ids = await call('applyImport', { replace, connections: choices, general })
      const now = await reload()
      onClose()
      openWorkflow(ids[0]!)
      const added = now.workflows.filter((w) => ids.includes(w.id))
      const fix = added.flatMap((w) => w.steps.filter((s) => stepProblem(w, s, setupFor(now, w.id)))).length
      say(
        `Imported ${added.length === 1 ? added[0]!.name : many(added.length, 'workflow')}.` +
          (fix ? ` ${many(fix, 'step')} ${fix === 1 ? 'needs' : 'need'} a fix before you run.` : '')
      )
    })

  return (
    <Dialog title={`Import ${preview.file}`} close="Cancel" onClose={onClose}>
      <h3>Workflows</h3>
      {preview.workflows.map((w, i) => (
        <div key={i} className="row">
          <span>
            {w.name}{' '}
            <span className="dim small">{many(w.steps, 'step')}</span>
          </span>
          {w.exists && (
            <select
              aria-label={`You already have ${w.name}`}
              value={replace[i] ? 'replace' : 'both'}
              onChange={(e) => setReplace(replace.with(i, e.target.value === 'replace'))}
            >
              <option value="both">Keep both</option>
              <option value="replace">Replace mine</option>
            </select>
          )}
        </div>
      ))}
      {preview.connections.length > 0 && <h3>Connections</h3>}
      {preview.connections.map((c) => (
        <div key={c.id}>
          <div className="row">
            <span>
              {c.name} {c.address && <span className="dim small">{c.address}</span>}
            </span>
            <select
              aria-label={`Connection to use for ${c.name}`}
              value={choices[c.id]}
              onChange={(e) => {
                setChoices({ ...choices, [c.id]: e.target.value })
                setError('')
              }}
            >
              {!choices[c.id] && <option value="">Choose a connection</option>}
              {data.connections.map((mine) => (
                <option key={mine.id} value={mine.id}>
                  Use {mine.name}
                </option>
              ))}
              {c.canAdd && <option value="new">Add it, sign in later</option>}
            </select>
          </div>
          {c.leavesComputer && choices[c.id] === 'new' && (
            <p className="err">Steps on this connection send their text to {c.address}. Add it only if you trust that server.</p>
          )}
        </div>
      ))}
      {preview.general && (
        <label className="check">
          <input type="checkbox" checked={general} onChange={(e) => setGeneral(e.target.checked)} />
          <span>Also replace my tool rules, and the instructions on my Settings screen</span>
        </label>
      )}
      {preview.notes.map((note) => (
        <p key={note} className="small">
          {note}
        </p>
      ))}
      <Err text={error} />
      <div className="acts">
        <WorkButton className="btn main" busy="Importing" work={apply}>
          Import
        </WorkButton>
      </div>
    </Dialog>
  )
}
