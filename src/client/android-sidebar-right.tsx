/**
 * DSH 0.4 native right-sidebar integration (`sidebarRight` + `sidebarRightTabs`).
 *
 * When the host exposes `sidebarRight` and `sidebarRightTabs` (DSH 0.4+), the
 * Android device panel renders directly inside the native Dockkit right sidebar:
 *   1. Resource tab (`dsh-resource://android-device/session/<sessionId>/<callId>`)
 *      opened by tool-row clicks, `android_boot` auto-open, or status capsule clicks.
 *   2. `+` guide launcher (`@zseven-w/dsh-android/panel`) so users can open the
 *      live Android surface directly from the right sidebar's new-tab guide.
 *
 * Purely structural types keep zero dependency on
 * `@deepseek-ai/dsh-client-ui-sidebar-right` and preserve the legacy panel host
 * fallback on DSH < 0.4.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { CSSProperties } from 'react'
import { androidCopy, type AndroidLocale } from './copy.js'
import { requestAndroidStatus, type AndroidStreamStatus, type AndroidSwitchResponse } from './protocol.js'
import { AndroidPanel } from './android-panel-connected.js'
import {
  androidPanelRequestKey,
  androidSwitchedPanelRequestOf,
  type AndroidPanelRequest,
  type AndroidPanelStore,
} from './android-panel-host.js'
import {
  androidPanelSourcesSnapshot,
  androidPanelSourcesVersion,
  registerAndroidPanelSource,
  resolveAndroidPanelSource,
  subscribeAndroidPanelSources,
} from './android-panel-trigger.js'
import { androidStreamStatusRequestOf } from './android-status-capsule.js'
import { ANDROID_DEVICE_PICKER_KEYFRAMES } from './android-device-picker.js'

export const ANDROID_SIDEBAR_RESOURCE_PREFIX = 'dsh-resource://android-device/session/'
export const ANDROID_SIDEBAR_TAB_ID = '@zseven-w/dsh-android'
export const ANDROID_SIDEBAR_TAB_KIND = 'android-device'
export const ANDROID_SIDEBAR_LAUNCHER_ID = '@zseven-w/dsh-android/panel'
export const ANDROID_SIDEBAR_LAUNCHER_KIND = 'android-device-launcher'

/** Build a canonical `dsh-resource://android-device/...` address for one call. */
export function androidSidebarResourceAddress(sessionId: string, callId: string): string {
  const safeSession = sessionId !== '' ? sessionId : 'default'
  const safeCall = callId !== '' ? callId : 'live'
  return `${ANDROID_SIDEBAR_RESOURCE_PREFIX}${encodeURIComponent(safeSession)}/${encodeURIComponent(safeCall)}`
}

/** Parse a `dsh-resource://android-device/session/<sessionId>/<callId>` address. */
export function parseAndroidSidebarResourceAddress(
  address: string,
): { sessionId: string; callId: string } | undefined {
  if (!address.startsWith(ANDROID_SIDEBAR_RESOURCE_PREFIX)) return undefined
  const [session, call, extra] = address.slice(ANDROID_SIDEBAR_RESOURCE_PREFIX.length).split('/')
  if (!session || !call || extra !== undefined) return undefined
  try {
    return { sessionId: decodeURIComponent(session), callId: decodeURIComponent(call) }
  } catch {
    return undefined
  }
}

export function AndroidSidebarIcon(props?: { size?: number }): React.JSX.Element {
  const size = props?.size ?? 16
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
      <line x1="9" y1="18.5" x2="15" y2="18.5" />
    </svg>
  )
}

/** Structural face of DSH 0.4 `ctx.sidebarRight`. */
export interface AndroidSidebarRightServiceLike {
  openResource(address: string, options?: Record<string, unknown>): void
  registerCloseHandler?: (kind: string, handler: () => void) => () => void
}

/** Structural face of DSH 0.4 `ctx.sidebarRightTabs`. */
export interface AndroidSidebarRightTabsLike {
  register(definition: {
    id: string
    kind: string
    patterns?: readonly string[]
    priority?: 'extension' | 'builtin' | 'fallback'
    keepMounted?: boolean
    canOpen?: (address: string) => boolean
    title: (address: string) => string
    guide?: ReadonlyArray<{
      id: string
      order: number
      title: () => string
      description?: () => string
      icon?: (props?: { size?: number }) => React.JSX.Element
    }>
  }): () => void
}

export interface AndroidSidebarTabRuntimeOptions {
  store: AndroidPanelStore
  subscribeTheme: (notify: () => void) => () => unknown
  getColorScheme: () => 'light' | 'dark'
  subscribeLocale: (notify: () => void) => () => unknown
  getLocale: () => string
}

