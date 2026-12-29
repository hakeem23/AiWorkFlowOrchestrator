import { useRef } from 'react'
import { firstPick } from '../shared/connection'
import { MAX_BRANCHES, following, inPlace, isBlock, lineOf, samePlace } from '../shared/flow'
import { findTool, toolRef, toolTitle } from '../shared/tool'
import {
  ANSWERS,
  DEFAULT_TRIES,
  addBranch,
  aiBefore,
  backTo,
  branchProblem,
  changesProject,
  editStep,
  fileNameProblem,
  filesBefore,
  hasInside,
  isAi,
  matchIdToName,
  moveStep,
  questionsFor,
  removeBranch,
  removeStep,
  renameBranch,
  renameOutput,
  setAsks,
  setTools,
  setType,
  stepProblem,
  usesProject,
  type AiStep,
  type ApprovalStep,
  type Block,
  type ConditionStep,
  type Problem,
  type Step,
  type Workflow
} from '../shared/workflow'
import { setupFor, useApp } from './App'
import { StartPanel } from './StartPanel'
import { CheckedInput, Err, Field, ModelFields } from './bits'
import { many } from './format'
import { More, PickFolder, SkillFields, nameProblem, skillNames } from './parts'

const numberProblem = (low: number, high: number, whole = false) => (text: string) =>
  Number(text) >= low && Number(text) <= high && (!whole || Number.isInteger(Number(text)))
    ? ''
    : `Enter a ${whole ? 'whole ' : ''}number from ${low} to ${high}.`

/** The settings of what is selected in the diagram. `tried` is true after Run was pressed with something missing here. */
export function Panel({ tried, onPreview }: { tried: boolean; onPreview(step: AiStep): void }) {
  const { workflow, selected } = useApp()
  const step = workflow!.steps.find((s) => s.id === selected.id)
  if (step) return <StepPanel step={step} tried={tried} onPreview={onPreview} />
  return <StartPanel key={workflow!.id} tried={tried} />
}

const WHAT: [Step['type'], string][] = [
  ['ai', 'A model works'],
  ['approval', 'I read and approve'],
  ['condition', 'A question decides how to go on'],
  ['parallel', 'Several branches run at the same time']
]

