import { useState } from 'react'
import type { ExportFile, ImportPreview } from '../shared/api'
import { firstPick, type ConnectionView } from '../shared/connection'
import type { Spot } from '../shared/flow'
import { toolTitle } from '../shared/tool'
import { PROJECT_EDIT, PROJECT_RUN } from '../shared/tool'
import { addStep, changesProject, questions, stepProblem, usesProject, workflowProblem, type AiStep } from '../shared/workflow'
import { needsYou, setupFor, useApp } from './App'
import { Canvas } from './Canvas'
import { Panel } from './Panel'
import { Dialog } from './bits'
import { call, saveNow } from './client'
import { ExportDialog, ImportDialog, NewDialog, RunDialog } from './dialogs'

type Open =
  | { is: 'new' }
  | { is: 'run' }
  | { is: 'preview'; step: AiStep; system: string; prompt: string }
  | { is: 'export'; file: ExportFile }
  | { is: 'import'; preview: ImportPreview }

export function Workflows() {
  const { data, workflow, lives, selected, select, openWorkflow, edit, openRun, addRun, attempt, go } = useApp()
  const [open, setOpen] = useState<Open | null>(null)
  /** The step or workflow that Run was pressed for although something is missing. */
  const [tried, setTried] = useState('')
  const close = (): void => setOpen(null)

  const importFile = (): Promise<void> =>
    attempt(async () => {
      const preview = await call('openImport')
      if (preview) setOpen({ is: 'import', preview })
    })
  const dialogs = (
    <>
      {open?.is === 'new' && <NewDialog onClose={close} />}
      {open?.is === 'import' && <ImportDialog preview={open.preview} onClose={close} />}
    </>
  )

  const broken = data.broken.map((text) => (
    <p key={text} className="err strip" role="alert">
      {text}
    </p>
  ))
  if (!workflow) {
    const connected = data.connections.some((c) => c.ready)
    return (
      <div className="page">
        <h2>Workflows</h2>
        <p className="lead">
          A workflow is a list of steps. Each step is done by the model you pick, and its result is a file that the next steps can read.
        </p>
        {broken}
        <div className="acts">
          {!connected && (
            <button className="btn main" onClick={() => go('models')}>
              Connect a model
            </button>
          )}
          <button className={connected ? 'btn main' : 'btn'} onClick={() => setOpen({ is: 'new' })}>
            New workflow
          </button>
          <button className="btn" onClick={() => void importFile()}>
            Import
          </button>
        </div>
        {dialogs}
      </div>
    )
  }

  const { id, ...content } = workflow
  const mine = data.runs.filter((r) => r.workflowId === id)
  const running = mine.find((r) => r.status === 'running')
  const waiting = mine.find((r) => needsYou(r, lives))
  const start = async (answers: string[]): Promise<void> => {
    await saveNow()
    const run = await call('startRun', workflow.id, answers)
    close()
    addRun(run)
    openRun(run)
  }
  const pressRun = (): void => {
    if (!workflow.steps.length) return setTried(workflow.id)
    const setup = setupFor(data, workflow.id)
    const bad = workflow.steps.find((s) => stepProblem(workflow, s, setup))
    // The project folder belongs to the whole workflow, so it is picked under Start.
    const onStart = workflowProblem(workflow, setup) || (bad && stepProblem(workflow, bad, setup)!.field === 'folder')
    const at = onStart ? 'start' : (bad?.id ?? '')
    setTried(at)
    if (at) select(at)
    else if (questions(workflow).length) setOpen({ is: 'run' })
    else void attempt(() => start([]))
  }
  const add = (spot: Spot): void => {
    const added = addStep(workflow, spot, firstPick(data.connections))
    edit({ id: workflow.id, ...added.workflow })
    select(added.id, true)
  }

  return (
    <>
      <div className="bar">
        <select aria-label="Workflow" value={workflow.id} onChange={(e) => openWorkflow(e.target.value)}>
          {data.workflows.map((w) => (
            <option key={w.id} value={w.id}>
              {w.name}
            </option>
          ))}
        </select>
        <button className="btn" onClick={() => setOpen({ is: 'new' })}>
          New workflow
        </button>
        <button className="btn" onClick={() => void importFile()}>
          Import
        </button>
        <button
          className="btn"
          onClick={() =>
            void attempt(async () => {
              await saveNow()
              setOpen({ is: 'export', file: await call('exportFile', workflow.id) })
            })
          }
        >
          Export
        </button>
        <span className="push acts flat">
          {waiting && (
            <button className="btn wait" onClick={() => openRun(waiting)}>
              A run waits for you
            </button>
          )}
          {running ? (
            running !== waiting && (
              <button className="btn" onClick={() => openRun(running)}>
                Show run
              </button>
            )
          ) : (
            <button className="btn main" onClick={pressRun}>
              Run
            </button>
          )}
        </span>
      </div>
      {broken}
      <div className="editor">
        <Canvas onAdd={add} askForStep={tried === workflow.id} />
        <aside className="side" aria-label="Settings">
          <Panel
            tried={tried === selected.id}
            onPreview={(step) =>
              void attempt(async () => {
                await saveNow() // The notes of the workflow are part of it.
                setOpen({ is: 'preview', step, ...(await call('preview', id, content, step.id)) })
              })
            }
          />
        </aside>
      </div>
      {dialogs}
      {open?.is === 'run' && <RunDialog fields={questions(workflow)} onRun={start} onClose={close} />}
      {open?.is === 'export' && <ExportDialog file={open.file} workflow={workflow} onClose={close} />}
      {open?.is === 'preview' && <Preview {...open} onClose={close} />}
    </>
  )
}

