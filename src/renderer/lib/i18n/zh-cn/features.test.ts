import { describe, expect, it } from 'vitest'
import { ZH_CN_FEATURES } from './features'
import { translateZhCn } from './index'

/** Keys that stay in English on purpose: product or protocol terms. */
const KEPT_IN_ENGLISH = new Set(['Base URL', 'Bots'])

const CJK = /[\u4e00-\u9fff]/

describe('Simplified Chinese for the new surfaces', () => {
  it('translates every entry that is meant to be translated', () => {
    for (const [key, value] of Object.entries(ZH_CN_FEATURES)) {
      expect(value.trim(), `empty translation for ${key}`).not.toBe('')
      if (KEPT_IN_ENGLISH.has(key)) {
        expect(value, `${key} is a term and stays as is`).toBe(key)
        continue
      }
      expect(CJK.test(value), `${key} has no Chinese: ${value}`).toBe(true)
      expect(value, `${key} was not translated`).not.toBe(key)
    }
  })

  it('reaches the UI through the shared translator', () => {
    expect(translateZhCn('Encrypt')).toBe('加密')
    expect(translateZhCn('Add MCP server')).toBe('添加 MCP 服务器')
    expect(translateZhCn('Import from another app')).toBe('从其它应用导入')
    expect(translateZhCn('No bots yet')).toBe('还没有机器人')
    expect(translateZhCn('Discover models')).toBe('探测模型')
    expect(translateZhCn('Run as bot')).toBe('以机器人身份运行')
    expect(translateZhCn('No API providers')).toBe('还没有自定义提供商')
  })

  it('translates the bot tree and the bot pages', () => {
    expect(translateZhCn('Bots')).toBe('Bots')
    expect(translateZhCn('Main chat')).toBe('主聊天')
    expect(translateZhCn('Starting the chat timed out')).toBe('开始对话超时')
    expect(translateZhCn('Starting…')).toBe('正在开始…')
    expect(translateZhCn('Needs you')).toBe('需要你处理')
    expect(translateZhCn('Nothing needs you right now.')).toBe('目前没有需要你处理的事项。')
    expect(translateZhCn('No automations yet.')).toBe('暂无自动化。')
    expect(translateZhCn('Manage tools and MCP')).toBe('管理工具与 MCP')
    expect(translateZhCn('Same as chat')).toBe('与聊天相同')
    expect(translateZhCn('Ask for approval')).toBe('请求批准')
    expect(translateZhCn('Full access')).toBe('完全访问')
    expect(translateZhCn('Pause bot')).toBe('暂停机器人')
    expect(translateZhCn('Resume bot')).toBe('恢复机器人')
    expect(translateZhCn('Paused')).toBe('已暂停')
    expect(translateZhCn('The file was updated on disk. Refresh it before saving again.')).toBe(
      '文件已被更新，请刷新后再保存'
    )
    expect(translateZhCn('Scheduled and event-driven runs for this bot will appear here.')).toBe(
      '此 Bot 的定时与事件触发运行会显示在这里。'
    )
    expect(translateZhCn('Avatar')).toBe('头像')
    expect(translateZhCn('Shuffle')).toBe('随机换一个')
    expect(translateZhCn('Background')).toBe('背景色')
    expect(translateZhCn('Copy path')).toBe('复制路径')
    expect(translateZhCn('Path copied')).toBe('路径已复制')
    expect(translateZhCn('Model and permissions')).toBe('模型与权限')
    expect(translateZhCn('Tools and skills')).toBe('工具与技能')
    expect(translateZhCn('Who is it, and what does it do? (optional)')).toBe(
      '它是谁，负责做什么（选填）'
    )
    expect(translateZhCn('Soul and memory')).toBe('灵魂与记忆')
    expect(translateZhCn('Access')).toBe('访问权限')
    expect(translateZhCn('Enabled')).toBe('已启用')
    expect(translateZhCn('Permission')).toBe('权限')
    expect(translateZhCn('Not connected')).toBe('未连接')
    expect(translateZhCn('Custom API provider')).toBe('自定义 API 提供商')
    expect(translateZhCn('Injection preview')).toBe('注入预览')
    expect(translateZhCn('Topic name')).toBe('主题名称')
    expect(translateZhCn('Save skill')).toBe('保存技能')
    expect(translateZhCn('Create bot')).toBe('创建机器人')
    expect(translateZhCn('Offered in the Rail. A paused bot keeps its files.')).toBe(
      '在侧边栏中显示。暂停的机器人仍保留其文件。'
    )

    // The save, create and delete toasts carry the bot's name.
    expect(translateZhCn('Created 架构助手')).toBe('已创建 架构助手')
    expect(translateZhCn('Saved Dev')).toBe('已保存 Dev')
    expect(translateZhCn('Deleted Dev')).toBe('已删除 Dev')
    expect(translateZhCn('Delete Dev? Its SOUL.md, memory and skills are removed with it.')).toBe(
      '删除 Dev？它的 SOUL.md、记忆和技能会一并删除。'
    )
    expect(translateZhCn('Could not delete Dev')).toBe('无法删除 Dev')
    // The bot page's chat tab; the word the command palette and the idle-chat
    // setting use too.
    expect(translateZhCn('Chats')).toBe('聊天')

    // Counts are whole-string patterns, never substring rewrites.
    expect(translateZhCn('3 chats')).toBe('3 个聊天')
    expect(translateZhCn('12 files')).toBe('12 个文件')
    expect(translateZhCn('840 B')).toBe('840 字节')
    expect(translateZhCn('ACP agent · 2 memory lines · 1 skill')).toBe(
      'ACP 智能体 · 2 条记忆 · 1 项技能'
    )
  })

  it('covers the lazy-history notice and graduated bot settings copy', () => {
    for (const key of [
      'History loaded from disk. Send a message or wake the agent to continue.',
      'Wake agent',
      'Trellis memory is always on: it keeps MEMORY.md and topic files in the bot folder.',
      'Shared skills',
      'Shared pool',
      'Shared skills come from the host pool (the mounted project overrides global). Private skills live under skills/<name>/SKILL.md in the bot folder.'
    ]) {
      expect(translateZhCn(key), key).not.toBe(key)
    }
    expect(translateZhCn('2 need you')).not.toBe('2 need you')
    expect(translateZhCn('1 needs you')).not.toBe('1 needs you')
  })

  it('translates the launch and wake phase labels', () => {
    expect(translateZhCn('Starting engine…')).toBe('正在启动引擎…')
    expect(translateZhCn('Applying model…')).toBe('正在应用模型…')
    expect(translateZhCn('Thinking…')).toBe('思考中…')
  })

  it('leaves a string it does not know alone', () => {
    const prose = 'a sentence nobody translated yet'
    expect(translateZhCn(prose)).toBe(prose)
  })
})
