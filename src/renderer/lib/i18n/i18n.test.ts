import { afterEach, describe, expect, it } from 'vitest'
import { resetDomTranslatorForTest, syncDocumentLanguage, translateText } from './index'

describe('i18n translateText', () => {
  it('returns English strings untouched when language is en', () => {
    expect(translateText('Preferences', 'en')).toBe('Preferences')
    expect(translateText('Appearance', 'en')).toBe('Appearance')
    expect(translateText('2m ago', 'en')).toBe('2m ago')
  })

  it('translates exact UI strings in zh-CN and preserves outer whitespace', () => {
    expect(translateText('Preferences', 'zh-CN')).toBe('偏好设置')
    expect(translateText('Appearance', 'zh-CN')).toBe('外观')
    expect(translateText('Language', 'zh-CN')).toBe('语言')
    expect(translateText('  Save  ', 'zh-CN')).toBe('  保存  ')
  })

  it('keeps the English language option name untranslated in zh-CN', () => {
    expect(translateText('English', 'zh-CN')).toBe('English')
  })

  it('translates the legacy account rebind hint with the real Add account label', () => {
    expect(
      translateText(
        'For Claude, Codex and Antigravity: if you customized an install directory in an older version and your original account is not listed here, click "Add account" to rebind it. Old data is not read or migrated automatically.',
        'zh-CN'
      )
    ).toBe(
      '对于 Claude、Codex 和 Antigravity：如果你在旧版自定义过安装目录，且这里看不到原账号，请点击“添加账号”重新绑定。旧资料不会自动读取或迁移。'
    )
  })

  it('normalizes ellipsis and curly quotes when matching dictionary entries', () => {
    expect(translateText('Loading...', 'zh-CN')).toBe('加载中…')
    expect(translateText('Loading…', 'zh-CN')).toBe('加载中…')
    expect(translateText("What's New", 'zh-CN')).toBe('更新内容')
    expect(translateText('What\u2019s New', 'zh-CN')).toBe('更新内容')
  })

  it('matches anchored full-string dynamic UI patterns', () => {
    expect(translateText('After 1 second', 'zh-CN')).toBe('1 秒后')
    expect(translateText('After 5 seconds', 'zh-CN')).toBe('5 秒后')
    expect(translateText('What should we do in Trellis?', 'zh-CN')).toBe(
      '在 Trellis 中要做些什么？'
    )
    expect(translateText('What should we do in this folder?', 'zh-CN')).toBe(
      '在此文件夹中要做些什么？'
    )
    expect(translateText('3 files changed', 'zh-CN')).toBe('已更改 3 个文件')
    expect(translateText('2m ago', 'zh-CN')).toBe('2 分钟前')
    expect(translateText('Copied abc1234', 'zh-CN')).toBe('已复制 abc1234')
  })

  it('translates mode labels, composer foot text, and tool-activity rollups', () => {
    expect(translateText('Use with care', 'zh-CN')).toBe('谨慎使用')
    expect(translateText('Other modes', 'zh-CN')).toBe('其他模式')
    expect(translateText('Let Trellis act', 'zh-CN')).toBe('让 Trellis 行动')
    expect(translateText('Current checkout · dev', 'zh-CN')).toBe('当前检出 · dev')
    expect(translateText('Detached HEAD', 'zh-CN')).toBe('分离头指针 (Detached HEAD)')
    expect(translateText('Ask anything…', 'zh-CN')).toBe('想问什么都可以…')
    expect(translateText('Worked for 5s', 'zh-CN')).toBe('处理耗时 5s')
    expect(translateText('Thought 3 times, ran 2 commands', 'zh-CN')).toBe(
      '思考 3 次，运行 2 个命令'
    )
    expect(translateText('Thought 3 times, ran 2 commands, and 5 more', 'zh-CN')).toBe(
      '思考 3 次，运行 2 个命令，还有 5 项'
    )
  })

  it('translates the Antigravity permission modes and descriptions into Chinese', () => {
    expect(translateText('Default permission prompt flow', 'zh-CN')).toBe('默认权限询问流程')
    expect(translateText('Auto Edit', 'zh-CN')).toBe('自动编辑')
    expect(translateText('Auto-approve file edit tools', 'zh-CN')).toBe('自动批准文件编辑工具')
    expect(translateText('Accept edits', 'zh-CN')).toBe('接受编辑')
    expect(
      translateText('Ask before edits and commands, per your permission settings.', 'zh-CN')
    ).toBe('按权限设置，在编辑和运行命令前先询问。')
    expect(translateText('Plan carefully before executing a task.', 'zh-CN')).toBe(
      '执行任务前先仔细规划。'
    )
    expect(translateText('Approve file edits in the workspace without asking.', 'zh-CN')).toBe(
      '自动批准工作区内的文件编辑，不再询问。'
    )
    expect(translateText('YOLO', 'zh-CN')).toBe('完全放行（YOLO）')
    expect(translateText('Auto-approve all tools', 'zh-CN')).toBe('自动批准所有工具')
  })

  it('translates provider account rows, usage times, setup and runs-with copy', () => {
    expect(translateText('1 account', 'zh-CN')).toBe('1 个账号')
    expect(translateText('4 accounts', 'zh-CN')).toBe('4 个账号')
    expect(translateText('signed out', 'zh-CN')).toBe('已退出登录')
    expect(translateText('Updated just now', 'zh-CN')).toBe('刚刚更新')
    expect(translateText('Updated 4m ago', 'zh-CN')).toBe('更新于 4 分钟前')
    expect(translateText('OAuth', 'zh-CN')).toBe('OAuth')
    expect(translateText('Agent:', 'zh-CN')).toBe('智能体：')
    expect(translateText('Agent: Claude Code', 'zh-CN')).toBe('智能体：Claude Code')
    expect(translateText('Agent: per account', 'zh-CN')).toBe('智能体：按账号')
    expect(translateText('Claude / GPT · Weekly', 'zh-CN')).toBe('Claude / GPT · 每周')
    expect(translateText('Claude / GPT · 5-hour', 'zh-CN')).toBe('Claude / GPT · 5 小时')
    expect(translateText('Gemini · Weekly', 'zh-CN')).toBe('Gemini · 每周')
    expect(translateText('Gemini · 5-hour', 'zh-CN')).toBe('Gemini · 5 小时')
    expect(translateText('Checked 14:05', 'zh-CN')).toBe('已于 14:05 检查')
    expect(translateText('resets in 2h 14m', 'zh-CN')).toBe('2 小时 14 分钟后重置')
    expect(translateText('resets in 3d', 'zh-CN')).toBe('3 天后重置')
    // The provider-chip suffix pattern (`... 5h` -> `... · 5 小时`) must not
    // swallow the reset countdown and produce `resets in · 5 小时`.
    expect(translateText('resets in 5h', 'zh-CN')).toBe('5 小时后重置')
    expect(translateText('Resets in 5h', 'zh-CN')).toBe('5 小时后重置')
    expect(translateText('Set up Gemini CLI', 'zh-CN')).toBe('配置 Gemini CLI')
    expect(translateText('Add it to your agents, then pick a model.', 'zh-CN')).toBe(
      '将其添加到你的智能体，然后选择模型。'
    )
    expect(
      translateText('Runs with C:\\Users\\me\\AppData\\Local\\codex-adapter\\codex.cmd.', 'zh-CN')
    ).toBe('使用 C:\\Users\\me\\AppData\\Local\\codex-adapter\\codex.cmd 运行。')
    expect(translateText('Sign in with API key', 'zh-CN')).toBe('使用 API Key 登录')
    expect(
      translateText(
        "Sign in opens the Command Code CLI's login window and your browser. The selected account is the one the Command Code CLI runs on.",
        'zh-CN'
      )
    ).toBe(
      '登录会打开 Command Code CLI 的登录窗口和浏览器。选中的账号就是 Command Code CLI 运行所使用的账号。'
    )
  })

  it('translates the Steer action and its hint in zh-CN', () => {
    expect(translateText('Steer', 'zh-CN')).toBe('立即插队发送')
    expect(translateText('Stop the turn and send this now', 'zh-CN')).toBe('中断当前轮次并立即发送')
  })

  it('translates permission mode sources back to the same Chinese labels', () => {
    expect(translateText('Permission mode', 'zh-CN')).toBe('权限模式')
    expect(translateText('Ask for approval', 'zh-CN')).toBe('请求批准')
    expect(translateText('Accept edits', 'zh-CN')).toBe('接受编辑')
    expect(translateText('Full access', 'zh-CN')).toBe('完全访问')
    expect(translateText('Plan mode', 'zh-CN')).toBe('方案模式')
    expect(translateText('This engine does not support this permission tier', 'zh-CN')).toBe(
      '当前引擎不支持此权限档位'
    )
  })

  it('translates the minimal bot chat context menu labels in zh-CN', () => {
    expect(translateText('Open chat', 'zh-CN')).toBe('打开会话')
    expect(translateText('Restart', 'zh-CN')).toBe('重新开始')
    expect(translateText('Delete chat', 'zh-CN')).toBe('删除会话')
  })

  it('translates agent settings in-place install actions, feedback and install guidance', () => {
    expect(translateText('Install', 'zh-CN')).toBe('安装')
    expect(translateText('Installing…', 'zh-CN')).toBe('安装中…')
    expect(translateText('How to install', 'zh-CN')).toBe('安装指引')
    expect(translateText('Copy command', 'zh-CN')).toBe('复制命令')
    expect(translateText('Command copied', 'zh-CN')).toBe('已复制命令')
    expect(translateText("Couldn't copy command", 'zh-CN')).toBe('无法复制命令')
    expect(
      translateText('Run this command in a terminal, then come back to this page.', 'zh-CN')
    ).toBe('请在终端运行以下命令，然后返回此页面。')
    expect(translateText('Install Node.js', 'zh-CN')).toBe('安装 Node.js')
    expect(translateText('Install Node.js so npx is available on your PATH.', 'zh-CN')).toBe(
      '请安装 Node.js，以便在 PATH 中使用 npx。'
    )
    expect(translateText('Gemini CLI installed', 'zh-CN')).toBe('Gemini CLI 已安装')
    expect(translateText('Failed to install Gemini CLI', 'zh-CN')).toBe('安装 Gemini CLI 失败')
    expect(
      translateText(
        'Trellis will install the pinned @agentclientprotocol/claude-agent-acp package in its host cache.',
        'zh-CN'
      )
    ).toBe('Trellis 将在主机缓存中安装固定版本的 @agentclientprotocol/claude-agent-acp 包。')
    expect(translateText('Trellis downloads and installs Gemini CLI.', 'zh-CN')).toBe(
      'Trellis 将下载并安装 Gemini CLI。'
    )
  })

  it('translates ContextUsageIndicator usage percentages, remaining tokens, and aria-labels in zh-CN', () => {
    expect(translateText('0% used', 'zh-CN')).toBe('已用 0%')
    expect(translateText('25% used', 'zh-CN')).toBe('已用 25%')
    expect(translateText('100% used', 'zh-CN')).toBe('已用 100%')
    expect(translateText('0 left', 'zh-CN')).toBe('剩余 0')
    expect(translateText('150K left', 'zh-CN')).toBe('剩余 150K')
    expect(translateText('15万 left', 'zh-CN')).toBe('剩余 15万')
    expect(translateText('1.2M left', 'zh-CN')).toBe('剩余 1.2M')
    expect(translateText('Nearing the limit · 30K left', 'zh-CN')).toBe('接近上限 · 剩余 30K')
    expect(translateText('Nearing the limit · 3万 left', 'zh-CN')).toBe('接近上限 · 剩余 3万')
    expect(translateText('Context 25%, 50K of 200K tokens', 'zh-CN')).toBe(
      '上下文 25%，已用 50K / 200K Token'
    )
    expect(translateText('Context 80%, 16万 of 20万 tokens, nearing the limit', 'zh-CN')).toBe(
      '上下文 80%，已用 16万 / 20万 Token，接近上限'
    )
    expect(translateText('Token distribution, 50K total', 'zh-CN')).toBe('Token 分布，共 50K')
    expect(translateText('Turn performance', 'zh-CN')).toBe('轮次性能')
    // English pass-through stays untouched
    expect(translateText('25% used', 'en')).toBe('25% used')
    expect(translateText('150K left', 'en')).toBe('150K left')
    // Non-numeric phrases ending in "left" must not be falsely matched
    expect(translateText('He turned left', 'zh-CN')).toBe('He turned left')
    expect(translateText('Nothing left', 'zh-CN')).toBe('Nothing left')
  })

  it('translates BotAvatarPicker accessibility labels and Connectors dynamic counts with strict anchoring', () => {
    // zh-CN translations
    expect(translateText('Avatar style', 'zh-CN')).toBe('头像风格')
    expect(translateText('Choose character bolt', 'zh-CN')).toBe('选择造型 bolt')
    expect(translateText('Choose character Mochi', 'zh-CN')).toBe('选择造型 Mochi')
    expect(translateText('Connectors, 0 on', 'zh-CN')).toBe('连接器，已开启 0 个')
    expect(translateText('Connectors, 3 on', 'zh-CN')).toBe('连接器，已开启 3 个')
    expect(translateText('0 on', 'zh-CN')).toBe('已开启 0 个')
    expect(translateText('2 on', 'zh-CN')).toBe('已开启 2 个')

    // English pass-through stays untouched
    expect(translateText('Avatar style', 'en')).toBe('Avatar style')
    expect(translateText('Choose character bolt', 'en')).toBe('Choose character bolt')
    expect(translateText('Connectors, 3 on', 'en')).toBe('Connectors, 3 on')
    expect(translateText('2 on', 'en')).toBe('2 on')

    // Strict ^...$ anchoring prevents accidental partial/prose matches
    expect(translateText('Custom Avatar style option', 'zh-CN')).toBe('Custom Avatar style option')
    expect(translateText('Choose character', 'zh-CN')).toBe('Choose character')
    expect(translateText('Please Choose character bolt', 'zh-CN')).toBe(
      'Please Choose character bolt'
    )
    expect(translateText('All Connectors, 2 on now', 'zh-CN')).toBe('All Connectors, 2 on now')
    expect(translateText('Connectors, two on', 'zh-CN')).toBe('Connectors, two on')
    expect(translateText('Move on', 'zh-CN')).toBe('Move on')
    expect(translateText('Turn 2 on', 'zh-CN')).toBe('Turn 2 on')
    expect(translateText('2 on 2', 'zh-CN')).toBe('2 on 2')
    expect(translateText('2 on top', 'zh-CN')).toBe('2 on top')
  })

  it('translates the Early Access update track, notice, and update strings into zh-CN', () => {
    expect(translateText('Nightly', 'zh-CN')).toBe('抢先体验版')
    expect(translateText('Early Access', 'zh-CN')).toBe('抢先体验版')
    expect(translateText('Choose the Stable or Nightly update track.', 'zh-CN')).toBe(
      '选择稳定版（Stable）或抢先体验版（Early Access）通道。'
    )
    expect(
      translateText('Early Access builds are coming soon. Please stay on Stable for now.', 'zh-CN')
    ).toBe('抢先体验版流水线即将上线，当前建议保持使用稳定版。')
    expect(translateText('Nightly update available', 'zh-CN')).toBe('发现抢先体验版更新')
    expect(translateText('Version 1.0.1 is available.', 'zh-CN')).toBe('版本 1.0.1 可用。')
    expect(translateText('Go to manual download', 'zh-CN')).toBe('前往手动下载')
    expect(
      translateText(
        "You're using the portable version. Download the new zip and extract it over the current folder to update.",
        'zh-CN'
      )
    ).toBe('当前为便携绿色版，请下载新版压缩包覆盖运行')
    expect(translateText('Nightly', 'en')).toBe('Nightly')
  })

  it('leaves arbitrary non-UI user or agent prose untouched', () => {
    const prose = 'I refactored the parser and added unit tests for the new language selector.'
    expect(translateText(prose, 'zh-CN')).toBe(prose)
  })
})

