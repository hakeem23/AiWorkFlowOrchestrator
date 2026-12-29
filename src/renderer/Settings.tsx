import { useEffect, useState } from 'react'
import { useApp } from './App'
import { Field } from './bits'
import { BAR, MAC, call } from './client'

export function Settings() {
  const { data, setGeneral, attempt } = useApp()
  const [startup, setStartup] = useState<boolean | null>(null)
  useEffect(() => void attempt(async () => setStartup(await call('startup'))), [])
  return (
    <div className="page">
      <h2>Settings</h2>
      <p className="lead">Changes are saved as you type.</p>
      <Field label="Instructions for every workflow" hint="Every step of every workflow gets these, before the instructions of its own workflow.">
        {(id) => <textarea id={id} className="high" dir="auto" value={data.general} onChange={(e) => setGeneral(e.target.value)} />}
      </Field>
      <div className="f">
        <label className="check">
          <input
            type="checkbox"
            checked={startup === true}
            disabled={startup === null}
            onChange={(e) => {
              const on = e.target.checked
              setStartup(on)
              void attempt(async () => setStartup(await call('setStartup', on)))
            }}
          />
          <span>{MAC ? 'Open at login' : 'Start with Windows'}</span>
        </label>
        <p className="small dim">
          {startup === null
            ? 'Only the installed app can do this.'
            : `The app then starts without its window, as an icon ${BAR}. That way your schedules run without opening it first.`}
        </p>
      </div>
      <div className="head">
        <h3>Your files</h3>
      </div>
      <div className="list">
        <div className="item">
          <div className="grow">
            <span className="file">{data.folder}</span>
            <div className="small dim">Workflows, runs and results are normal files here. You can read, copy or back them up.</div>
          </div>
          <button className="btn" onClick={() => void attempt(() => call('openFolder'))}>
            Open folder
          </button>
        </div>
      </div>
    </div>
  )
}