function StepPanel({ step, tried, onPreview }: { step: Step; tried: boolean; onPreview(step: AiStep): void }) {
  const { workflow, data, selected, select, follow, edit } = useApp()
  const { id, ...content } = workflow!
  const change = (next: Workflow): void => edit({ id, ...next })
  const problem = stepProblem(content, step, setupFor(data, id))
  const index = content.steps.findIndex((s) => s.id === step.id)

  // Looking at the other choices must not lose what was typed for the model. This keeps the workflow from before the first
  // switch, and what it was after the last one, or '' when something else was changed in between.
  const before = useRef(new Map<string, { workflow: Workflow; id: string; after: string }>())
  const switchTo = (type: Step['type']): void => {
    const kept = before.current.get(step.id)
    const old = kept?.workflow.steps.find((s) => s.id === kept.id)
    const same = !kept || JSON.stringify(content) === kept.after
    if (kept && same && old?.type === type) {
      before.current.delete(step.id)
      change(kept.workflow)
      return follow(kept.id)
    }
    let next = matchIdToName(setType(content, step.id, type, firstPick(data.connections)), step.id)
    if (type === 'ai' && old && isAi(old)) {
      const { connection, model, effort, instructions, skills, tools, asks, mayEnd, limits } = old
      const edited = editStep(next.workflow, next.id, { connection, model, effort, instructions, skills, asks, mayEnd, limits })
      next = { id: next.id, workflow: setTools(edited, next.id, tools) }
    }
    const first = kept && !isAi(step) ? kept : { workflow: content, id: step.id }
    before.current.set(next.id, { ...first, after: same ? JSON.stringify(next.workflow) : '' })
    change(next.workflow)
    follow(next.id)
  }
  const full = hasInside(content, step.id)
  const isOpen = (type: Step['type']): boolean =>
    type === step.type || (full ? type === 'condition' || type === 'parallel' : type !== 'approval' || aiBefore(content, step.id).length > 0)

  return (
    <>
      <CheckedInput
        label={step.type === 'condition' ? 'Question' : 'Name'}
        value={step.name}
        check={nameProblem}
        hint={step.type === 'condition' ? 'For example: Is it urgent?' : ''}
        error={tried && problem?.field === 'question' ? problem.text : ''}
        focus={selected.fresh ? selected.pick : 0}
        onChange={(name) => change(editStep(content, step.id, { name }))}
        onDone={() => {
          const next = matchIdToName(content, step.id)
          if (next.id === step.id) return
          const kept = before.current.get(step.id)
          if (kept) before.current.set(next.id, kept)
          change(next.workflow)
          follow(next.id)
        }}
      />
      <Field label="What happens here" hint={full ? 'For the other choices, first move or delete the steps in the branches.' : ''}>
        {(box) => (
          <select id={box} value={step.type} onChange={(e) => switchTo(e.target.value as Step['type'])}>
            {WHAT.map(([type, text]) => (
              <option key={type} value={type} disabled={!isOpen(type)}>
                {text}
              </option>
            ))}
          </select>
        )}
      </Field>
      {step.type === 'ai' && <AiFields {...{ step, content, change, problem, tried, onPreview }} />}
      {step.type === 'approval' && <ApprovalFields {...{ step, content, change, problem }} />}
      {step.type === 'condition' && <ConditionFields {...{ step, content, change, problem }} />}
      {isBlock(step) && <BranchFields {...{ step, content, change, problem, tried }} />}
      <div className="foot">
        <MoveButton by={-1} {...{ step, content, change }}>
          Move up
        </MoveButton>
        <MoveButton by={1} {...{ step, content, change }}>
          Move down
        </MoveButton>
        <button
          className="btn push"
          onClick={() => {
            change(removeStep(content, step.id))
            select((content.steps[index + 1] ?? content.steps[index - 1])?.id ?? 'start')
          }}
        >
          Delete step
        </button>
      </div>
      {full && <p className="small dim">If you delete it, the steps in its branches stay, one after the other.</p>}
    </>
  )
}

interface Fields<S extends Step> {
  step: S
  content: Workflow
  change(next: Workflow): void
  problem: Problem | null
}

function MoveButton({ step, content, change, by, children }: Omit<Fields<Step>, 'problem'> & { by: -1 | 1; children: string }) {
  const next = moveStep(content, step.id, by)
  return (
    <button className="btn" disabled={next === content} onClick={() => change(next)}>
      {children}
    </button>
  )
}

