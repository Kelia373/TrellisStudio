/**
 * Settings → Experimental → Model API providers: the endpoints the
 * experimental OpenCode channel can run a model channel through.
 *
 * A provider is an endpoint plus a model list; its key goes to the host vault
 * and is never read back (the row shows whether one is stored). "Test" asks the
 * host whether it could start the channel right now — the answer covers the
 * OpenCode version, the stored key and whether the isolated config is writable.
 */

import { useCallback, useEffect, useId, useState } from 'react'
import { toast } from 'sonner'
import { Edit, KeyRound, Plus, Trash2 } from '@/components/icons'
import { SettingsEmptyState } from '@/components/settings/SettingsEmptyState'
import { SettingsCard, SettingsGroup } from '@/components/settings/SettingsGroup'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import {
  type ApiProviderKind,
  type ApiProviderView,
  deleteApiProvider,
  discoverModels,
  listApiProviders,
  PROVIDER_KIND_LABEL,
  readinessMessage,
  saveApiProvider,
  verifyApiProvider
} from '@/lib/api-providers'

/** The editor's fields, as typed. Models are one per line. */
interface ProviderDraft {
  id?: string
  name: string
  kind: ApiProviderKind
  baseUrl: string
  models: string
  defaultModel: string
  apiKey: string
  hasApiKey: boolean
  /** An explicit "remove the stored key": an empty field alone keeps it. */
  clearKey: boolean
}

const EMPTY_DRAFT: ProviderDraft = {
  name: '',
  kind: 'openai-compatible',
  baseUrl: '',
  models: '',
  defaultModel: '',
  apiKey: '',
  hasApiKey: false,
  clearKey: false
}

/** Radix Select reserves the empty string: "no default" needs a value. */
const NO_DEFAULT = '__none__'

/** A saved provider as an editable draft. The key field always starts empty. */
export function draftOf(provider: ApiProviderView): ProviderDraft {
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    models: provider.models.join('\n'),
    defaultModel: provider.defaultModel ?? '',
    apiKey: '',
    hasApiKey: provider.hasApiKey,
    clearKey: false
  }
}

/** One model per line, trimmed, blanks dropped. */
function modelsOf(draft: ProviderDraft): string[] {
  return draft.models
    .split('\n')
    .map((model) => model.trim())
    .filter(Boolean)
}

/**
 * What the dialog refuses before a round-trip, mirroring the host's own checks:
 * a name, an http(s) URL, and a default that is one of the listed models.
 */
export function draftErrors(draft: ProviderDraft): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!draft.name.trim()) errors.name = 'A provider needs a name.'
  if (!/^https?:\/\/.+/.test(draft.baseUrl.trim())) {
    errors.baseUrl = 'The base URL must start with http:// or https://.'
  }
  const models = modelsOf(draft)
  if (models.length === 0) errors.models = 'List the models this endpoint serves, one per line.'
  if (draft.defaultModel.trim() && !models.includes(draft.defaultModel.trim())) {
    errors.defaultModel = 'The default model must be one of the listed models.'
  }
  return errors
}

