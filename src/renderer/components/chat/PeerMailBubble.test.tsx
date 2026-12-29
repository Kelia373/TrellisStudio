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
  it('expands from the compact status card into a clean bubble, then opens the full body and collapses back', () => {
    render(<PeerMailBubble peerMail={MAIL} messageId="m-peer" timestamp={1_720_000_000_000} />)
    const root = () => screen.getByTestId('peer-mail-m-peer')
    expect(root()).toHaveAttribute('data-state', 'collapsed')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Check release')
    expect(root()).not.toHaveTextContent('Line one')
    expect(screen.queryByText(/Related item id|bot_reply|协作约束/)).toBeNull()

    // Clicking the compact card expands it in place into the clean bubble.
    fireEvent.click(screen.getByRole('button', { name: /来自 架构Bot 的协作消息：Check release/ }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Line one')
    expect(root()).not.toHaveTextContent('Line five')

    // Expanding the full body keeps the bubble open with every line.
    fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
    expect(root()).toHaveAttribute('data-state', 'expanded')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Line five')

    // Collapsing the full body returns to the preview, then back to the card.
    fireEvent.click(screen.getByRole('button', { name: '收起全文' }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    expect(root()).not.toHaveTextContent('Line five')
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(root()).toHaveAttribute('data-state', 'collapsed')
    expect(root()).not.toHaveTextContent('Line one')
  })

  it('collapses back to the compact card when the bubble header is clicked', () => {
    render(<PeerMailBubble peerMail={MAIL} messageId="m-header" />)
    const root = () => screen.getByTestId('peer-mail-m-header')
    fireEvent.click(screen.getByRole('button', { name: /来自 架构Bot 的协作消息：Check release/ }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    fireEvent.click(screen.getByRole('button', { name: '收起来自 架构Bot 的协作消息' }))
    expect(root()).toHaveAttribute('data-state', 'collapsed')
  })

  it('shows a single-line sender name and hides 展开全文 when the body fits the preview', () => {
    render(
      <PeerMailBubble peerMail={{ ...MAIL, subject: '', body: 'Short body' }} messageId="m-short" />
    )
    const root = () => screen.getByTestId('peer-mail-m-short')
    expect(root()).toHaveTextContent('来自 架构Bot')
    expect(root()).toHaveTextContent('Short body')
    fireEvent.click(screen.getByRole('button', { name: /来自 架构Bot 的协作消息：Short body/ }))
    expect(root()).toHaveAttribute('data-state', 'preview')
    expect(screen.queryByRole('button', { name: '展开全文' })).toBeNull()
  })

  it('exposes the sender slug name fallback when the bot list has no entry', () => {
    useBotWorkspaceStore.setState({ bots: [], loaded: true })
    render(<PeerMailBubble peerMail={{ ...MAIL, fromSlug: 'ghost' }} messageId="m-ghost" />)
    expect(screen.getByTestId('peer-mail-m-ghost')).toHaveTextContent('ghost')
  })

  it('prefers the parsed fromName when the bot workspace has no matching slug entry', () => {
    useBotWorkspaceStore.setState({ bots: [], loaded: true })
    render(
      <PeerMailBubble
        peerMail={{ ...MAIL, fromName: 'Arch', fromSlug: 'arch' }}
        messageId="m-named"
      />
    )
    expect(screen.getByTestId('peer-mail-m-named')).toHaveTextContent('Arch')
  })

  it('keeps the conclusion after a mid-body Related marker and offers the original prompt entry', () => {
    useBotWorkspaceStore.setState({
      bots: [{ slug: 'arch', name: '架构Bot', avatar: null } as never],
      loaded: true
    })
    render(
      <PeerMailBubble
        peerMail={{
          ...MAIL,
          fromName: 'Arch',
          fromSlug: 'arch',
          body: 'Context.\n\nRelated item id: item-9\n\nConclusion stays.',
          rawText:
            'Peer mail received. Type: handoff. From bot: Arch (@arch).\n\nContext.\n\nRelated item id: item-9\n\nConclusion stays.'
        }}
        messageId="m-original"
      />
    )
    const root = () => screen.getByTestId('peer-mail-m-original')
    fireEvent.click(screen.getByRole('button', { name: /来自 架构Bot 的协作消息：Check release/ }))
    expect(root()).toHaveTextContent('Context.')
    fireEvent.click(screen.getByRole('button', { name: '展开全文' }))
    expect(root()).toHaveTextContent('Conclusion stays.')
    fireEvent.click(screen.getByRole('button', { name: '查看原文' }))
    expect(root()).toHaveTextContent('Peer mail received')
    fireEvent.click(screen.getByRole('button', { name: '查看正文' }))
    expect(root()).toHaveTextContent('Conclusion stays.')
  })
})