/** A list of earlier steps to go back to. */
function StepSelect({ id, value, steps, onChange }: { id: string; value: string | null; steps: AiStep[]; onChange(id: string): void }) {
  const known = steps.some((s) => s.id === value)
  return (
    <select id={id} value={known ? value! : ''} onChange={(e) => onChange(e.target.value)}>
      {!known && <option value="">Pick one</option>}
      {steps.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  )
}

function ConditionFields({ step, content, change, problem }: Fields<ConditionStep>) {
  const models = aiBefore(content, step.id)
  const decides = models.find((s) => s.id === step.decides)
  const lost = step.decides && !decides
  const file = filesBefore(content, step.id).at(-1)
  return (
    <Field
      label="Who answers it"
      hint={
        decides
          ? `${decides.name} gets the question too, and writes the answer at the end of ${decides.writes}.`
          : `The run waits here until you pick an answer.${file?.from ? ` It shows you ${file.name}.` : ''}`
      }
      error={problem?.field === 'decides' ? problem.text : ''}
    >
      {(id) => (
        <select id={id} value={lost ? '?' : (step.decides ?? '')} onChange={(e) => change(editStep(content, step.id, { decides: e.target.value || null }))}>
          {lost && <option value="?">Pick one</option>}
          <option value="">Me</option>
          {models.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      )}
    </Field>
  )
}

/** The names of the branches. In a condition, these are the possible answers. */
function BranchFields({ step, content, change, problem, tried }: Fields<Block> & { tried: boolean }) {
  const asks = step.type === 'condition'
  const word = asks ? 'Answer' : 'Branch'
  const isUsed = (branch: string): boolean => inPlace(content.steps, { step: step.id, branch }).length > 0
  const removable = step.branches.length > 2
  return (
    <fieldset className="f">
      <legend>{asks ? 'Answers' : 'Branches'}</legend>
      <p className="small dim">
        {asks
          ? 'Each answer is a branch in the diagram, and the run takes only one. An answer without steps goes straight on.'
          : `They all start together. What comes after them waits until all are done.${
              content.steps.some(usesProject) ? ' Steps that change the project folder still take turns.' : ''
            }`}
      </p>
      {step.branches.map((branch, i) => (
        <div key={i} className="note">
          <CheckedInput
            label={`${word} ${i + 1}`}
            quiet
            value={branch}
            check={(text) => branchProblem(step, branch, text)}
            onChange={(name) => change(renameBranch(content, step.id, branch, name))}
          />
          {removable && (
            <button
              className="btn"
              aria-label={`Remove ${branch}`}
              disabled={isUsed(branch)}
              onClick={() => change(removeBranch(content, step.id, branch))}
            >
              Remove
            </button>
          )}
        </div>
      ))}
      {problem?.field === 'branches' && (tried ? <Err text={problem.text} /> : <p className="small dim">{problem.text}</p>)}
      {removable && step.branches.some(isUsed) && <p className="small dim">One that has steps cannot be removed.</p>}
      {step.branches.length < MAX_BRANCHES && (
        <div className="acts tight">
          <button className="btn" onClick={() => change(addBranch(content, step.id))}>
            {asks ? 'Add an answer' : 'Add a branch'}
          </button>
        </div>
      )}
    </fieldset>
  )
}

function ApprovalFields({ step, content, change, problem }: Fields<ApprovalStep>) {
  const set = (part: Partial<ApprovalStep>): void => change(editStep(content, step.id, part))
  const targets = backTo(content, step.id)
  const files = filesBefore(content, step.id).filter((f) => f.from)
  const known = files.some((f) => f.path === step.shows)
  return (
    <>
      <p className="small dim gap">
        The run waits here until you have read the file. You can also change it{targets.length ? ', or send it back with notes' : ''}.
      </p>
      <Field label="File to show me" error={problem?.field === 'shows' ? problem.text : ''}>
        {(id) => (
          <select id={id} value={known ? step.shows! : ''} onChange={(e) => set({ shows: e.target.value })}>
            {!known && <option value="">Pick one</option>}
            {files.map((f) => (
              <option key={f.path} value={f.path}>
                {f.name} from {f.from}
              </option>
            ))}
          </select>
        )}
      </Field>
      {(targets.length > 0 || step.onReject) && (
        <Field
          label="If I send it back, repeat from"
          hint="That step gets your notes, and everything after it runs again."
          error={problem?.field === 'back' ? problem.text : ''}
        >
          {(id) => <StepSelect id={id} value={step.onReject} steps={targets} onChange={(onReject) => set({ onReject })} />}
        </Field>
      )}
    </>
  )
}

function AiFields(props: Fields<AiStep> & { tried: boolean; onPreview(step: AiStep): void }) {
  const { step, content, change, problem, tried, onPreview } = props
  const { data, selected } = useApp()
  const set = (part: Partial<AiStep>): void => change(editStep(content, step.id, part))
  const files = filesBefore(content, step.id)
  // Links to files that no earlier step writes, for example after an import.
  const lost = step.reads.filter((path) => !files.some((f) => f.path === path)).map((path) => ({ path, name: path, from: 'missing' }))
  const earlier = backTo(content, step.id)
  const back = earlier.find((s) => s.id === step.onFail?.goTo)
  // A step that finds nothing to do ends its branch if others run next to it, and the whole run if not.
  const line = lineOf(content.steps, step)
  const next = following(content.steps, step)
  const isLast = !next || !samePlace(lineOf(content.steps, next), line)
  const wrong = (field: Problem['field']): string => (problem?.field === field ? problem.text : '')
  return (
    <>
      <ModelFields value={step} onChange={set} connections={data.connections} problem={problem} />
      <Field label="Instructions" error={tried ? wrong('instructions') : ''}>
        {(box) => (
          <textarea
            id={box}
            key={selected.pick}
            className="high"
            dir="auto"
            placeholder="What should this step do?"
            value={step.instructions}
            onChange={(e) => set({ instructions: e.target.value })}
          />
        )}
      </Field>
      {questionsFor(content, step.id).map((question) => (
        <p key={question.id} className="small dim under">
          It also answers "{question.name}" at the end of its file.
        </p>
      ))}
      <button className="btn" onClick={() => onPreview(step)}>
        Preview full prompt
      </button>
      <div className="more">
        <More title="Files" now={`writes ${step.writes}`} open={!!wrong('files')}>
          <fieldset className="f">
            <legend>Reads</legend>
            {!files.length && !lost.length && <p className="dim small">No earlier step writes a file.</p>}
            {[...files, ...lost].map((file) => (
              <label key={file.path} className="check">
                <input
                  type="checkbox"
                  checked={step.reads.includes(file.path)}
                  onChange={(e) => {
                    const wanted = e.target.checked ? [...step.reads, file.path] : step.reads.filter((r) => r !== file.path)
                    const order = [...files, ...lost].map((f) => f.path)
                    set({ reads: wanted.sort((a, b) => order.indexOf(a) - order.indexOf(b)) })
                  }}
                />
                <span>
                  <span className={file.from ? 'file' : undefined}>{file.name}</span>
                  {file.from && <span className="dim small"> {file.from}</span>}
                </span>
              </label>
            ))}
            <Err text={wrong('files')} />
          </fieldset>
          <CheckedInput
            label="Writes"
            className="file"
            value={step.writes}
            check={fileNameProblem}
            onChange={(name) => change(renameOutput(content, step.id, name))}
          />
        </More>
        <More title="Skills" now={skillNames(step.skills)} open={!!wrong('skills')}>
          <SkillFields
            picked={step.skills}
            onChange={(skills) => set({ skills })}
            hint={`This step gets their full text.${content.skills.length ? ` Like every step, it can also open ${content.skills.join(', ')}.` : ''}`}
            error={wrong('skills')}
          />
        </More>
        <More
          title="Tools"
          now={many(Object.keys(step.tools).length, 'tool').replace(/^0 tools$/, 'none')}
          open={!!wrong('tools') || !!wrong('folder')}
        >
          <ToolFields step={step} onChange={(tools) => change(setTools(content, step.id, tools))} />
          <Err text={wrong('tools') || wrong('folder')} />
          {wrong('folder') && (
            <div className="acts tight">
              <PickFolder>Pick folder</PickFolder>
            </div>
          )}
        </More>
        <More title="Questions to you" now={step.asks ? 'can ask' : 'none'} open={!!wrong('asks')}>
          <label className="check">
            <input type="checkbox" checked={step.asks} onChange={(e) => change(setAsks(content, step.id, e.target.checked))} />
            <span>This step can ask me questions</span>
          </label>
          <p className="small dim">
            It asks when something important is unclear, or when its instructions say so. It waits for your answer and then goes on. Later steps
            can read {ANSWERS}.
          </p>
          <Err text={wrong('asks')} />
        </More>
        {(earlier.length > 0 || step.onFail) && (
          <More
            title="If it finds problems"
            now={step.onFail ? `back to ${back?.name ?? 'a missing step'}` : 'not a check'}
            open={!!wrong('check')}
          >
            <label className="check">
              <input
                type="checkbox"
                checked={!!step.onFail}
                onChange={(e) => {
                  // Most checks are about the step that did the work.
                  const goTo = (earlier.findLast(changesProject) ?? earlier.at(-1))!.id
                  set({ onFail: e.target.checked ? { goTo, maxTimes: DEFAULT_TRIES } : null, mayEnd: false })
                }}
              />
              <span>This step checks earlier work</span>
            </label>
            {step.onFail && (
              <>
                <Field label="Go back to" hint="That step gets what was found, and everything after it runs again." error={wrong('check')}>
                  {(id) => <StepSelect id={id} value={step.onFail!.goTo} steps={earlier} onChange={(goTo) => set({ onFail: { ...step.onFail!, goTo } })} />}
                </Field>
                <CheckedInput
                  label="Ask me after this many failed tries"
                  type="number"
                  value={String(step.onFail.maxTimes)}
                  check={numberProblem(1, 10, true)}
                  onChange={(text) => set({ onFail: { ...step.onFail!, maxTimes: Number(text) } })}
                />
              </>
            )}
          </More>
        )}
        {(step.mayEnd || (!step.onFail && !isLast)) && (
          <More title="If there is nothing to do" now={step.mayEnd ? `the ${line ? 'branch' : 'run'} ends` : 'goes on anyway'} open={false}>
            <label className="check">
              <input type="checkbox" checked={step.mayEnd} onChange={(e) => set({ mayEnd: e.target.checked })} />
              <span>End the {line ? 'branch' : 'run'} after this step</span>
            </label>
            <p className="small dim">For example when there is no new email. The step decides that from your instructions.</p>
          </More>
        )}
        <More title="Limits" now={`${many(step.limits.maxMinutes, 'minute')}, $${step.limits.maxCostUsd}`} open={false}>
          <div className="two">
            <CheckedInput
              label="Minutes"
              type="number"
              value={String(step.limits.maxMinutes)}
              check={numberProblem(1, 1440)}
              onChange={(text) => set({ limits: { ...step.limits, maxMinutes: Number(text) } })}
            />
            <CheckedInput
              label="Dollars"
              type="number"
              value={String(step.limits.maxCostUsd)}
              check={numberProblem(0.01, 1000)}
              onChange={(text) => set({ limits: { ...step.limits, maxCostUsd: Number(text) } })}
            />
          </div>
          <p className="small dim">
            The step stops when it reaches one of these. Waiting for you does not count. The cost is an estimate at API prices, also when you
            use a plan.
          </p>
        </More>
      </div>
    </>
  )
}

function ToolFields({ step, onChange }: { step: AiStep; onChange(tools: AiStep['tools']): void }) {
  const { data, go } = useApp()
  const { services } = data
  return (
    <>
      {Object.entries(step.tools).map(([ref, rule]) => {
        const title = toolTitle(services, ref)
        const { tool } = findTool(services, ref)
        return (
          <div key={ref} className="row">
            <span title={tool?.description}>{title}</span>
            {tool?.sends ? (
              <span className="small dim">Always asks you</span>
            ) : (
              <select aria-label={`Rule for ${title}`} value={rule} onChange={(e) => onChange({ ...step.tools, [ref]: e.target.value as 'allow' | 'ask' })}>
                <option value="allow">Allow</option>
                <option value="ask">Ask me</option>
              </select>
            )}
            <button
              className="btn text small"
              aria-label={`Remove ${title}`}
              onClick={() => onChange(Object.fromEntries(Object.entries(step.tools).filter(([other]) => other !== ref)))}
            >
              Remove
            </button>
          </div>
        )
      })}
      <Field label="Add a tool" hint="This step cannot use any other tool.">
        {(id) => (
          <select
            id={id}
            value=""
            onChange={(e) => {
              const { rule } = findTool(services, e.target.value).tool!
              onChange({ ...step.tools, [e.target.value]: rule === 'allow' ? 'allow' : 'ask' })
            }}
          >
            <option value="">Pick one</option>
            {services.map((service) => {
              const free = service.tools.filter((t) => t.rule !== 'block' && !(toolRef(service.id, t.name) in step.tools))
              return (
                free.length > 0 && (
                  <optgroup key={service.id} label={service.name}>
                    {free.map((t) => (
                      <option key={t.name} value={toolRef(service.id, t.name)}>
                        {t.title}
                      </option>
                    ))}
                  </optgroup>
                )
              )
            })}
          </select>
        )}
      </Field>
      {services.length === 1 && (
        <button className="btn" onClick={() => go('tools')}>
          Connect Gmail, Jira or another service
        </button>
      )}
    </>
  )
}
