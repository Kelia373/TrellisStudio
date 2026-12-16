/**
 * Compatibility re-exports for the Bot workspace id helpers. The unified
 * target/capability model lives in `@/lib/workspace-target`.
 */

export {
  BOT_SIDE_VIEWS,
  BOT_WORKSPACE_PREFIX,
  botSlugFromWorkspaceId,
  botToVirtualProject,
  botWorkspaceId,
  isBotTarget,
  isBotWorkspaceId,
  PROJECT_SIDE_VIEWS,
  parseWorkspaceTarget,
  resolveWorkspaceCapabilities,
  type WorkspaceCapabilities,
  type WorkspaceCapabilityContext,
  type WorkspaceSideView,
  type WorkspaceTarget,
  workspaceTargetId
} from '@/lib/workspace-target'
