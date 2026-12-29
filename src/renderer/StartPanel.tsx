import { useEffect, useRef, useState } from 'react'
import type { FolderInfo } from '../shared/api'
import { givenNotes, type Note } from '../shared/memory'
import { Every } from '../shared/schedule'
import { questions, setStart, usesProject, workflowProblem, type Start } from '../shared/workflow'
import { setupFor, useApp } from './App'
import { CheckedInput, Choices, Dialog, Err, Field, WorkButton, useWork } from './bits'
import { BAR, call, saveNow, saveSoon } from './client'
import { many, when } from './format'
import { More, PickFolder, SkillFields, nameProblem, skillNames } from './parts'

/** The settings of the whole workflow. `tried` is true after Run was pressed with something missing here. */
export function StartPanel({ tried }: { tried: boolean }) {
  const { workflow, data, edit, reload, attempt, say } = useApp()
  const { id, name, instructions, skills } = workflow!
  const problem = workflowProblem(workflow!, setupFor(data, id))
  return (
    <>
      <h2 className="title">Start</h2>
      <CheckedInput label="Workflow name" value={name} check={nameProblem} onChange={(text) => edit({ ...workflow!, name: text })} />
      <HowItStarts />
      <Field label="Instructions for the whole workflow" hint="Every step gets these.">
        {(box) => (
          <textarea id={box} dir="auto" value={instructions} onChange={(e) => edit({ ...workflow!, instructions: e.target.value })} />
        )}
      </Field>
      <ProjectFolder missing={tried && !workflow!.folder && workflow!.steps.some(usesProject)} />
      <div className="more">
        <More title="Skills for every step" now={skillNames(skills)} open={problem?.field === 'skills'}>
          <SkillFields
            picked={skills}
            onChange={(next) => edit({ ...workflow!, skills: next })}
            hint="Every step knows what these are for, and opens them when it needs them."
            error={problem?.field === 'skills' ? problem.text : ''}
          />
        </More>
        <Memory />
      </div>
      <div className="foot">
        <button className="btn" onClick={() => void attempt(() => call('openFolder', { workflowId: id }))}>
          Open folder
        </button>
        <button
          className="btn"
          onClick={() =>
            void attempt(async () => {
              await saveNow()
              if (!(await call('removeWorkflow', id))) return
              await reload()
              say(`${name} is in the Recycle Bin.`)
            })
          }
        >
          Delete workflow
        </button>
      </div>
    </>
  )
}

const FIRST: { [T in Start['type']]: Extract<Start, { type: T }> } = {
  manual: { type: 'manual', fields: [] },
  schedule: { type: 'schedule', every: '15 minutes', at: '08:00', since: null }
}

function HowItStarts() {
  const { workflow, data, edit } = useApp()
  const { id, start } = workflow!
  const [typed, setTyped] = useState<string | null>(null)
  // Looking at the other way to start must not lose what was entered for this one.
  const before = useRef(FIRST)
  const set = (next: Start): void => edit({ id, ...setStart(workflow!, next) })
  const switchTo = (type: Start['type']): void => {
    before.current = { ...before.current, [start.type]: start }
    set(type === 'schedule' ? { ...before.current.schedule, since: null } : before.current.manual)
  }
  const how = (
    <Choices
      label="How it starts"
      value={start.type}
      options={[['manual', 'When I press Run'], ['schedule', 'On a schedule']]}
      onChange={switchTo}
    />
  )
  if (start.type === 'manual') {
    return (
      <>
        {how}
        <Field label="What to ask for when it starts" hint="One question per line. Leave it empty to start right away.">
          {(box) => (
            <textarea
              id={box}
              className="low"
              dir="auto"
              value={typed ?? questions(workflow!).join('\n')}
              onChange={(e) => {
                setTyped(e.target.value)
                const fields = e.target.value.split('\n').map((line) => line.trim().slice(0, 200)).filter(Boolean).slice(0, 10)
                set({ type: 'manual', fields })
              }}
              onBlur={() => setTyped(null)}
            />
          )}
        </Field>
      </>
    )
  }

  const now = (): string => new Date().toISOString()
  // Another time counts from now on. Otherwise a run could start right away, because the new time was already missed.
  const change = (part: Partial<typeof start>): void => {
    set({ ...start, since: start.since && now(), ...part })
    void saveNow() // The next start comes from the app, as soon as it knows the new time.
  }
  const view = data.schedules[id]
  return (
    <>
      {how}
      <div className="two">
        <Field label="Every">
          {(box) => (
            <select id={box} value={start.every} onChange={(e) => change({ every: e.target.value as Every })}>
              {Every.options.map((every) => (
                <option key={every}>{every}</option>
              ))}
            </select>
          )}
        </Field>
        {start.every === '1 day' && (
          <Field label="At">
            {(box) => <input id={box} type="time" value={start.at} onChange={(e) => e.target.value && change({ at: e.target.value })} />}
          </Field>
        )}
      </div>
      <div className="f">
        <label className="check">
          <input type="checkbox" checked={!!start.since} onChange={(e) => change({ since: e.target.checked ? now() : null })} />
          <span>Schedule is on</span>
        </label>
        {start.since && view?.next && (
          <p className="small" role="status">
            Next start: {when(view.next)}
          </p>
        )}
        {start.since && <Err text={view?.problem} />}
        <p className="small dim">
          {start.since
            ? `It only starts while this app runs. You can close the window: the app then stays ${BAR}.`
            : 'While it is off, it only starts when you press Run.'}
        </p>
      </div>
    </>
  )
}

