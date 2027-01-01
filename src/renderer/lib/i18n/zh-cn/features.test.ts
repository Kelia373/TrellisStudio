import { describe, expect, it } from 'vitest'
import { ZH_CN_FEATURES } from './features'
import { translateZhCn } from './index'

/** Keys that stay in English on purpose: product or protocol terms. */
const KEPT_IN_ENGLISH = new Set(['Base URL', 'Bots'])
/** The standalone Bot term is rendered in lowercase. */
const BOT_TERM = new Set(['Bot'])

const CJK = /[\u4e00-\u9fff]/

describe('Simplified Chinese for the new surfaces', () => {
  it('translates the Bot default-project, launcher picker and fallback-notice flow', () => {
    expect(translateZhCn('Default project')).toBe('默认项目')
    expect(translateZhCn('Not set (last project or Bot root)')).toBe(
      '未设置（上次项目或 Bot 根目录）'
    )
    expect(translateZhCn('Invalid folder (/work/removed)')).toBe('已失效目录（/work/removed）')
    expect(translateZhCn('Bot root')).toBe('Bot 根目录')
    expect(translateZhCn('(default)')).toBe('（默认）')
    expect(translateZhCn('Worktree removed · showing main project')).toBe(
      '原工作区已清理 · 已切回主项目'
    )
  })

  it('translates every entry that is meant to be translated', () => {
    for (const [key, value] of Object.entries(ZH_CN_FEATURES)) {
      expect(value.trim(), `empty translation for ${key}`).not.toBe('')
      if (BOT_TERM.has(key)) {
        expect(value, `${key} is the bot term`).toBe('bot')
        continue
      }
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
    expect(translateZhCn('No bots yet')).toBe('还没有 bot')
    expect(translateZhCn('Discover models')).toBe('探测模型')
    expect(translateZhCn('Run as bot')).toBe('以 bot 身份运行')
    expect(translateZhCn('API accounts')).toBe('API 账号')
    expect(translateZhCn('No API accounts')).toBe('还没有 API 账号')
    expect(translateZhCn('Add API account')).toBe('添加 API 账号')
    expect(translateZhCn('New API account')).toBe('新建 API 账号')
    expect(translateZhCn('Edit API account')).toBe('编辑 API 账号')
    expect(translateZhCn('Coding agent')).toBe('搭配智能体（Agent）')
    expect(translateZhCn('OpenCode (default)')).toBe('OpenCode（默认）')
    expect(translateZhCn('OpenAI-compatible')).toBe('OpenAI 兼容')
    expect(translateZhCn('Agent: Codex')).toBe('智能体：Codex')
    expect(translateZhCn('Agent: per account')).toBe('智能体：按账号')
    expect(translateZhCn('Claude / GPT · Weekly')).toBe('Claude / GPT · 每周')
    expect(translateZhCn('Claude / GPT · 5-hour')).toBe('Claude / GPT · 5 小时')
    expect(translateZhCn('Gemini · Weekly')).toBe('Gemini · 每周')
    expect(translateZhCn('Gemini · 5-hour')).toBe('Gemini · 5 小时')
    expect(translateZhCn('2 models')).toBe('2 个模型')
    expect(translateZhCn('Key saved · OpenAI-compatible')).toBe('密钥已保存 · OpenAI 兼容')
    expect(translateZhCn('No key · Anthropic')).toBe('未保存密钥 · Anthropic')
    expect(translateZhCn('Delete Relay?')).toBe('删除 Relay？')
    expect(translateZhCn('Deleted Relay and its key')).toBe('已删除 Relay 及其密钥')
    expect(
      translateZhCn(
        'Save an API endpoint, verify connectivity, and pair it with an installed coding agent.'
      )
    ).toBe('保存 API 端点、验证连通性，并搭配本机已安装的编程智能体。')
    expect(translateZhCn('Test connection')).toBe('API 存活测试')
    expect(translateZhCn('Go to Agents')).toBe('前往「智能体」页安装')
    expect(translateZhCn('No compatible agent')).toBe('暂无兼容智能体')
    expect(translateZhCn('Checking installed agents…')).toBe('正在检查已安装智能体…')
    expect(
      translateZhCn('Save an API endpoint, its models, and the coding agent that runs it.')
    ).toBe('保存 API 端点、模型列表及运行它的编程智能体。')
    expect(
      translateZhCn(
        'Choose which coding agent runs this API (OpenCode by default; can also pair with Codex or Claude Code based on the protocol).'
      )
    ).toBe(
      '选择用哪个编程智能体来运行这套 API（默认 OpenCode，也可按协议配给 Codex / Claude Code 等）'
    )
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
    expect(translateZhCn('Pause bot')).toBe('暂停 bot')
    expect(translateZhCn('Resume bot')).toBe('恢复 bot')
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
    expect(translateZhCn('Bot settings sections')).toBe('bot 设置分页')
    expect(translateZhCn('Enabled')).toBe('已启用')
    expect(translateZhCn('Permission')).toBe('权限')
    expect(translateZhCn('Not connected')).toBe('未连接')
    expect(translateZhCn('Custom API provider')).toBe('自定义 API 提供商')
    expect(translateZhCn('Injection preview')).toBe('注入预览')
    expect(translateZhCn('Topic name')).toBe('主题名称')
    expect(translateZhCn('Save skill')).toBe('保存技能')
    expect(translateZhCn('Create bot')).toBe('创建 bot')
    expect(translateZhCn('Offered in the Rail. A paused bot keeps its files.')).toBe(
      '在侧边栏中显示。暂停的 bot 仍保留其文件。'
    )

    // The save, create and delete toasts carry the bot's name.
    expect(translateZhCn('Created 架构助手')).toBe('已创建 架构助手')
    expect(translateZhCn('Saved Dev')).toBe('已保存 Dev')
    expect(translateZhCn('Deleted Dev')).toBe('已删除 Dev')
    expect(translateZhCn('Delete Dev? Its SOUL.md, memory and skills are removed with it.')).toBe(
      '删除 Dev？它的 SOUL.md、记忆和技能会一并删除。'
    )
    expect(translateZhCn('Could not delete Dev')).toBe('无法删除 Dev')
    expect(translateZhCn('Could not delete the bot')).toBe('无法删除 bot')
    expect(translateZhCn('Mail threads')).toBe('协作线程')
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

  it('localizes Projects and Quick Chats while keeping Bots in English', () => {
    expect(translateZhCn('Projects')).toBe('项目')
    expect(translateZhCn('Quick Chats')).toBe('快速对话')
    expect(translateZhCn('Bots')).toBe('Bots')
  })
})
