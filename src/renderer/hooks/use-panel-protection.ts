/**
 * Tiering protection subscriptions (Item #269).
 *
 * Reads the existing single-source stores through `useSyncExternalStore` with
 * primitive signatures: unchanged protection never notifies React, so stream
 * flushes do not re-render every mounted workspace tree. Missing/mocked store
 * surfaces degrade to "nothing protected" instead of throwing.
 */

import { useMemo, useSyncExternalStore } from 'react'
import { parseSessionSignature, protectedAcpSessionSignature } from '@/lib/acp-session-protection'
import {
  editorProtectionSignature,
  parseProtectionSignature,
  terminalProtectionSignature
} from '@/lib/panel-protection'
import * as acpStoreModule from '@/stores/acp-store'
import type { EditorFileState } from '@/stores/editor-store'
import * as editorStoreModule from '@/stores/editor-store'
import * as terminalStoreModule from '@/stores/terminal-store'

interface StoreLike {
  getState?: () => unknown
  subscribe?: (listener: () => void) => () => void
}

function storeOf(module: unknown, key: string): StoreLike | undefined {
  try {
    return (module as Record<string, unknown>)[key] as StoreLike | undefined
  } catch {
    // Vitest module mocks throw on an export the factory omitted.
    return undefined
  }
}

const noopSubscribe = (): (() => void) => () => {}

function makeSubscriber(read: () => StoreLike | undefined): (onChange: () => void) => () => void {
  return (onChange) => {
    const store = read()
    if (typeof store?.subscribe !== 'function') return noopSubscribe()
    return store.subscribe(() => onChange())
  }
}

const readAcpStore = (): StoreLike | undefined => storeOf(acpStoreModule, 'useAcpStore')
const readEditorStore = (): StoreLike | undefined => storeOf(editorStoreModule, 'useEditorStore')
const readTerminalStore = (): StoreLike | undefined =>
  storeOf(terminalStoreModule, 'useTerminalStore')

const subscribeAcp = makeSubscriber(readAcpStore)
const subscribeEditor = makeSubscriber(readEditorStore)
const subscribeTerminal = makeSubscriber(readTerminalStore)

function readAcpSignature(): string {
  const state = readAcpStore()?.getState?.()
  if (!state || typeof state !== 'object') return ''
  return protectedAcpSessionSignature(state as Parameters<typeof protectedAcpSessionSignature>[0])
}

function readEditorSignature(): string {
  const state = readEditorStore()?.getState?.() as
    | { openFiles?: Map<string, EditorFileState> }
    | undefined
  return editorProtectionSignature(state?.openFiles)
}

function readTerminalSignature(): string {
  const state = readTerminalStore()?.getState?.() as
    | { terminals?: Parameters<typeof terminalProtectionSignature>[0] }
    | undefined
  return terminalProtectionSignature(state?.terminals)
}

export function useProtectedAcpSessionSignature(): string {
  return useSyncExternalStore(subscribeAcp, readAcpSignature, () => '')
}

export function useProtectedAcpSessionIds(): Set<string> {
  const signature = useProtectedAcpSessionSignature()
  return useMemo(() => parseSessionSignature(signature), [signature])
}

export function useProtectedTerminalSignature(): string {
  return useSyncExternalStore(subscribeTerminal, readTerminalSignature, () => '')
}

export function useProtectedTerminalIds(): Set<string> {
  const signature = useProtectedTerminalSignature()
  return useMemo(() => parseProtectionSignature(signature), [signature])
}

export function useProtectedEditorSignature(): string {
  return useSyncExternalStore(subscribeEditor, readEditorSignature, () => '')
}

export function useDirtyEditorPaths(): Set<string> {
  const signature = useProtectedEditorSignature()
  return useMemo(() => parseProtectionSignature(signature), [signature])
}
