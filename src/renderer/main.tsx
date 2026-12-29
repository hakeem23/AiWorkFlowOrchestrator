import './zod' // First, before anything that makes a schema.
import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { saveNow } from './client'
import '@xyflow/react/dist/base.css'
import './app.css'

/** Shows a mistake in a screen instead of an empty window. Runs go on, because they do not live in the page. */
class Safety extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError = (error: Error) => ({ error })
  override render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="page">
        <h2>This window ran into a problem</h2>
        <p className="lead">Your workflows are safe. The problem was: {this.state.error.message}</p>
        <button className="btn main" onClick={() => void saveNow().then(() => location.reload())}>
          Reload
        </button>
      </div>
    )
  }
}

createRoot(document.getElementById('root')!).render(
  <Safety>
    <App />
  </Safety>
)