function ProjectFolder({ missing }: { missing: boolean }) {
  const { workflow, edit } = useApp()
  const { folder } = workflow!
  const [info, setInfo] = useState<FolderInfo | null>(null)
  useEffect(() => {
    let here = true
    setInfo(null)
    if (folder) void call('lookAtFolder', folder).then((found) => here && setInfo(found), () => {})
    return () => void (here = false)
  }, [folder])
  return (
    <fieldset className="f">
      <legend>Project folder</legend>
      {folder ? (
        <>
          <p className="file">{folder}</p>
          {info && !info.problem && (
            <p className="small dim">
              {info.git
                ? `Steps that change files work in a separate copy, made from the last commit${info.branch ? ` on ${info.branch}` : ''}.` +
                  (info.dirty ? ' It does not have your changes that are not committed yet.' : '')
                : 'Git has no commits here, so steps can only read this folder.'}
            </p>
          )}
          <Err text={info?.problem} />
        </>
      ) : (
        <p className="small dim">Only for steps that work with a project, such as code. Your own copy of it never changes.</p>
      )}
      <Err text={missing ? 'A step uses the project folder. Pick it here.' : ''} />
      <div className="acts tight">
        <PickFolder>{folder ? 'Change folder' : 'Pick folder'}</PickFolder>
        {folder && (
          <button className="btn" onClick={() => edit({ ...workflow!, folder: '' })}>
            Remove
          </button>
        )}
      </div>
    </fieldset>
  )
}

function Memory() {
  const { workflow, edit } = useApp()
  const { id, memory } = workflow!
  const [notes, setNotes] = useState<Note[]>([])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    let here = true
    void saveNow().then(() => call('notes', id)).then((found) => here && setNotes(found), () => {})
    return () => void (here = false)
  }, [open])
  return (
    <More title="Memory" now={notes.length ? many(notes.length, 'note') : 'empty'} open={false}>
      <p className="small dim gap">Notes that every step gets in every run, for example who your customers are.</p>
      <label className="check">
        <input type="checkbox" checked={memory} onChange={(e) => edit({ ...workflow!, memory: e.target.checked })} />
        <span>
          Steps may suggest notes
          <span className="dim small block">You see them at the end of a run. Only what you keep is remembered.</span>
        </span>
      </label>
      <div className="acts tight">
        <button className="btn" onClick={() => setOpen(true)}>
          {notes.length ? 'Show notes' : 'Add a note'}
        </button>
      </div>
      {open && <NotesDialog workflowId={id} first={notes} onClose={() => setOpen(false)} />}
    </More>
  )
}

function NotesDialog({ workflowId, first, onClose }: { workflowId: string; first: Note[]; onClose(): void }) {
  const [notes, setNotes] = useState(first)
  const [text, setText] = useState('')
  const { error, setError, run } = useWork()
  const tooMany = givenNotes(notes).length < notes.length
  return (
    <Dialog title="Notes of this workflow" onClose={onClose}>
      <p className="small dim">Every step gets all of these. Changes are saved as you type.</p>
      {notes.map((note, i) => (
        <div key={note.id} className="note">
          <div className="f">
            <textarea
              aria-label={`Note ${i + 1}`}
              className="low"
              dir="auto"
              value={note.text}
              onChange={(e) => {
                const next = e.target.value
                setNotes(notes.with(i, { ...note, text: next }))
                if (next.trim()) saveSoon(`note ${workflowId}/${note.id}`, () => call('saveNote', workflowId, note.id, next))
              }}
            />
            <Err text={note.text.trim() ? '' : 'A note cannot be empty. Remove it instead.'} />
          </div>
          <button
            className="btn"
            aria-label={`Remove note ${i + 1}`}
            onClick={() =>
              void run(async () => {
                await saveNow() // A change that is saved later would bring the note back.
                setNotes(await call('removeNote', workflowId, note.id))
              })
            }
          >
            Remove
          </button>
        </div>
      ))}
      <Err text={tooMany ? 'These notes are too long together. Steps only get the newest ones.' : ''} />
      <Field label="Add a note" error={error}>
        {(id) => (
          <textarea
            id={id}
            className="low"
            dir="auto"
            autoFocus={!first.length}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setError('')
            }}
          />
        )}
      </Field>
      <WorkButton
        busy="Adding"
        work={() =>
          run(async () => {
            await saveNow()
            setNotes(await call('addNote', workflowId, text))
            setText('')
          })
        }
      >
        Add
      </WorkButton>
    </Dialog>
  )
}