const TAB_CONTAINER_STYLES: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  width: '100%',
  height: '100%',
  minHeight: 0,
  minWidth: 0,
  overflow: 'hidden',
}

const LAUNCHER_EMPTY_STYLES: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 10,
  height: '100%',
  padding: '24px 20px',
  textAlign: 'center',
  color: 'var(--dsw-alias-label-secondary, #888)',
  fontSize: 13,
}

const LAUNCHER_BTN_STYLES: CSSProperties = {
  font: 'inherit',
  fontSize: 12,
  padding: '5px 12px',
  borderRadius: 6,
  border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))',
  background: 'var(--dsw-alias-bg-layer-1, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  cursor: 'pointer',
}

function readTabAddressAndClose(props: Record<string, unknown>): {
  address: string
  closeTab: (() => void) | undefined
} {
  const useTabInfo = typeof props.useTabInfo === 'function'
    ? props.useTabInfo as () => {
        tab?: {
          contentId?: string
          navigation?: { address?: string }
          actions?: { close?: () => void }
        }
      }
    : undefined
  const info = useTabInfo?.()
  const address = typeof info?.tab?.contentId === 'string'
    ? info.tab.contentId
    : typeof info?.tab?.navigation?.address === 'string'
      ? info.tab.navigation.address
      : typeof props.address === 'string'
        ? props.address
        : ''
  const closeTab = typeof info?.tab?.actions?.close === 'function'
    ? () => info.tab?.actions?.close?.()
    : undefined
  return { address, closeTab }
}

function pickLatestSessionSource(sessionId: string): AndroidPanelRequest | undefined {
  const all = androidPanelSourcesSnapshot()
  let best: AndroidPanelRequest | undefined
  let bestTime = -1
  for (const src of all) {
    if (sessionId !== '' && src.sessionId !== sessionId) continue
    const t = typeof src.block?.time === 'number' ? src.block.time : 0
    if (t >= bestTime) {
      bestTime = t
      best = src
    }
  }
  return best
}

function useDeviceSwitchedHandler(
  request: AndroidPanelRequest | undefined,
  store: AndroidPanelStore,
): (result: AndroidSwitchResponse) => void {
  return useCallback((result: AndroidSwitchResponse): void => {
    if (request === undefined) return
    const next = androidSwitchedPanelRequestOf(request, result)
    store.replaceOpen(next)
    registerAndroidPanelSource({
      sessionId: next.sessionId,
      callId: next.callId,
      toolName: next.toolName,
      block: next.block,
    })
  }, [request, store])
}

/** Mounted body for `dsh-resource://android-device/**` inside DSH 0.4's right sidebar. */
export function AndroidSidebarTabBody(
  props: Record<string, unknown> & { runtime: AndroidSidebarTabRuntimeOptions },
): React.JSX.Element {
  const { runtime } = props
  const { address, closeTab } = readTabAddressAndClose(props)
  const parsed = parseAndroidSidebarResourceAddress(address)
  const store = runtime.store
  const activeRequest = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const sizeMode = useSyncExternalStore(store.subscribe, store.getSizeMode, store.getSizeMode)
  const frameStyle = useSyncExternalStore(store.subscribe, store.getFrameStyle, store.getFrameStyle)
  const colorScheme = useSyncExternalStore(runtime.subscribeTheme, runtime.getColorScheme, runtime.getColorScheme)
  const localeRaw = useSyncExternalStore(runtime.subscribeLocale, runtime.getLocale, runtime.getLocale)
  const locale: AndroidLocale = localeRaw === 'zh' ? 'zh' : 'en'
  const copy = androidCopy(locale)

  const resolvedFromCall = parsed !== undefined ? resolveAndroidPanelSource(parsed.callId) : undefined
  const request = (activeRequest !== undefined && (parsed === undefined || activeRequest.callId === parsed.callId))
    ? activeRequest
    : resolvedFromCall ?? activeRequest ?? pickLatestSessionSource(parsed?.sessionId ?? '')

  const handleDeviceSwitched = useDeviceSwitchedHandler(request, store)
  const handleClose = useCallback((): void => {
    store.close()
    closeTab?.()
  }, [store, closeTab])

  if (request === undefined) {
    return (
      <div style={LAUNCHER_EMPTY_STYLES} data-android-sidebar-empty="true">
        <AndroidSidebarIcon size={24} />
        <div style={{ fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }}>{copy.android}</div>
        <div>{copy.noPreview}</div>
      </div>
    )
  }

  return (
    <div style={TAB_CONTAINER_STYLES} data-android-panel-surface="sidebar-right">
      <AndroidPanel
        key={androidPanelRequestKey(request)}
        toolName={request.toolName}
        block={request.block}
        sessionId={request.sessionId}
        colorScheme={colorScheme}
        locale={locale}
        onClose={handleClose}
        sizeMode={sizeMode}
        onSizeModeChange={store.setSizeMode}
        frameStyle={frameStyle}
        onFrameStyleChange={store.setFrameStyle}
        onDeviceSwitched={handleDeviceSwitched}
      />
    </div>
  )
}

