import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PeerMailInfo } from '@/lib/peer-mail'
import { useBotWorkspaceStore } from '@/stores/bot-workspace-store'
import { PeerMailBubble } from './PeerMailBubble'

const MAIL: PeerMailInfo = {
  kind: 'mail',
  msgType: 'handoff',
  fromSlug: 'bot-3',
  toSlug: 'bot-2',
  threadId: 'thread-1',
  subject: 'Check release',
  body: 'Line one\nLine two\nLine three\nLine four\nLine five',
  itemId: 'item-9',
  mailId: 'mail-42',
  diffOnly: false
}

beforeEach(() => {
  useBotWorkspaceStore.setState({
    bots: [
      {
        slug: 'bot-3',
        name: '架构Bot',
        avatar: null
      } as never
    ],
    loaded: true
  })
})

describe('PeerMailBubble', () => {
  it('cycles collapsed capsule -> preview card -> full body and back', () => {
    render(<PeerMailBubble peerMail={MAIL} messageId="m-peer" timestamp={1_720_000_000_000} />)
    const root = () => screen.getByTestId('peer-mail-m-peer')
    expect(root()).toHaveAttribute('data-state', 'collapsed')
    expect(root()).toHaveTextContent('架构Bot')
    expect(root()).toHaveTextContent('Check release')
    expect(screen.queryByText(/Related item id|bot_reply|协作约束/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /来自 架构Bot 的协作消息/ }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Line one')
    expect(root()).not.toHaveTextContent('Line five')

    fireEvent.click(screen.getByRole('button', { name: '展开' }))
    expect(root()).toHaveAttribute('data-state', 'expanded')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Line five')

    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    expect(root()).not.toHaveTextContent('Line five')

    fireEvent.click(screen.getByRole('button', { name: '折叠' }))
    expect(root()).toHaveAttribute('data-state', 'collapsed')
  })

  it('exposes the sender slug name fallback when the bot list has no entry', () => {
    useBotWorkspaceStore.setState({ bots: [], loaded: true })
    render(<PeerMailBubble peerMail={{ ...MAIL, fromSlug: 'ghost' }} messageId="m-ghost" />)
    expect(screen.getByTestId('peer-mail-m-ghost')).toHaveTextContent('ghost')
  })
})
