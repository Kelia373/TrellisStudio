import { describe, expect, it } from 'vitest'
import {
  CHAT_PAYLOAD_CACHE_BYTE_BUDGET,
  CHAT_TRANSCRIPT_BYTE_BUDGET,
  estimatePayloadBytes,
  estimateRecordBytes,
  jsonStringByteLength,
  utf8ByteLength
} from '@/lib/chat-history-budget'

describe('chat history byte accounting (real UTF-8 JSON bytes)', () => {
  it('uses the 64 MiB transcript and 32 MiB payload-cache retention budgets', () => {
    expect(CHAT_TRANSCRIPT_BYTE_BUDGET).toBe(64 * 1024 * 1024)
    expect(CHAT_PAYLOAD_CACHE_BYTE_BUDGET).toBe(32 * 1024 * 1024)
  })

  it('counts JSON escapes and control characters exactly', () => {
    const samples = [
      '',
      'plain ascii',
      'quote " and backslash \\\\',
      '\\'.repeat(2048),
      'line\nbreak\t\ttab\r\u0000\u001f\b\f',
      '中文 emoji 😀 next 𐐷',
      'lone \ud800 high and \udc00 low'
    ]
    for (const sample of samples) {
      expect(jsonStringByteLength(sample)).toBe(
        new TextEncoder().encode(JSON.stringify(sample)).byteLength
      )
    }
  })

  it('measures records by their real serialized JSON UTF-8 bytes, not raw string length', () => {
    const record = {
      id: 'turn:escaped',
      role: 'user',
      blocks: [
        {
          type: 'text',
          text: '\\\\'.repeat(1024) + '\n\u0000"quoted" \\path'
        }
      ],
      streaming: false,
      timestamp: 1,
      seq: 1
    }
    const serialized = new TextEncoder().encode(JSON.stringify(record)).byteLength
    expect(estimateRecordBytes(record)).toBe(serialized)
    // Backslash-heavy content is about 2× its raw UTF-8 length in JSON; the
    // old bare-string estimate under-counted it (2,059 B vs 8,203 B class).
    const rawStringBytes = utf8ByteLength(record.blocks[0].text)
    expect(estimateRecordBytes(record)).toBeGreaterThanOrEqual(rawStringBytes * 2)
  })

  it('counts escaped keys and nested payloads exactly', () => {
    const payload = {
      metadata: {
        id: 's1',
        title: 'line\nbreak "quote" \\slash',
        messageCount: 1
      },
      messages: [
        {
          id: 'm1',
          role: 'user',
          blocks: [{ type: 'text', text: '\u0001\t\\' }],
          streaming: false,
          timestamp: 1
        }
      ],
      toolCalls: [
        {
          toolCallId: 'tc1',
          status: 'completed',
          rawInput: { 'odd\\key': 'a\nb\\c' }
        }
      ]
    }
    const expected =
      new TextEncoder().encode(JSON.stringify(payload.messages[0])).byteLength +
      new TextEncoder().encode(JSON.stringify(payload.toolCalls[0])).byteLength +
      new TextEncoder().encode(JSON.stringify(payload.metadata)).byteLength
    expect(estimatePayloadBytes(payload as never)).toBe(expected)
  })
})
