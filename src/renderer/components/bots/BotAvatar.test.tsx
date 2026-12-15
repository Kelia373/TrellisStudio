import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBotAvatar } from '@/lib/bot-avatar'
import { BotAvatar } from './BotAvatar'

afterEach(() => {
  cleanup()
})

describe('BotAvatar', () => {
  it('renders a deterministic offline DiceBear Thumbs SVG when avatar is absent', () => {
    render(<BotAvatar avatar={null} seed="bot-1" size="md" />)

    const wrapper = screen.getByTestId('bot-avatar')
    expect(wrapper.getAttribute('data-avatar-seed')).toBe('bot-1')
    expect(wrapper.className).toContain('size-8')
    expect(wrapper.className).toContain('rounded-lg')

    const img = wrapper.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
  })

  it('decodes persisted avatar metadata and applies size/radius tokens', () => {
    const encoded = encodeBotAvatar({ style: 'thumbs', seed: 'mochi', bg: '#f7d8df' })
    render(<BotAvatar avatar={encoded} seed="ignored-fallback" size="lg" label="Mochi avatar" />)

    const wrapper = screen.getByTestId('bot-avatar')
    expect(wrapper.getAttribute('data-avatar-seed')).toBe('mochi')
    expect(wrapper.getAttribute('data-avatar-bg')).toBe('#f7d8df')
    expect(wrapper.className).toContain('size-11')
    expect(wrapper.className).toContain('rounded-xl')

    const img = screen.getByRole('img', { name: 'Mochi avatar' })
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
  })
})
