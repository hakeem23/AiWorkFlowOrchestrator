import { useEffect, useRef, type ReactNode } from 'react'
import { skillsFor } from '../shared/skill'
import { useApp } from './App'
import { Err } from './bits'
import { call } from './client'

// What the settings of a step and those of a whole workflow have in common.

export const nameProblem = (text: string): string => (!text.trim() ? 'Enter a name.' : text.trim().length > 120 ? 'Use a shorter name.' : '')

/**
 * A part of the panel that is closed at first. Opens by itself to show a problem, but does not close when that is fixed.
 * It stays as it is when another step is picked, so that steps can be compared.
 */
export function More({ title, now, open, children }: { title: string; now: string; open: boolean; children: ReactNode }) {
  const { selected } = useApp()
  const box = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (open) box.current!.open = true
  }, [open, selected.pick])
  return (
    <details ref={box}>
      <summary>
        {title} <span>{now}</span>
      </summary>
      <div>{children}</div>
    </details>
  )
}

/** Asks for the project folder of the open workflow. */
export function PickFolder({ children }: { children: ReactNode }) {
  const { workflow, edit, attempt } = useApp()
  return (
    <button
      className="btn"
      onClick={() =>
        void attempt(async () => {
          const folder = await call('pickFolder')
          if (folder) edit({ ...workflow!, folder })
        })
      }
    >
      {children}
    </button>
  )
}

export const skillNames = (names: string[]): string => names.join(', ') || 'none'

interface SkillProps {
  picked: string[]
  onChange(names: string[]): void
  hint: string
  error: string
}

export function SkillFields({ picked, onChange, hint, error }: SkillProps) {
  const { data, workflow, go } = useApp()
  const skills = skillsFor(data.skills, workflow!.id)
  // Links to skills that are gone, for example after they were removed from the library.
  const lost = picked.filter((name) => !skills.some((s) => s.name === name)).map((name) => ({ name, description: '', problem: 'Missing' }))
  return (
    <fieldset className="f">
      <legend className="vh">Skills</legend>
      {[...skills, ...lost].map((s) => (
        <label key={s.name} className="check">
          <input
            type="checkbox"
            checked={picked.includes(s.name)}
            onChange={(e) => onChange(e.target.checked ? [...picked, s.name] : picked.filter((name) => name !== s.name))}
          />
          <span>
            {s.name}
            <span className="dim small clamp" dir="auto" title={s.description}>
              {s.problem || s.description}
            </span>
          </span>
        </label>
      ))}
      <Err text={error} />
      <p className="small dim">{skills.length || lost.length ? hint : 'Know-how that you write once and use in any step, for example how your emails sound.'}</p>
      <div className="acts tight">
        <button className="btn" onClick={() => go('skills')}>
          {skills.length ? 'Open Skills' : 'Add a skill'}
        </button>
      </div>
    </fieldset>
  )
}
