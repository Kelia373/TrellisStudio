/**
 * Agent Skills IPC facade: lists and reads Zed-compatible SKILL.md packages.
 *
 * Skill discovery reads the local filesystem (~/.claude/skills/,
 * enabled Claude Code plugins, ~/.agents/skills/, and
 * {project}/.agents/skills/). With botSlug the host resolves the bot's
 * unique effective list (Bot private -> mounted project -> global shared by
 * skillMode / selected subset). On desktop the Tauri commands
 * list_agent_skills_cmd / read_agent_skill_cmd back this facade; on the
 * web/remote client the same calls hit the shipped parity routes GET /skills
 * + GET /skills/:name (see webServerSkills), so the slash menu is usable
 * on both surfaces. projectRoot is optional: when omitted, only global
 * skills are listed.
 */
import { invoke } from '@tauri-apps/api/core'
import { isTauriContext } from './tauri-runtime'
import { webServerSkills } from './web-server-api'

export interface AgentSkillSummary {
  name: string
  description: string
  /** 'bot', 'project', or 'global'. */
  scope: string
  /** Absolute path to the skill's SKILL.md so the wire prompt can cite it
   * (the agent reads the body from disk; no body is shipped over the wire). */
  path: string
}

export interface AgentSkillContent {
  name: string
  description: string
  scope: string
  body: string
  /** Absolute path to the skill's SKILL.md. */
  path: string
}

/** A skill SKILL.md an agent can load, from Trellis's .agents roots or a
 * harness root (.opencode/skills, .claude/skills, ...). */
export interface SkillFileEntry {
  name: string
  /** Absolute path to the skill's SKILL.md. */
  path: string
}

export const skillsApi = {
  listSkills(projectRoot?: string, botSlug?: string): Promise<AgentSkillSummary[]> {
    if (!isTauriContext()) return webServerSkills.list(projectRoot, botSlug)
    return invoke<AgentSkillSummary[]>('list_agent_skills_cmd', {
      projectRoot: projectRoot || null,
      ...(botSlug ? { botSlug } : {})
    })
  },

  readSkill(name: string, projectRoot?: string, botSlug?: string): Promise<AgentSkillContent> {
    if (!isTauriContext()) return webServerSkills.read(name, projectRoot, botSlug)
    return invoke<AgentSkillContent>('read_agent_skill_cmd', {
      name,
      projectRoot: projectRoot || null,
      ...(botSlug ? { botSlug } : {})
    })
  },

  /** Index every skill SKILL.md visible from projectRoot. With botSlug, the
   * entries are exactly the bot's resolved effective skills. */
  listSkillFiles(projectRoot?: string, botSlug?: string): Promise<SkillFileEntry[]> {
    if (!isTauriContext()) return webServerSkills.files(projectRoot, botSlug)
    return invoke<SkillFileEntry[]>('list_skill_files_cmd', {
      projectRoot: projectRoot || null,
      ...(botSlug ? { botSlug } : {})
    })
  }
}
