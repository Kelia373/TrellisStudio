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

  it('normalizes ellipsis and curly quotes when matching dictionary entries', () => {
    expect(translateText('Loading...', 'zh-CN')).toBe('加载中…')
    expect(translateText('Loading…', 'zh-CN')).toBe('加载中…')
    expect(translateText("What's New", 'zh-CN')).toBe('更新内容')
    expect(translateText('What\u2019s New', 'zh-CN')).toBe('更新内容')
  })

  it('matches anchored full-string dynamic UI patterns', () => {
    expect(translateText('After 1 second', 'zh-CN')).toBe('1 秒后')
    expect(translateText('After 5 seconds', 'zh-CN')).toBe('5 秒后')
    expect(translateText('What should we do in TrellisStudio?', 'zh-CN')).toBe(
      '在 TrellisStudio 中要做些什么？'
    )
    expect(translateText('3 files changed', 'zh-CN')).toBe('已更改 3 个文件')
    expect(translateText('2m ago', 'zh-CN')).toBe('2 分钟前')
    expect(translateText('Copied abc1234', 'zh-CN')).toBe('已复制 abc1234')
  })

  it('translates mode labels, composer foot text, and tool-activity rollups', () => {
    expect(translateText('Use with care', 'zh-CN')).toBe('谨慎使用')
    expect(translateText('Other modes', 'zh-CN')).toBe('其他模式')
    expect(translateText('Let TrellisStudio act', 'zh-CN')).toBe('让 TrellisStudio 行动')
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
    expect(translateText('YOLO', 'zh-CN')).toBe('完全放行（YOLO）')
    expect(translateText('Auto-approve all tools', 'zh-CN')).toBe('自动批准所有工具')
  })

  it('keeps the Steer action untranslated in zh-CN', () => {
    expect(translateText('Steer', 'zh-CN')).toBe('Steer')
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