export function OpenCodeProviderSettings(): React.JSX.Element {
  const [providers, setProviders] = useState<ApiProviderView[]>([])
  const [loading, setLoading] = useState(true)
  const [editor, setEditor] = useState<ProviderDraft | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  /** The last Test verdict per provider id. */
  const [verdicts, setVerdicts] = useState<Record<string, string>>({})

  const refresh = useCallback(async (): Promise<void> => {
    const outcome = await listApiProviders()
    setLoading(false)
    if (!outcome.ok) {
      toast.error('Could not read the API providers', { description: outcome.message })
      return
    }
    setProviders(outcome.data ?? [])
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const test = async (provider: ApiProviderView): Promise<void> => {
    setBusyId(provider.id)
    const outcome = await verifyApiProvider(provider.id)
    setBusyId(null)
    const text = outcome.ok && outcome.data ? readinessMessage(outcome.data) : outcome.message
    setVerdicts((current) => ({ ...current, [provider.id]: text ?? 'Not ready.' }))
  }

  const remove = async (provider: ApiProviderView): Promise<void> => {
    setBusyId(provider.id)
    const outcome = await deleteApiProvider(provider.id)
    setBusyId(null)
    if (!outcome.ok) {
      toast.error(`Could not delete ${provider.name}`, { description: outcome.message })
      return
    }
    setVerdicts((current) => {
      const next = { ...current }
      delete next[provider.id]
      return next
    })
    await refresh()
    toast.success(`Deleted ${provider.name} and its key`)
  }

  const save = async (draft: ProviderDraft): Promise<boolean> => {
    const outcome = await saveApiProvider({
      id: draft.id,
      name: draft.name.trim(),
      kind: draft.kind,
      baseUrl: draft.baseUrl.trim(),
      models: modelsOf(draft),
      defaultModel: draft.defaultModel.trim() || null,
      // Omitted keeps the stored key; an explicit clear sends the empty string.
      apiKey: draft.clearKey ? '' : draft.apiKey ? draft.apiKey : undefined
    })
    if (!outcome.ok) {
      toast.error('Could not save the provider', { description: outcome.message })
      return false
    }
    await refresh()
    return true
  }

  const addButton = (
    <Button type="button" variant="secondary" size="xs" onClick={() => setEditor(EMPTY_DRAFT)}>
      <Plus size={12} /> Add provider
    </Button>
  )

  if (loading && providers.length === 0) return <div className="contents" />

  return (
    <div className="contents">
      {providers.length === 0 && !loading ? (
        <SettingsEmptyState
          icon={<KeyRound size={20} />}
          title="No API providers"
          description="Add an OpenAI-compatible or Anthropic provider. Its models appear in the chat model picker."
          action={addButton}
        />
      ) : (
        <SettingsGroup
          title={providers.length === 1 ? '1 provider' : `${providers.length} providers`}
          description="Keys go to this host's vault. A reply only ever says whether one is stored."
          actions={addButton}
        >
          <SettingsCard>
            {providers.map((provider) => (
              <ProviderRow
                key={provider.id}
                provider={provider}
                busy={busyId === provider.id}
                verdict={verdicts[provider.id]}
                onEdit={() => setEditor(draftOf(provider))}
                onTest={() => void test(provider)}
                onDelete={() => void remove(provider)}
              />
            ))}
          </SettingsCard>
        </SettingsGroup>
      )}
      {editor && (
        <ProviderDialog
          key={editor.id ?? 'add'}
          draft={editor}
          onSave={save}
          onClose={() => setEditor(null)}
        />
      )}
    </div>
  )
}

/** One saved provider: its endpoint, and whether a key is stored. */
function ProviderRow({
  provider,
  busy,
  verdict,
  onEdit,
  onTest,
  onDelete
}: {
  provider: ApiProviderView
  busy: boolean
  verdict?: string
  onEdit: () => void
  onTest: () => void
  onDelete: () => void
}): React.JSX.Element {
  const meta = [PROVIDER_KIND_LABEL[provider.kind], provider.defaultModel]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="flex flex-col gap-1 py-3 pl-4 pr-2.5">
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium leading-4 text-foreground">
            {provider.name}
          </div>
          <div
            className="fade-end mt-0.5 text-xs leading-4 text-muted-foreground"
            title={`${provider.baseUrl} · ${meta}`}
          >
            <span className="font-mono">{provider.baseUrl}</span>
            <span> · {meta}</span>
          </div>
        </div>
        <span className="shrink-0 text-xs text-muted-foreground">
          {provider.hasApiKey ? 'Key saved' : 'No key'}
        </span>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={busy}
          onClick={onTest}
          aria-label={`Test ${provider.name}`}
        >
          Test
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="size-7 text-muted-foreground"
          onClick={onEdit}
          aria-label={`Edit ${provider.name}`}
          title="Edit"
        >
          <Edit size={14} />
        </Button>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="size-7 text-muted-foreground"
          disabled={busy}
          onClick={onDelete}
          aria-label={`Delete ${provider.name}`}
          title="Delete"
        >
          <Trash2 size={14} />
        </Button>
      </div>
      {verdict && (
        <p className="text-xs leading-4 text-muted-foreground" role="status">
          {verdict}
        </p>
      )}
    </div>
  )
}

/** The add/edit dialog: the endpoint, its models, and a write-only key field. */
function ProviderDialog({
  draft,
  onSave,
  onClose
}: {
  draft: ProviderDraft
  onSave: (draft: ProviderDraft) => Promise<boolean>
  onClose: () => void
}): React.JSX.Element {
  const fieldId = useId()
  const [form, setForm] = useState<ProviderDraft>(draft)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [discovering, setDiscovering] = useState(false)
  const models = modelsOf(form)

  const update = (patch: Partial<ProviderDraft>): void => {
    setForm((current) => ({ ...current, ...patch }))
    setErrors({})
  }

  const submit = async (): Promise<void> => {
    const found = draftErrors(form)
    setErrors(found)
    if (Object.keys(found).length > 0) return
    setSaving(true)
    const saved = await onSave(form)
    setSaving(false)
    if (saved) onClose()
  }

  /**
   * Ask the provider for its model list. A saved provider uses its stored key;
   * a new one sends the key once. A failure is a toast, not a dead end: the
   * user can still type the ids.
   */
  const discover = async (): Promise<void> => {
    const baseUrl = form.baseUrl.trim()
    if (!baseUrl) {
      toast.error('Add the base URL first')
      return
    }
    const useStoredKey = Boolean(form.id) && form.hasApiKey && !form.apiKey
    if (!useStoredKey && !form.apiKey) {
      toast.error('Add the API key first')
      return
    }
    setDiscovering(true)
    const outcome = await discoverModels(
      useStoredKey && form.id
        ? { providerId: form.id }
        : { kind: form.kind, baseUrl, apiKey: form.apiKey }
    )
    setDiscovering(false)
    if (!outcome.ok) {
      toast.error('Could not read the models', { description: outcome.message })
      return
    }
    const found = outcome.data ?? []
    if (found.length === 0) {
      toast.error('The provider returned no models')
      return
    }
    update({ models: found.join('\n') })
    toast.success(found.length === 1 ? 'Found 1 model' : `Found ${found.length} models`)
  }

  const errorText = (key: string): React.JSX.Element | null =>
    errors[key] ? (
      <p id={`${fieldId}-${key}-error`} className="text-xs text-destructive">
        {errors[key]}
      </p>
    ) : null

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{draft.id ? 'Edit provider' : 'New provider'}</DialogTitle>
          <DialogDescription>
            Trellis stores the endpoint and the models; OpenCode 2.x runs the model channel with
            them.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-name`} className="text-xs">
              Name
            </Label>
            <Input
              id={`${fieldId}-name`}
              value={form.name}
              onChange={(event) => update({ name: event.target.value })}
              placeholder="e.g. Work relay"
              aria-invalid={Boolean(errors.name)}
              className="h-9"
            />
            {errorText('name')}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-kind`} className="text-xs">
              API
            </Label>
            <Select
              value={form.kind}
              onValueChange={(value) => update({ kind: value as ApiProviderKind })}
            >
              <SelectTrigger id={`${fieldId}-kind`} className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="openai-compatible">OpenAI-compatible</SelectItem>
                <SelectItem value="anthropic">Anthropic</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-url`} className="text-xs">
              Base URL
            </Label>
            <Input
              id={`${fieldId}-url`}
              value={form.baseUrl}
              onChange={(event) => update({ baseUrl: event.target.value })}
              placeholder="https://api.example.com/v1"
              className="h-9 font-mono"
              aria-invalid={Boolean(errors.baseUrl)}
            />
            {errorText('baseUrl')}
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={`${fieldId}-models`} className="text-xs">
                Models
              </Label>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={discovering}
                onClick={() => void discover()}
              >
                {discovering ? 'Discovering…' : 'Discover models'}
              </Button>
            </div>
            <Textarea
              id={`${fieldId}-models`}
              value={form.models}
              onChange={(event) => update({ models: event.target.value })}
              placeholder={'gpt-5\ngpt-5-mini'}
              rows={3}
              aria-invalid={Boolean(errors.models)}
              className="font-mono text-xs"
            />{' '}
            <p className="text-xs text-muted-foreground">
              One model id per line. Discover fills this from the provider.
            </p>
            {errorText('models')}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-default`} className="text-xs">
              Default model <span className="font-normal text-muted-foreground">(optional)</span>
            </Label>
            <Select
              value={form.defaultModel || NO_DEFAULT}
              onValueChange={(value) => update({ defaultModel: value === NO_DEFAULT ? '' : value })}
              disabled={models.length === 0}
            >
              <SelectTrigger id={`${fieldId}-default`} className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_DEFAULT}>First listed model</SelectItem>
                {models.map((model) => (
                  <SelectItem key={model} value={model}>
                    {model}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {errorText('defaultModel')}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${fieldId}-key`} className="text-xs">
              API key{' '}
              <span className="font-normal text-muted-foreground">
                {form.hasApiKey ? '(saved; leave empty to keep it)' : '(optional here)'}
              </span>
            </Label>
            <Input
              id={`${fieldId}-key`}
              type="password"
              autoComplete="off"
              value={form.clearKey ? '' : form.apiKey}
              onChange={(event) => update({ apiKey: event.target.value, clearKey: false })}
              disabled={form.clearKey}
              placeholder={form.hasApiKey ? 'Unchanged' : 'sk-…'}
              className="h-9 font-mono"
            />
            <p className="text-xs text-muted-foreground">
              Stored in this host&apos;s vault, never shown again. Leaving the field empty keeps a
              saved key.
            </p>
            {form.hasApiKey && (
              <Button
                type="button"
                size="xs"
                variant={form.clearKey ? 'destructive' : 'ghost'}
                aria-pressed={form.clearKey}
                onClick={() => update({ clearKey: !form.clearKey, apiKey: '' })}
              >
                {form.clearKey ? 'Key will be removed' : 'Remove saved key'}
              </Button>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={() => void submit()} disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
