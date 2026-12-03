import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter'
import '@fontsource-variable/source-serif-4'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import './styles.css'

const root = createRoot(document.getElementById('root')!)

// Configuration errors (a missing board address) surface as a page, not a blank screen.
import('./App')
  .then(({ App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
    // Starts the Aztec engine (PXE, account, contract) once the page is up, so it is ready by the time the voter registers or votes.
    // A failure is kept by the flow that needs the engine, which starts it again.
    const idle = window.requestIdleCallback ?? ((callback: () => void) => setTimeout(callback, 1500))
    idle(() => void import('./lib/aztec').then(({ getClient }) => getClient()).catch((error) => console.warn('The Aztec engine did not start', error)))
  })
  .catch((error: unknown) =>
    root.render(
      <div className="container" style={{ padding: '64px 24px' }}>
        <h1>CRISP Signal is not configured</h1>
        <p className="muted" style={{ marginTop: 12 }}>
          {error instanceof Error ? error.message : String(error)}
        </p>
      </div>,
    ),
  )
