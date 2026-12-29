import { useState } from 'react'
import { skillNameProblem, skillsFor, type SkillText, type SkillView } from '../shared/skill'
import { usesSkill } from '../shared/workflow'
import { useApp } from './App'
import { Dialog, Err, Field, WorkButton, useWork } from './bits'
import { call, saveNow } from './client'

/** What the dialog is open for: a new skill, or one with its text. */
type Open = { skill: SkillView | null } & SkillText

export function Skills() {
  const { data, setSkills, say, attempt } = useApp()
  const [open, setOpen] = useState<Open | null>(null)
  const add = (): Promise<void> =>
    attempt(async () => {
      const found = await call('importSkill', '')
      if (!found) return
      setSkills(found.skills)
      say(`Added ${found.added.join(', ')}. Pick ${found.added.length === 1 ? 'it' : 'them'} under Skills in a step.`)
    })
  return (
    <div className="page">
      <h2>Skills</h2>
      <p className="lead">Know-how that you write once and use in any step, with any model. For example how your emails sound.</p>
      {data.skills.length > 0 && (
        <div className="list">
          {data.skills.map((s) => (
            <Item key={`${s.owner}/${s.name}`} skill={s} onEdit={(text) => setOpen({ skill: s, ...text })} />
          ))}
        </div>
      )}
      <div className="acts">
        <button className="btn main" onClick={() => setOpen({ skill: null, description: '', text: '' })}>
          New skill
        </button>
        <WorkButton busy="Adding" work={add}>
          Add from a folder
        </WorkButton>
      </div>
      <p className="small dim below">
        A skill is a folder with a file called SKILL.md. Many AI tools use this format, so you can add skills that others wrote. Read them
        first: models follow what they say.
      </p>
      {open && <SkillDialog {...open} onClose={() => setOpen(null)} />}
    </div>
  )
}

function Item({ skill: s, onEdit }: { skill: SkillView; onEdit(text: SkillText): void }) {
  const { data, setSkills, attempt } = useApp()
  const users = data.workflows.filter((w) => usesSkill(w, s.name) && skillsFor(data.skills, w.id).includes(s))
  const owner = s.owner && `Only for ${data.workflows.find((w) => w.id === s.owner)?.name ?? s.owner}`
  const used = !users.length ? 'Not used yet' : owner ? '' : `Used in ${users.map((w) => w.name).join(', ')}`
  const ref = { name: s.name, owner: s.owner }
  return (
    <div className="item">
      <div className="grow">
        <b>{s.name}</b>
        <div className="small dim clamp" dir="auto" title={s.description}>
          {s.description}
        </div>
        <div className="small dim">{[owner, used].filter(Boolean).join('. ')}</div>
        {s.scripts && <div className="small dim">It comes with programs. This app never runs them, and models only read them as text.</div>}
        <Err text={s.problem} />
      </div>
      <button className="btn" aria-label={`Edit ${s.name}`} onClick={() => void attempt(async () => onEdit(await call('readSkill', ref)))}>
        Edit
      </button>
      <button className="btn" aria-label={`Open the folder of ${s.name}`} onClick={() => void attempt(() => call('openFolder', { skill: ref }))}>
        Open folder
      </button>
      <button
        className="btn"
        aria-label={`Remove ${s.name}`}
        onClick={() =>
          void attempt(async () => {
            await saveNow() // The question names the workflows that use it.
            setSkills(await call('removeSkill', ref))
          })
        }
      >
        Remove
      </button>
    </div>
  )
}

function SkillDialog({ skill, onClose, ...before }: Open & { onClose(): void }) {
  const { data, setSkills, say } = useApp()
  const [name, setName] = useState('')
  const [owner, setOwner] = useState('')
  const [description, setDescription] = useState(before.description)
  const [text, setText] = useState(before.text)
  const { error, setError, run } = useWork()
  const save = (): Promise<void> =>
    run(async () => {
      const change = { description, text }
      if (skill) setSkills(await call('saveSkill', { name: skill.name, owner: skill.owner }, change))
      else {
        const problem = skillNameProblem(name.trim())
        if (problem) throw new Error(problem)
        setSkills(await call('createSkill', { name: name.trim(), owner }, change))
        say(`Added ${name.trim()}. Pick it under Skills in a step.`)
      }
      onClose()
    })
  return (
    <Dialog title={skill ? skill.name : 'New skill'} close="Cancel" onClose={onClose}>
      <form onSubmit={(e) => e.preventDefault()} onChange={() => setError('')}>
        {!skill && (
          <div className="two">
            <Field label="Name" hint="Small letters, numbers and hyphens, such as email-tone.">
              {(id) => <input id={id} type="text" spellCheck={false} maxLength={64} autoFocus value={name} onChange={(e) => setName(e.target.value)} />}
            </Field>
            <Field label="Who can use it">
              {(id) => (
                <select id={id} value={owner} onChange={(e) => setOwner(e.target.value)}>
                  <option value="">All workflows</option>
                  {data.workflows.map((w) => (
                    <option key={w.id} value={w.id}>
                      Only {w.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          </div>
        )}
        <Field label="When it is useful" hint="Models read this to decide whether they open it.">
          {(id) => (
            <input
              id={id}
              type="text"
              dir="auto"
              maxLength={1024}
              placeholder="Use this when you write an email to a customer."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          )}
        </Field>
        <Field label="What a model should know or do">
          {(id) => <textarea id={id} className="doc" dir="auto" value={text} onChange={(e) => setText(e.target.value)} />}
        </Field>
        {!!skill?.files.length && (
          <p className="small dim">
            It also has: {skill.files.slice(0, 8).join(', ')}
            {skill.files.length > 8 && ` and ${skill.files.length - 8} more`}. You find them in its folder.
          </p>
        )}
        <Err text={error} />
        <div className="acts">
          <WorkButton className="btn main" busy="Saving" work={save}>
            {skill ? 'Save' : 'Add skill'}
          </WorkButton>
        </div>
      </form>
    </Dialog>
  )
}
