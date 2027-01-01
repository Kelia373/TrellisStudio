import { Folder, FolderGit2 } from '@/components/icons'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useT } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { normalizePath } from '@/lib/working-copy'
import type { Project } from '@/types/project'
import { ROW_TRIGGER_CLASS, STRIP_MENU_ITEM_CLASS } from './launcher-classes'

/** Radix Select reserves the empty string: "Bot root" needs a stable value. */
export const BOT_ROOT_PROJECT_VALUE = '__bot_root__'

export interface BotProjectSelectProps {
  botName: string
  botFolderPath: string
  /** Active placement project id; null when the launcher runs in the Bot root. */
  projectId: string | null
  /** The Bot's configured default project path, for a quiet marker on its row. */
  defaultWorkingDir?: string | null
  projects: readonly Project[]
  busy?: boolean
  onSelect: (projectId: string | null) => void
}

/**
 * The Bot launcher's lightweight project switch: any registered project
 * (ordinary folder or Git repo) or back to the Bot root. The same row is the
 * only project control for both kinds; Git-only worktree controls follow it
 * from `LauncherContextStrip` when the chosen project is a Git repo.
 */
export function BotProjectSelect({
  botName,
  botFolderPath,
  projectId,
  defaultWorkingDir,
  projects,
  busy = false,
  onSelect
}: BotProjectSelectProps): React.JSX.Element {
  const t = useT()
  const selectable = projects.filter(
    (project) => project.isArchived !== true && Boolean(project.path?.trim())
  )
  const defaultKey = normalizePath(defaultWorkingDir?.trim() ?? '')
  return (
    <Select
      value={projectId ?? BOT_ROOT_PROJECT_VALUE}
      onValueChange={(value) => onSelect(value === BOT_ROOT_PROJECT_VALUE ? null : value)}
    >
      <SelectTrigger
        aria-label={t('Project')}
        title={projectId ? undefined : botFolderPath}
        className={cn(ROW_TRIGGER_CLASS, 'min-w-0 max-w-40 shrink')}
        disabled={busy}
      >
        {projectId ? <FolderGit2 /> : <Folder />}
        <SelectValue placeholder={botName} />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={BOT_ROOT_PROJECT_VALUE} className={STRIP_MENU_ITEM_CLASS}>
          {t('Bot root')}
        </SelectItem>
        {selectable.map((project) => (
          <SelectItem
            key={project.id}
            value={project.id}
            className={STRIP_MENU_ITEM_CLASS}
            title={project.path}
          >
            {project.name}
            {defaultKey && normalizePath(project.path ?? '') === defaultKey
              ? ` ${t('(default)')}`
              : ''}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
