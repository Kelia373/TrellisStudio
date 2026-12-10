import type { AppLanguage } from '../../types/settings'
import { translateText } from './translator'

const TRANSLATABLE_ATTRS = ['placeholder', 'title', 'data-text'] as const
const MAX_TRANSLATABLE_TEXT_LENGTH = 400

const IGNORED_TEXT_TAGS = new Set([
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'VAR',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'CANVAS',
  'TEXTAREA',
  'INPUT',
  'IFRAME',
  'WEBVIEW',
  'MATH',
  'AUDIO',
  'VIDEO'
])

const IGNORED_ANCESTOR_SELECTOR = [
  '[data-i18n-ignore]:not([data-i18n-ignore="false"])',
  '[data-no-translate]',
  '.notranslate',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '.cm-editor',
  '.xterm',
  '.ProseMirror',
  '.bn-editor',
  'code',
  'pre',
  'kbd',
  'samp',
  'var',
  'svg',
  'canvas'
].join(',')

const IGNORED_ATTR_ANCESTOR_SELECTOR = [
  '[data-i18n-ignore]:not([data-i18n-ignore="false"])',
  '[data-no-translate]',
  '.notranslate',
  '.cm-editor',
  '.xterm',
  '.ProseMirror',
  '.bn-editor'
].join(',')

const originalTextMap = new WeakMap<Text, string>()
const translatedTextMap = new WeakMap<Text, string>()
const originalAttrMap = new WeakMap<Element, Map<string, string>>()
const translatedAttrMap = new WeakMap<Element, Map<string, string>>()

let activeLanguage: AppLanguage = 'en'
let observer: MutationObserver | null = null
let originalDocumentTitle: string | null = null
let translatedDocumentTitle: string | null = null

function isIgnoredForText(node: Text): boolean {
  const parent = node.parentElement
  if (!parent) return true
  if (IGNORED_TEXT_TAGS.has(parent.tagName)) return true
  if (parent.closest(IGNORED_ANCESTOR_SELECTOR)) return true
  return false
}

function isIgnoredForAttributes(el: Element): boolean {
  if (el.closest(IGNORED_ATTR_ANCESTOR_SELECTOR)) return true
  return false
}

function translateTextNode(node: Text, language: AppLanguage): void {
  const currentValue = node.nodeValue
  if (!currentValue || currentValue.length > MAX_TRANSLATABLE_TEXT_LENGTH) return
  if (isIgnoredForText(node)) return

  // Skip if this value is already our own translated output.
  if (translatedTextMap.get(node) === currentValue) return

  const translated = translateText(currentValue, language)
  if (translated === currentValue) {
    originalTextMap.delete(node)
    translatedTextMap.delete(node)
    return
  }

  originalTextMap.set(node, currentValue)
  translatedTextMap.set(node, translated)
  node.nodeValue = translated
}

function restoreTextNode(node: Text): void {
  const original = originalTextMap.get(node)
  if (original === undefined) return
  if (node.nodeValue === translatedTextMap.get(node)) {
    node.nodeValue = original
  }
  originalTextMap.delete(node)
  translatedTextMap.delete(node)
}

function translateElementAttributes(el: Element, language: AppLanguage): void {
  if (isIgnoredForAttributes(el)) return

  for (const attr of TRANSLATABLE_ATTRS) {
    const currentValue = el.getAttribute(attr)
    if (!currentValue || currentValue.length > MAX_TRANSLATABLE_TEXT_LENGTH) continue

    const lastTranslated = translatedAttrMap.get(el)?.get(attr)
    if (lastTranslated === currentValue) continue

    const translated = translateText(currentValue, language)
    if (translated === currentValue) {
      originalAttrMap.get(el)?.delete(attr)
      translatedAttrMap.get(el)?.delete(attr)
      continue
    }

    let origAttrs = originalAttrMap.get(el)
    if (!origAttrs) {
      origAttrs = new Map<string, string>()
      originalAttrMap.set(el, origAttrs)
    }
    let transAttrs = translatedAttrMap.get(el)
    if (!transAttrs) {
      transAttrs = new Map<string, string>()
      translatedAttrMap.set(el, transAttrs)
    }
    origAttrs.set(attr, currentValue)
    transAttrs.set(attr, translated)
    el.setAttribute(attr, translated)
  }
}