/** Mounted body for the `+` right-sidebar guide launcher (`@zseven-w/dsh-android/panel`). */
export function AndroidSidebarLauncherBody(
  props: Record<string, unknown> & { runtime: AndroidSidebarTabRuntimeOptions; sessionId?: string },
): React.JSX.Element {
  const { runtime } = props
  const { closeTab } = readTabAddressAndClose(props)
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const store = runtime.store
  const activeRequest = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const sizeMode = useSyncExternalStore(store.subscribe, store.getSizeMode, store.getSizeMode)
  const frameStyle = useSyncExternalStore(store.subscribe, store.getFrameStyle, store.getFrameStyle)
  const sourcesVersion = useSyncExternalStore(
    subscribeAndroidPanelSources,
    androidPanelSourcesVersion,
    androidPanelSourcesVersion,
  )
  const colorScheme = useSyncExternalStore(runtime.subscribeTheme, runtime.getColorScheme, runtime.getColorScheme)
  const localeRaw = useSyncExternalStore(runtime.subscribeLocale, runtime.getLocale, runtime.getLocale)
  const locale: AndroidLocale = localeRaw === 'zh' ? 'zh' : 'en'
  const copy = androidCopy(locale)

  const [polledStatus, setPolledStatus] = useState<AndroidStreamStatus>()
  const [checking, setChecking] = useState(false)

  const refreshStatus = useCallback((): void => {
    setChecking(true)
    void requestAndroidStatus(fetch).then(status => {
      setPolledStatus(status)
      if (status.running) {
        store.open(androidStreamStatusRequestOf(status, sessionId))
      }
    }).catch(() => {}).finally(() => { setChecking(false) })
  }, [sessionId, store])

  useEffect(() => {
    if (activeRequest !== undefined) return
    refreshStatus()
  }, [activeRequest, refreshStatus])

  const sessionSource = sourcesVersion >= 0 ? pickLatestSessionSource(sessionId) : undefined
  const statusRequest = polledStatus?.running ? androidStreamStatusRequestOf(polledStatus, sessionId) : undefined
  const request = activeRequest ?? sessionSource ?? statusRequest

  const handleDeviceSwitched = useDeviceSwitchedHandler(request, store)
  const handleClose = useCallback((): void => {
    store.close()
    closeTab?.()
  }, [store, closeTab])

  if (request === undefined) {
    return (
      <div style={LAUNCHER_EMPTY_STYLES} data-android-sidebar-launcher="empty">
        <AndroidSidebarIcon size={24} />
        <div style={{ fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)' }}>{copy.android}</div>
        <div>{locale === 'zh' ? '当前没有运行中的 Android 设备画面，可让 Agent 调用 android_boot 启动。' : 'No live Android device stream yet — ask the agent to run android_boot.'}</div>
        <button type="button" style={LAUNCHER_BTN_STYLES} disabled={checking} onClick={refreshStatus}>
          {checking ? copy.connecting : copy.refresh}
        </button>
      </div>
    )
  }

  return (
    <div style={TAB_CONTAINER_STYLES} data-android-panel-surface="sidebar-right">
      <AndroidPanel
        key={androidPanelRequestKey(request)}
        toolName={request.toolName}
        block={request.block}
        sessionId={request.sessionId}
        colorScheme={colorScheme}
        locale={locale}
        onClose={handleClose}
        sizeMode={sizeMode}
        onSizeModeChange={store.setSizeMode}
        frameStyle={frameStyle}
        onFrameStyleChange={store.setFrameStyle}
        onDeviceSwitched={handleDeviceSwitched}
      />
    </div>
  )
}

export interface InstalledAndroidSidebarRight {
  open: (request: AndroidPanelRequest) => boolean
  openIfIdle: (request: AndroidPanelRequest) => boolean
  dispose: () => void
}

/**
 * Mount DSH 0.4 native right-sidebar resource + launcher tabs.
 * Bridges `androidPanelStore()` so tool-row clicks, `android_boot` auto-open,
 * and status capsule clicks all reveal the native right-sidebar tab.
 */
export function installAndroidSidebarRight(options: {
  sidebarRight: AndroidSidebarRightServiceLike
  sidebarRightTabs: AndroidSidebarRightTabsLike
  slots: {
    inject: (name: string, register: () => () => void) => () => void
    register: (descriptor: Record<string, unknown>, component: (props: Record<string, unknown>) => React.JSX.Element) => () => void
  }
  runtime: AndroidSidebarTabRuntimeOptions
  document?: Document
}): InstalledAndroidSidebarRight {
  const { sidebarRight, sidebarRightTabs, slots, runtime } = options
  const store = runtime.store
  const ownerDocument = options.document ?? (typeof document !== 'undefined' ? document : undefined)

  let styleEl: HTMLStyleElement | undefined
  if (ownerDocument !== undefined && ownerDocument.querySelector('style[data-dsh-android-panel-keyframes="true"]') === null) {
    styleEl = ownerDocument.createElement('style')
    styleEl.dataset.dshAndroidPanelKeyframes = 'true'
    styleEl.textContent = ANDROID_DEVICE_PICKER_KEYFRAMES
    ownerDocument.head.append(styleEl)
  }

  const localeTitle = (): string => androidCopy(runtime.getLocale()).android
  const disposers: Array<() => void> = []

  disposers.push(sidebarRightTabs.register({
    id: ANDROID_SIDEBAR_TAB_ID,
    kind: ANDROID_SIDEBAR_TAB_KIND,
    patterns: ['dsh-resource://android-device/**'],
    priority: 'extension',
    keepMounted: true,
    canOpen: address => parseAndroidSidebarResourceAddress(address) !== undefined,
    title: address => {
      const parsed = parseAndroidSidebarResourceAddress(address)
      const src = parsed !== undefined ? resolveAndroidPanelSource(parsed.callId) : undefined
      const snap = store.getSnapshot()
      const chosenBlock = snap?.callId === parsed?.callId ? snap?.block : src?.block
      const meta = (chosenBlock !== undefined && 'meta' in chosenBlock ? chosenBlock.meta : undefined) as { device?: { name?: string; serial?: string } } | undefined
      const devName = meta?.device?.name ?? meta?.device?.serial
      return devName ? `${localeTitle()} · ${devName}` : localeTitle()
    },
  }))

  disposers.push(slots.inject('sidebar.right.pane.tab', () => slots.register(
    { name: 'sidebar.right.pane.tab', key: ANDROID_SIDEBAR_TAB_ID },
    tabProps => <AndroidSidebarTabBody {...tabProps} runtime={runtime} />,
  )))

  disposers.push(sidebarRightTabs.register({
    id: ANDROID_SIDEBAR_LAUNCHER_ID,
    kind: ANDROID_SIDEBAR_LAUNCHER_KIND,
    title: () => localeTitle(),
    guide: [{
      id: 'android-device',
      order: 67,
      title: () => localeTitle(),
      description: () => (runtime.getLocale() === 'zh'
        ? '查看并与 Android 模拟器或 USB 真机实时画面交互'
        : 'View and interact with live Android emulator or USB phone streams'),
      icon: AndroidSidebarIcon,
    }],
  }))

  disposers.push(slots.inject('sidebar.right.pane.tab', () => slots.register(
    {
      name: 'sidebar.right.pane.tab',
      key: ANDROID_SIDEBAR_LAUNCHER_ID,
      inject: (sessionId: string) => ({ sessionId: typeof sessionId === 'string' ? sessionId : '' }),
    },
    tabProps => <AndroidSidebarLauncherBody {...tabProps} runtime={runtime} />,
  )))

  if (typeof sidebarRight.registerCloseHandler === 'function') {
    disposers.push(sidebarRight.registerCloseHandler(ANDROID_SIDEBAR_TAB_KIND, () => {
      store.close()
    }))
  }

  let lastOpenedKey: string | undefined
  const openInSidebar = (request: AndroidPanelRequest): boolean => {
    const key = androidPanelRequestKey(request)
    lastOpenedKey = key
    store.open(request)
    try {
      sidebarRight.openResource(androidSidebarResourceAddress(request.sessionId, request.callId))
      return true
    } catch {
      return false
    }
  }

  const unsubscribeStore = store.subscribe(() => {
    const snap = store.getSnapshot()
    if (snap === undefined) {
      lastOpenedKey = undefined
      return
    }
    const key = androidPanelRequestKey(snap)
    if (key === lastOpenedKey) return
    lastOpenedKey = key
    try {
      sidebarRight.openResource(androidSidebarResourceAddress(snap.sessionId, snap.callId))
    } catch {
      // ignore if no session is mounted on screen yet
    }
  })
  disposers.push(unsubscribeStore)

  let disposed = false
  return {
    open(request) {
      if (disposed) return false
      return openInSidebar(request)
    },
    openIfIdle(request) {
      if (disposed || store.getSnapshot() !== undefined) return false
      return openInSidebar(request)
    },
    dispose() {
      if (disposed) return
      disposed = true
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* best-effort */ }
      }
      styleEl?.remove()
      styleEl = undefined
    },
  }
}
