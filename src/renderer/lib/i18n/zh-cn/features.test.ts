import { describe, expect, it } from 'vitest'
import { ZH_CN_FEATURES } from './features'
import { translateZhCn } from './index'

/** Keys that stay in English on purpose: product or protocol terms. */
const KEPT_IN_ENGLISH = new Set(['Base URL'])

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

  it('leaves a string it does not know alone', () => {
    const prose = 'a sentence nobody translated yet'
    expect(translateZhCn(prose)).toBe(prose)
  })
})
