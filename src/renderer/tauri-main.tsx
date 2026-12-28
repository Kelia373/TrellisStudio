import { createRoot } from 'react-dom/client'
import { installGlobalErrorForwarding } from './lib/log-api'
import TauriApp from './TauriApp'
// Import fontsource CSS as Vite CSS modules so its relative .woff2 URLs are
// resolved and emitted as local build assets.
import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/inter/wght-italic.css'
import 'streamdown/styles.css'
import './index.css'

// Desktop entry runs its own bootstrap (not main.tsx): register the same
// window.onerror / unhandledrejection forwarding so production crashes land in
// the host log file. Idempotent and a no-op outside a browser.
installGlobalErrorForwarding()

createRoot(document.getElementById('root')!).render(<TauriApp />)
