/**
 * Plain-English labels for catalog states and reasons (SPEC CAP-4). Values in
 * a reason (`transport`, `name`, `registryType`, `registry`, `runtimeHint`) come from the
 * registry entry; React renders them as text, never markup.
 */

import type {
  McpCatalogReason,
  McpCatalogRunner,
  McpCatalogState,
  McpCatalogStatus
} from '@shared/types/mcp-catalog.types'
import { translateText } from '@/lib/i18n'
import type { AppLanguage } from '@/types/settings'

export const MCP_CATALOG_STATE_LABEL: Record<McpCatalogState, string> = {
  installable: 'Installable',
  'needs-runtime': 'Needs a runtime',
  unsupported: 'Unsupported',
  'source-only': 'Source only'
}

const RUNTIME_NAME: Record<McpCatalogRunner, string> = {
  npx: 'Node.js (npx)',
  uvx: 'uv (uvx)',
  docker: 'Docker',
  dotnet: '.NET SDK 10 or newer'
}

export function mcpCatalogReasonText(reason: McpCatalogReason): string {
  switch (reason.code) {
    case 'needs-runtime':
      return `Install ${RUNTIME_NAME[reason.runtime]} on this computer to run it.`
    case 'no-install-options':
      return 'The registry lists only its source code, with no package or hosted URL to install.'
    case 'unparseable':
      return "Trellis couldn't read this server's registry entry."
    case 'insecure-url':
      return "Its hosted URL doesn't use https."
    case 'local-network-url':
      return 'Its hosted URL points to a local or private network address.'
    case 'invalid-url':
      return "Its hosted URL isn't a valid web address."
    case 'unknown-remote-transport':
      return `Its hosted URL uses the "${reason.transport}" transport, which Trellis doesn't support.`
    case 'secret-in-url':
      return 'Its hosted URL must carry a secret, and Trellis never stores secrets in URLs.'
    case 'secret-in-arguments':
      return 'Its launch arguments must carry a secret, and Trellis never stores secrets in arguments.'
    case 'runtime-arguments':
      return 'It needs extra options passed to its runtime, which Trellis does not allow.'
    case 'runtime-hint-mismatch':
      return `It asks to run with "${reason.runtimeHint}", which doesn't match its package type.`
    case 'denied-env':
      return `It sets ${reason.name}, an environment variable Trellis blocks because it can change what runs.`
    case 'invalid-env-name':
      return `It uses "${reason.name}", which isn't a valid environment variable name.`
    case 'unsupported-registry-type':
      return `Its package comes from ${reason.registryType}, which Trellis can't install from.`
    case 'non-stdio-transport':
      return `Its package talks over "${reason.transport}". Trellis runs packages over stdio only.`
    case 'unpinned-version':
      return "Its package has no fixed version, so Trellis can't pin what it runs."
    case 'invalid-package':
      return "Its package name or version isn't valid."
    case 'unsupported-registry':
      return `Its package is hosted on ${reason.registry}, which Trellis doesn't download from.`
    case 'invalid-command':
      return 'Its command starts with "-", so it would be read as an option.'
    case 'invalid-header-name':
      return `It sends "${reason.name}", which isn't a valid HTTP header name.`
    case 'control-character':
      return `Its ${reason.field} holds a control character.`
    case 'duplicate-name':
      return `It lists "${reason.name}" more than once.`
    case 'unsupported-launch-argument':
      return `It passes ${reason.argument} to ${reason.command}, which Trellis doesn't allow because it can change what runs.`
    case 'unsupported-runner':
      return `It runs its package through ${reason.command}, which Trellis can't check. Use npx, uvx, docker or dotnet dnx instead.`
    case 'cmd-metacharacter':
      return `Its ${reason.field} holds a character Windows reads as a command operator (& | < > ^ % ! " ( or )).`
  }
}

function localeFor(language: AppLanguage): string {
  return language === 'zh-CN' ? 'zh-CN' : 'en-US'
}