function restoreElementAttributes(el: Element): void {
  const origAttrs = originalAttrMap.get(el)
  if (!origAttrs) return
  const transAttrs = translatedAttrMap.get(el)
  for (const [attr, original] of origAttrs.entries()) {
    if (el.getAttribute(attr) === transAttrs?.get(attr)) {
      el.setAttribute(attr, original)
    }
  }
  originalAttrMap.delete(el)
  translatedAttrMap.delete(el)
}

function translateSubtree(root: Node, language: AppLanguage): void {
  if (root.nodeType === Node.TEXT_NODE) {
    translateTextNode(root as Text, language)
    return
  }

  if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    return
  }

  if (root.nodeType === Node.ELEMENT_NODE) {
    const rootEl = root as Element
    if (rootEl.closest(IGNORED_ATTR_ANCESTOR_SELECTOR)) return
    translateElementAttributes(rootEl, language)
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    if (current.nodeType === Node.TEXT_NODE) {
      translateTextNode(current as Text, language)
    } else if (current.nodeType === Node.ELEMENT_NODE) {
      translateElementAttributes(current as Element, language)
    }
    current = walker.nextNode()
  }
}

function restoreSubtree(root: Node): void {
  if (root.nodeType === Node.ELEMENT_NODE) {
    restoreElementAttributes(root as Element)
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  let current = walker.nextNode()
  while (current) {
    if (current.nodeType === Node.TEXT_NODE) {
      restoreTextNode(current as Text)
    } else if (current.nodeType === Node.ELEMENT_NODE) {
      restoreElementAttributes(current as Element)
    }
    current = walker.nextNode()
  }
}

function syncDocumentTitle(language: AppLanguage): void {
  if (typeof document === 'undefined') return
  if (language === 'en') {
    if (originalDocumentTitle !== null && document.title === translatedDocumentTitle) {
      document.title = originalDocumentTitle
    }
    originalDocumentTitle = null
    translatedDocumentTitle = null
    return
  }
  const current = document.title
  if (!current || current === translatedDocumentTitle) return
  const translated = translateText(current, language)
  if (translated !== current) {
    originalDocumentTitle = current
    translatedDocumentTitle = translated
    document.title = translated
  }
}

function handleMutations(mutations: MutationRecord[]): void {
  if (activeLanguage === 'en') return

  const addedNodes = new Set<Node>()
  for (const mutation of mutations) {
    if (mutation.type === 'characterData') {
      if (mutation.target.nodeType === Node.TEXT_NODE) {
        translateTextNode(mutation.target as Text, activeLanguage)
      }
    } else if (mutation.type === 'attributes') {
      if (mutation.target.nodeType === Node.ELEMENT_NODE) {
        translateElementAttributes(mutation.target as Element, activeLanguage)
      }
    } else if (mutation.type === 'childList') {
      for (const node of mutation.addedNodes) {
        addedNodes.add(node)
      }
    }
  }

  for (const node of addedNodes) {
    translateSubtree(node, activeLanguage)
  }
}

function disconnectObserver(): void {
  if (observer) {
    observer.disconnect()
    observer = null
  }
}

/**
 * Synchronizes DOM UI text nodes and placeholder/title attributes with the
 * active application language. Completely inactive for English (`'en'`) and
 * restores original English strings losslessly when switching back from `'zh-CN'`.
 */
export function syncDocumentLanguage(language: AppLanguage): void {
  activeLanguage = language

  if (typeof document === 'undefined' || !document.body) return

  if (language === 'en') {
    disconnectObserver()
    restoreSubtree(document.body)
    syncDocumentTitle('en')
    return
  }

  translateSubtree(document.body, language)
  syncDocumentTitle(language)

  if (!observer && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(handleMutations)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [...TRANSLATABLE_ATTRS]
    })
  }
}

/** Test-only helper to disconnect any active observer and reset language state. */
export function resetDomTranslatorForTest(): void {
  disconnectObserver()
  if (typeof document !== 'undefined' && document.body) {
    restoreSubtree(document.body)
    syncDocumentTitle('en')
  }
  activeLanguage = 'en'
}