describe('i18n DOM translator', () => {
  afterEach(() => {
    resetDomTranslatorForTest()
    document.body.innerHTML = ''
    document.title = ''
  })

  it('translates UI text nodes, placeholder, title, and restores them losslessly on en', () => {
    document.title = 'Preferences'
    document.body.innerHTML = `
      <div>
        <button title="Open settings" aria-label="Color themes">Preferences</button>
        <input type="text" placeholder="Search settings…" value="Save" />
        <textarea>Preferences</textarea>
      </div>
    `

    const button = document.querySelector('button') as HTMLButtonElement
    const input = document.querySelector('input') as HTMLInputElement
    const textarea = document.querySelector('textarea') as HTMLTextAreaElement

    syncDocumentLanguage('zh-CN')

    expect(document.title).toBe('偏好设置')
    expect(button.textContent).toBe('偏好设置')
    expect(button.getAttribute('title')).toBe('打开设置')
    // aria-label must never be mutated so focus selectors and a11y hooks remain stable
    expect(button.getAttribute('aria-label')).toBe('Color themes')
    expect(input.getAttribute('placeholder')).toBe('搜索设置…')
    // User-typed values in inputs and textareas must never be translated
    expect(input.value).toBe('Save')
    expect(textarea.value).toBe('Preferences')

    syncDocumentLanguage('en')

    expect(document.title).toBe('Preferences')
    expect(button.textContent).toBe('Preferences')
    expect(button.getAttribute('title')).toBe('Open settings')
    expect(input.getAttribute('placeholder')).toBe('Search settings…')
  })

  it('translates dynamically inserted UI nodes via MutationObserver', async () => {
    syncDocumentLanguage('zh-CN')

    const dynamic = document.createElement('button')
    dynamic.textContent = 'Cancel'
    dynamic.setAttribute('title', 'Refresh')
    document.body.appendChild(dynamic)

    // MutationObserver callbacks run in a microtask
    await Promise.resolve()

    expect(dynamic.textContent).toBe('取消')
    expect(dynamic.getAttribute('title')).toBe('刷新')
  })

  it('translates shimmer data-text attributes and restores them on en', () => {
    document.body.innerHTML = `
      <span class="t-think-text" data-text="Thinking…">Thinking…</span>
      <span class="t-shimmer" data-text="Working…">Working…</span>
    `

    syncDocumentLanguage('zh-CN')

    const think = document.querySelector('.t-think-text') as HTMLElement
    const shimmer = document.querySelector('.t-shimmer') as HTMLElement
    expect(think.getAttribute('data-text')).toBe('思考中…')
    expect(think.textContent).toBe('思考中…')
    expect(shimmer.getAttribute('data-text')).toBe('处理中…')
    expect(shimmer.textContent).toBe('处理中…')

    syncDocumentLanguage('en')

    expect(think.getAttribute('data-text')).toBe('Thinking…')
    expect(think.textContent).toBe('Thinking…')
    expect(shimmer.getAttribute('data-text')).toBe('Working…')
    expect(shimmer.textContent).toBe('Working…')
  })

  it('never translates content inside non-UI containers', () => {
    document.body.innerHTML = `
      <div data-i18n-ignore="true">
        <span>Preferences</span>
        <span title="Refresh">Save</span>
        <span data-text="Thinking…">Thinking…</span>
      </div>
      <code>Save</code>
      <pre>Preferences</pre>
      <kbd>Delete</kbd>
      <div class="cm-editor"><span>Preferences</span></div>
      <div class="xterm"><span>Save</span></div>
      <div class="ProseMirror"><p>Cancel</p><span data-text="Thinking…">Thinking…</span></div>
      <div contenteditable="true"><span>Settings</span></div>
    `

    syncDocumentLanguage('zh-CN')

    expect(document.querySelector('[data-i18n-ignore] span')?.textContent).toBe('Preferences')
    expect(document.querySelector('[data-i18n-ignore] [title]')?.getAttribute('title')).toBe(
      'Refresh'
    )
    expect(
      document.querySelector('[data-i18n-ignore] [data-text]')?.getAttribute('data-text')
    ).toBe('Thinking…')
    expect(document.querySelector('.ProseMirror [data-text]')?.getAttribute('data-text')).toBe(
      'Thinking…'
    )
    expect(document.querySelector('code')?.textContent).toBe('Save')
    expect(document.querySelector('pre')?.textContent).toBe('Preferences')
    expect(document.querySelector('kbd')?.textContent).toBe('Delete')
    expect(document.querySelector('.cm-editor span')?.textContent).toBe('Preferences')
    expect(document.querySelector('.xterm span')?.textContent).toBe('Save')
    expect(document.querySelector('.ProseMirror p')?.textContent).toBe('Cancel')
    expect(document.querySelector('[contenteditable] span')?.textContent).toBe('Settings')
  })
})
