import { useEffect } from 'react'
import { DirectoryPicker } from '@/components/DirectoryPicker'
import { ServerSetupGate } from '@/components/setup/ServerSetupGate'
import { usePreventAltMenu } from '@/hooks/use-prevent-alt-menu'
import { isTauriContext } from '@/lib/tauri-runtime'
import { getWebAuthToken } from '@/lib/web-auth-token'
import { checkWebSetupGate } from '@/lib/web-setup-gate'
import { useRuneFallbackNotice } from './pages/app-preferences/rune-fallback-notice'
import { AppShell } from './shell/AppShell'
import { createAppRouter } from './shell/app-router'

// Web-only host effects injected into the shared shell. Desktop mounts its
// own set in TauriApp.tsx.
function WebHostEffects(): null {
  usePreventAltMenu()
  useRuneFallbackNotice()
  return null
}

// gh-1105: a `#token=` fragment bootstraps web auth (the setup/reconfigure
// restart lands the browser on `/#token=…`; operators can also paste it).
// Resolve+strip it BEFORE the router evaluates — otherwise the hash router
// claims `token=…` as a route and the app lands on the 404 page.
getWebAuthToken()

const router = createAppRouter()

const App = () => {
  // gh-1105: probe the public `/health` endpoint for `setupRequired` once at
  // web boot. When the server is in setup mode the ServerSetupGate below
  // swaps the whole app tree for the onboarding wizard, so effects/router
  // never mount there. The gate's hook self-primes too — this explicit call
  // keeps detection independent of the gate component's internals.
  useEffect(() => {
    checkWebSetupGate()
  }, [])

  return (
    <AppShell
      router={router}
      whatsNewEnabled={isTauriContext()}
      hostEffects={<WebHostEffects />}
      // Web/remote only: in-app directory picker registered with dialogApi so
      // NewProjectModal's Browse button works without a native dialog.open.
      hostContent={!isTauriContext() ? <DirectoryPicker /> : null}
      wrapContent={(content) => <ServerSetupGate>{content}</ServerSetupGate>}
    />
  )
}

export default App
