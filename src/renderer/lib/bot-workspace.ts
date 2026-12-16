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
  GROUP_SIDE_VIEWS,
  GROUP_WORKSPACE_PREFIX,
  groupIdFromWorkspaceId,
  groupToVirtualProject,
  groupWorkspaceId,
  isBotTarget,
  isBotWorkspaceId,
  isGroupTarget,
  isGroupWorkspaceId,
  PROJECT_SIDE_VIEWS,
  parseWorkspaceTarget,
  resolveWorkspaceCapabilities,
  type WorkspaceCapabilities,
  type WorkspaceCapabilityContext,
  type WorkspaceSideView,
  type WorkspaceTarget,
  workspaceTargetId
} from '@/lib/workspace-target'
