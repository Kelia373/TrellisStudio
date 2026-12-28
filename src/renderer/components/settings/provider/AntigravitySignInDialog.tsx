import type { AntigravityAccountView } from '@shared/types/antigravity-accounts.types'
import { Dialog, DialogContent } from '@/components/ui/dialog'
import { AntigravitySignInRun } from './AntigravitySignInStep'

/**
 * Sign in an existing Antigravity account: the "Sign in" step of the Add account
 * dialog on its own. Cancel, X and Escape stop the sign-in agent while it runs;
 * a failed sign-in shows its reason and the method pick comes back.
 */
export function AntigravitySignInDialog({
  account,
  onClose,
  onSignedIn
}: {
  account: AntigravityAccountView | null
  onClose: () => void
  onSignedIn: (account: AntigravityAccountView) => Promise<void>
}): React.JSX.Element {
  return (
    <Dialog
      open={account !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="max-h-[90dvh] gap-5 overflow-y-auto overscroll-contain sm:max-w-[400px]">
        {/* The content unmounts on close, so each open starts at the method pick. */}
        {account && (
          <AntigravitySignInRun
            account={account}
            onRunningChange={() => undefined}
            onSignedIn={() => void onSignedIn(account)}
            onCancel={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