/** Shows exactly what the model will get, made by the same code that a run uses. */
function Preview({ step, system, prompt, onClose }: { step: AiStep; system: string; prompt: string; onClose(): void }) {
  const { data } = useApp()
  const connection = data.connections.find((c) => c.id === step.connection)
  const tools = Object.keys(step.tools).map((ref) => toolTitle(data.services, ref))
  return (
    <Dialog title={`Prompt for ${step.name}`} onClose={onClose}>
      <h3>Instructions</h3>
      <pre tabIndex={0}>{system}</pre>
      <h3>Message</h3>
      <pre tabIndex={0}>{prompt}</pre>
      {tools.length > 0 && (
        <>
          <h3>Tools</h3>
          <p>{tools.join(', ')}. The model also gets the description of each.</p>
        </>
      )}
      <p className="small dim">{connection && addedTo(step, connection)}</p>
    </Dialog>
  )
}

/** What a model gets besides what the app wrote, because of the program that the step runs in. */
function addedTo(step: AiStep, { provider, signIn }: ConnectionView): string {
  // Everything there is to read and change comes from this app here, so only the notes differ.
  const build =
    provider === 'grok' && signIn === 'plan'
      ? 'Grok Build adds notes of its own with the date, the type of this computer, the path of an empty temporary folder, how to call tools, and a rule about writing style. ' +
        'It also asks the same model for a short title that nobody sees.'
      : ''
  if (!usesProject(step)) {
    if (build) return build
    if (provider !== 'claude' || signIn !== 'plan') return ''
    return 'Claude Code adds a short note of its own with the date, the type of this computer and the path of an empty temporary folder.'
  }
  const rules = 'If the project has rules for AI models in AGENTS.md or CLAUDE.md, they are added as files.'
  const reading = 'The model also gets tools to list, read and search the files of the project.'
  if (provider === 'grok') {
    const more = [step.tools[PROJECT_EDIT] && 'change files', step.tools[PROJECT_RUN] && 'run commands'].filter(Boolean).join(' and ')
    return `${rules} ${reading}${more ? ` It can also ${more} with tools of this app.` : ''} ${build}`.trim()
  }
  if (provider !== 'openai') return `${rules} This step runs in Claude Code, which puts its own instructions for working with code before the ones above.`
  if (!changesProject(step)) return `${rules} ${reading}`
  return (
    `${rules} ${reading} This step runs in Codex, which puts its own instructions for working with code before the ones above. ` +
    'The app adds a few lines after them that say how files are changed in this step, and whether commands can run.'
  )
}
