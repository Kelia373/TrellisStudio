import { describe, expect, it } from 'vitest'
import {
  normalizeAppLanguage,
  parseReleaseNoteLines,
  resolveLocalizedReleaseNotes,
  summarizeReleaseNotes
} from './localized-release-notes'

describe('resolveLocalizedReleaseNotes', () => {
  const notesI18n = {
    'zh-CN': '- 中文要点一\n- 中文要点二',
    en: '- English point one\n- English point two'
  }

  it('prefers zh-CN for Chinese locales and en for English locales', () => {
    expect(resolveLocalizedReleaseNotes('zh-CN', notesI18n, 'fallback')).toContain('中文要点一')
    expect(resolveLocalizedReleaseNotes('zh', notesI18n, 'fallback')).toContain('中文要点一')
    expect(resolveLocalizedReleaseNotes('en', notesI18n, 'fallback')).toContain('English point one')
    expect(resolveLocalizedReleaseNotes('en-US', notesI18n, 'fallback')).toContain(
      'English point one'
    )
  })

  it('matches locale keys case-insensitively and falls back to standard notes', () => {
    expect(resolveLocalizedReleaseNotes('zh-CN', { 'zh-cn': '小写键' }, 'fallback')).toBe('小写键')
    expect(resolveLocalizedReleaseNotes('en', { 'zh-CN': '仅中文' }, 'fallback notes')).toBe(
      'fallback notes'
    )
    expect(
      resolveLocalizedReleaseNotes('zh-CN', { 'zh-CN': '   ', en: 'English' }, 'fallback')
    ).toBe('fallback')
    expect(resolveLocalizedReleaseNotes('zh-CN', null, '  fallback  ')).toBe('fallback')
    expect(resolveLocalizedReleaseNotes('en', undefined, null)).toBeNull()
  })
})

describe('parseReleaseNoteLines', () => {
  it('splits newline bullets and strips markdown bullet prefixes', () => {
    expect(parseReleaseNoteLines('- First\n* Second\n• Third\r\n\n  Fourth  ')).toEqual([
      'First',
      'Second',
      'Third',
      'Fourth'
    ])
  })

  it('returns an empty list for empty input', () => {
    expect(parseReleaseNoteLines(null)).toEqual([])
    expect(parseReleaseNoteLines('   \n  ')).toEqual([])
  })
})

describe('summarizeReleaseNotes', () => {
  it('uses the first bullet and truncates long text with an ellipsis', () => {
    expect(summarizeReleaseNotes('- Faster chats\n- Safer updates')).toBe('Faster chats')
    expect(summarizeReleaseNotes('1234567890', 5)).toBe('12345…')
    expect(summarizeReleaseNotes('')).toBeNull()
  })
})

describe('normalizeAppLanguage', () => {
  it('maps Chinese locales to zh-CN and everything else to en', () => {
    expect(normalizeAppLanguage('zh-CN')).toBe('zh-CN')
    expect(normalizeAppLanguage('zh-Hans')).toBe('zh-CN')
    expect(normalizeAppLanguage('zh-TW')).toBe('zh-CN')
    expect(normalizeAppLanguage('ZH-cn')).toBe('zh-CN')
    expect(normalizeAppLanguage('en')).toBe('en')
    expect(normalizeAppLanguage('en-US')).toBe('en')
    expect(normalizeAppLanguage('ja-JP')).toBe('en')
    expect(normalizeAppLanguage('')).toBe('en')
    expect(normalizeAppLanguage(null)).toBe('en')
    expect(normalizeAppLanguage(undefined)).toBe('en')
  })
})