export function formatCatalogNumber(value: number, language: AppLanguage = 'en'): string {
  return new Intl.NumberFormat(localeFor(language)).format(value)
}

export function mcpCatalogStateLabel(state: McpCatalogState, language: AppLanguage = 'en'): string {
  return translateText(MCP_CATALOG_STATE_LABEL[state], language)
}

export function mcpCatalogUpdatedText(
  updatedAt: string | null,
  language: AppLanguage = 'en'
): string {
  if (updatedAt === null) {
    return language === 'zh-CN' ? '尚未加载目录。' : 'No catalog is loaded yet.'
  }
  const formatted = new Intl.DateTimeFormat(localeFor(language), {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(updatedAt))
  return language === 'zh-CN' ? `更新于 ${formatted}。` : `Updated ${formatted}.`
}

export function mcpCatalogSampleText(
  status: McpCatalogStatus,
  language: AppLanguage = 'en'
): string | null {
  if (!status.sample) return null
  if (language === 'zh-CN') {
    const next =
      status.sync.state === 'disabled' ? '开启同步以加载完整目录。' : '同步完成后将替换为完整目录。'
    return `当前展示的是随应用内置的小型示例目录，而非完整注册表。${next}`
  }
  const next =
    status.sync.state === 'disabled'
      ? 'Turn on sync to load the full catalog.'
      : 'Sync replaces it with the full catalog.'
  return `This is the small sample bundled with this build, not the full registry. ${next}`
}

export function mcpCatalogSyncText(
  status: McpCatalogStatus,
  now = new Date(),
  language: AppLanguage = 'en'
): string | null {
  const { sync } = status
  const locale = localeFor(language)
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const timeOfDay = new Intl.DateTimeFormat(locale, { timeStyle: 'short' })
  switch (sync.state) {
    case 'disabled':
      return language === 'zh-CN'
        ? '目录同步已关闭，不会从本机发出目录请求。'
        : 'Sync is off. No catalog request leaves this host.'
    case 'idle':
      if (status.sample) return null
      return language === 'zh-CN' ? '已是最新。' : 'Up to date.'
    case 'syncing':
      if (language === 'zh-CN') {
        return sync.full
          ? `正在下载完整注册表… 已获取 ${formatCatalogNumber(sync.fetched, language)} 个服务器。`
          : '正在检查更新…'
      }
      return sync.full
        ? `Downloading the full registry… ${formatCatalogNumber(sync.fetched, language)} servers so far.`
        : 'Checking for updates…'
    case 'failed': {
      const retryAt = new Date(sync.retryAt)
      const when =
        retryAt.toDateString() === now.toDateString()
          ? timeOfDay.format(retryAt)
          : dateTime.format(retryAt)
      const detail = sync.error.replace(/\.$/, '')
      return language === 'zh-CN'
        ? `同步失败：${detail}。将于 ${when} 重试。`
        : `Sync failed: ${detail}. Retrying at ${when}.`
    }
  }
}

export function mcpCatalogSyncErrorText(code: string, language: AppLanguage = 'en'): string {
  if (language === 'zh-CN') {
    return code === 'FORBIDDEN'
      ? '仅主机所有者可更改目录同步设置。'
      : '无法更改目录同步设置，请重试。'
  }
  return code === 'FORBIDDEN'
    ? 'Only the host can change catalog sync.'
    : "Couldn't change catalog sync. Try again."
}

export type McpInstallBlock = 'view-only' | 'no-project' | 'loading'

export const MCP_INSTALL_BLOCK_TEXT: Record<McpInstallBlock, string> = {
  'view-only': "This connection can't make changes on the host, so it can't install servers.",
  'no-project': 'Open a project to install servers. This server saves MCP servers per project.',
  loading: 'Install is available once your MCP servers have loaded.'
}

export function mcpInstallBlockText(block: McpInstallBlock, language: AppLanguage = 'en'): string {
  return translateText(MCP_INSTALL_BLOCK_TEXT[block], language)
}
