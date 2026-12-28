import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeBotAvatar } from '@/lib/bot-avatar'
import { BotAvatar } from './BotAvatar'

afterEach(() => {
  cleanup()
})

describe('BotAvatar', () => {
  it('renders a deterministic offline bottts SVG when avatar is absent', () => {
    render(<BotAvatar avatar={null} seed="bot-1" size="md" />)

    const wrapper = screen.getByTestId('bot-avatar')
    expect(wrapper.getAttribute('data-avatar-style')).toBe('bottts')
    expect(wrapper.getAttribute('data-avatar-seed')).toBe('bot-1')
    expect(wrapper.className).toContain('size-8')
    expect(wrapper.className).toContain('rounded-lg')

    const img = wrapper.querySelector('img')
    expect(img).not.toBeNull()
    expect(img?.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
  })

  it('decodes persisted avatar metadata, upgrades legacy thumbs strings, and applies size/radius tokens', () => {
    render(
      <BotAvatar
        avatar="thumbs:mochi:f7d8df"
        seed="ignored-fallback"
        size="lg"
        label="Mochi avatar"
      />
    )

    const wrapper = screen.getByTestId('bot-avatar')
    expect(wrapper.getAttribute('data-avatar-style')).toBe('bottts')
    expect(wrapper.getAttribute('data-avatar-seed')).toBe('mochi')
    expect(wrapper.getAttribute('data-avatar-bg')).toBe('#f7d8df')
    expect(wrapper.className).toContain('size-11')
    expect(wrapper.className).toContain('rounded-xl')

    const img = screen.getByRole('img', { name: 'Mochi avatar' })
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true)
  })

  it('applies pixelated image rendering for pixel-art avatars', () => {
    const encoded = encodeBotAvatar({ style: 'pixel-art', seed: 'prism', bg: '#c8eee0' })
    render(<BotAvatar avatar={encoded} seed="ignored" size="sm" label="Pixel avatar" />)

    const wrapper = screen.getByTestId('bot-avatar')
    expect(wrapper.getAttribute('data-avatar-style')).toBe('pixel-art')
    expect(wrapper.className).toContain('size-6')
    expect(wrapper.className).toContain('rounded-md')

    const img = screen.getByRole('img', { name: 'Pixel avatar' })
    expect(img.className).toContain('[image-rendering:pixelated]')
  })
})
