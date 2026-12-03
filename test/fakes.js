'use strict'
// Fakes shared by the suites: the Gmail API behind a fake fetch (answers from the recorded shapes
// in fixtures/, never the network), Google's OAuth through a fake ctx.oauth, and a cc-cockpit ctx
// written from `ccc guide api` and `ccc guide types` (secrets, oauth, openExternal, the header).

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const API = 'https://gmail.googleapis.com'
const ME = 'me@example.com'
const NOW = Date.parse('2026-11-03T08:00:00Z')
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com'
const CLIENT_SECRET = 'GOCSPX-test-secret-0123456789ab'
const SETTINGS_CLIENT = { clientId: '555555555555-settingsclient.apps.googleusercontent.com', clientSecret: 'GOCSPX-settings-secret' }

const T = {
  t1: '18f0a1b2c3d4e5f1',
  t2: '18f0a1b2c3d4e5f2',
  t3: '18f0a1b2c3d4e5f3',
  a1: '18f0a1b2c3d4e5a1',
  a2: '18f0a1b2c3d4e5a2',
  a3: '18f0a1b2c3d4e5a3',
  c1: '18f0a1b2c3d4e5c1',
}

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'))
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

/** Bytes that sniff as a picture of the type (the magic number, then filler up to `size`). */
function picture(type = 'png', size = 64) {
  const head = {
    png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    gif: Buffer.from('GIF89a', 'latin1'),
    webp: Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBP', 'latin1')]),
  }[type]
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 7)])
}

/** A token registry the fake OAuth hands out and the fake Gmail accepts (`readonly`: tokens of a gmail.readonly grant). */
function tokens() {
  return { valid: new Set(), readonly: new Set(), n: 0 }
}

/**
 * A fake Gmail. `lists`: { unread, alerts, read } thread-id lists the searches answer (by the shape
 * of the query: `-is:unread` is Read, a positive `from:` is Alerts, the rest Unread). `threads`:
 * id -> a format=full thread (default: the fixtures). `historyId`: the mailbox's current one;
 * `changedSince(start)` says whether history has records (default: start !== historyId);
 * `historyTooOld`: history answers 404. `fail`: { [route]: status } for `profile`, `list:<lane>`,
 * `thread:<id>`, `history`, `modify:<id>`. `attachments`: `<messageId>` -> bytes (any attachment id of that message).
 * threads.modify (0.3.0) applies the label change to every message of the thread, moves the thread
 * between the Unread and Read lists, bumps the history id and records `{ id, body }` in
 * `state.modifies`; a token of a readonly grant gets Google's 403 insufficientPermissions.
 * `modifyGate`: a promise each modify waits for (to see the panel before Gmail answers).
 */
function fakeGmail(opts = {}) {
  const calls = []
  const reg = opts.tokens || tokens()
  const state = { historyId: opts.historyId || '1000', lists: opts.lists || { unread: [T.t1, T.t2, T.c1], alerts: [T.a1, T.a2, T.a3], read: [T.t3] }, modifies: [], modifyGate: opts.modifyGate || null }
  const threads = opts.threads || Object.fromEntries(Object.entries({ t1: T.t1, t2: T.t2, t3: T.t3, a1: T.a1, a2: T.a2, a3: T.a3, c1: T.c1 }).map(([k, id]) => [id, fixture(`thread-${k}.json`)]))
  const failOf = (route) => (opts.fail && opts.fail[route]) || 0
  const errorBody = (status) => (status === 401 ? fixture('error-401.json') : status === 429 ? fixture('error-429.json') : status === 403 ? fixture('error-403-scope.json') : { error: { code: status, message: 'boom' } })
  async function fetch(url, init = {}) {
    const headers = init.headers || {}
    const u = new URL(url)
    calls.push({ url, path: u.pathname, method: init.method || 'GET', body: init.body, auth: headers.Authorization, redirect: init.redirect, q: u.searchParams.get('q') })
    if (opts.routes) {
      const r = await opts.routes(u, init)
      if (r) return r
    }
    if (u.origin !== API) throw new Error(`fake gmail: unexpected host ${u.origin}`)
    const token = String(headers.Authorization || '').replace(/^Bearer /, '')
    if (!reg.valid.has(token)) return json(fixture('error-401.json'), 401)
    const p = u.pathname.replace(/^\/gmail\/v1\/users\/me/, '')
    if (p === '/profile') {
      if (failOf('profile')) return json(errorBody(failOf('profile')), failOf('profile'))
      return json({ ...fixture('profile.json'), historyId: state.historyId })
    }
    if (p === '/labels') return json(fixture('labels.json'))
    if (p === '/history') {
      if (failOf('history')) return json(errorBody(failOf('history')), failOf('history'))
      if (opts.historyTooOld) return json({ error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' } }, 404)
      const start = u.searchParams.get('startHistoryId')
      const changed = opts.changedSince ? opts.changedSince(start) : start !== state.historyId
      return json(changed ? { history: [{ id: state.historyId, messages: [{ id: 'x' }] }], historyId: state.historyId, nextPageToken: 'more' } : { historyId: state.historyId })
    }
    if (p === '/threads') {
      const q = u.searchParams.get('q') || ''
      const lane = /^-is:unread/.test(q) ? 'read' : /(^|\s)\{?from:/.test(q) ? 'alerts' : 'unread'
      if (failOf(`list:${lane}`)) return json(errorBody(failOf(`list:${lane}`)), failOf(`list:${lane}`))
      const ids = state.lists[lane] || []
      const max = Number(u.searchParams.get('maxResults')) || 100
      const start = Number(u.searchParams.get('pageToken') || 0)
      const page = ids.slice(start, start + max)
      const next = start + max < ids.length ? String(start + max) : undefined
      return json({ threads: page.map((id) => ({ id, snippet: '', historyId: threads[id] ? threads[id].historyId : '1' })), resultSizeEstimate: ids.length, ...(next ? { nextPageToken: next } : {}) })
    }
    const mm = /^\/threads\/([A-Za-z0-9_-]+)\/modify$/.exec(p)
    if (mm) {
      if (init.method !== 'POST') return json({ error: { code: 405, message: 'POST only' } }, 405)
      if (reg.readonly.has(token)) return json(fixture('error-403-scope.json'), 403)
      if (state.modifyGate) await state.modifyGate
      if (failOf(`modify:${mm[1]}`)) return json(errorBody(failOf(`modify:${mm[1]}`)), failOf(`modify:${mm[1]}`))
      const t = threads[mm[1]]
      if (!t) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404)
      const body = JSON.parse(init.body)
      state.modifies.push({ id: mm[1], body })
      const add = body.addLabelIds || []
      const remove = body.removeLabelIds || []
      state.historyId = String(Number(state.historyId) + 1)
      t.historyId = state.historyId
      for (const m of t.messages) m.labelIds = [...new Set([...(m.labelIds || []).filter((l) => !remove.includes(l)), ...add])]
      const unread = t.messages.some((m) => m.labelIds.includes('UNREAD'))
      const drop = (lane) => (state.lists[lane] = (state.lists[lane] || []).filter((x) => x !== t.id))
      if (unread) {
        if ((state.lists.read || []).includes(t.id)) (drop('read'), state.lists.unread.unshift(t.id))
      } else {
        const wasAlert = (state.lists.alerts || []).includes(t.id)
        const wasUnread = (state.lists.unread || []).includes(t.id)
        drop('alerts')
        drop('unread')
        if (wasUnread && !wasAlert) state.lists.read.unshift(t.id)
      }
      return json({ id: t.id, messages: t.messages.map((m) => ({ id: m.id, threadId: t.id, labelIds: m.labelIds })) })
    }
    const tm = /^\/threads\/([A-Za-z0-9_-]+)$/.exec(p)
    if (tm) {
      if (failOf(`thread:${tm[1]}`)) return json(errorBody(failOf(`thread:${tm[1]}`)), failOf(`thread:${tm[1]}`))
      const t = threads[tm[1]]
      if (!t) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404)
      if (u.searchParams.get('format') === 'full') return json(t)
      const want = new Set(u.searchParams.getAll('metadataHeaders').map((h) => h.toLowerCase()))
      return json({
        id: t.id,
        historyId: t.historyId,
        messages: t.messages.map((m) => ({ id: m.id, threadId: m.threadId, labelIds: m.labelIds, snippet: m.snippet, historyId: m.historyId, internalDate: m.internalDate, payload: { mimeType: m.payload.mimeType, headers: m.payload.headers.filter((h) => want.has(h.name.toLowerCase())) } })),
      })
    }
    const am = /^\/messages\/([A-Za-z0-9_-]+)\/attachments\/([A-Za-z0-9_-]+)$/.exec(p)
    if (am) {
      const bytes = opts.attachments && opts.attachments[am[1]]
      if (opts.attachmentDelay) await new Promise((r) => setTimeout(r, opts.attachmentDelay))
      if (!bytes) return json({ error: { code: 404, message: 'no such attachment' } }, 404)
      return json({ size: bytes.length, data: Buffer.from(bytes).toString('base64url') })
    }
    return json({ error: { code: 404, message: 'not found' } }, 404)
  }
  return { fetch, calls, state, threads, tokens: reg }
}

/**
 * A fake ctx.oauth. `authorize` and `refresh` record their specs and hand out tokens the fake
 * Gmail accepts. `invalidGrant: true` makes refresh fail the way the app's ctx.oauth does.
 * `noRefreshToken`: authorize sends none. `authorizeError`: authorize rejects with it.
 * `readonly` (settable later as `o.readonly`): the grant is gmail.readonly (a sign-in from 0.2.0,
 * or the Gmail box unticked): its tokens read but get 403 on a write. `scopeField`: authorize and
 * refresh return the token response's `scope` (cc-cockpit's ctx.oauth does not, as of 0.9.3).
 */
function fakeOAuth(reg, opts = {}) {
  const o = {
    authorizes: [],
    refreshes: [],
    invalidGrant: Boolean(opts.invalidGrant),
    readonly: Boolean(opts.readonly),
    scopeField: opts.scopeField || null,
    grants: new Map(), // refresh token -> readonly (a refresh keeps its grant's scope, as Google's)
    async authorize(spec) {
      o.authorizes.push(structuredClone(spec))
      if (o.authorizeError) throw new Error(o.authorizeError)
      if (o.gate) await o.gate
      const t = `ya29.access-${++reg.n}`
      reg.valid.add(t)
      if (o.readonly) reg.readonly.add(t)
      const rt = opts.noRefreshToken ? null : `1//refresh-${reg.n}`
      if (rt) o.grants.set(rt, o.readonly)
      return { accessToken: t, refreshToken: rt, expiresAt: (opts.now || (() => NOW))() + 3600000, ...(o.scopeField ? { scope: o.scopeField } : {}) }
    },
    async refresh(spec, refreshToken) {
      o.refreshes.push({ spec: structuredClone(spec), refreshToken })
      if (o.invalidGrant) throw new Error('the token endpoint refused the request: HTTP 400 (invalid_grant)')
      if (o.refreshError) throw new Error(o.refreshError)
      const t = `ya29.access-${++reg.n}`
      reg.valid.add(t)
      if (o.grants.has(refreshToken) ? o.grants.get(refreshToken) : o.readonly) reg.readonly.add(t)
      return { accessToken: t, refreshToken: o.rotate ? `1//rotated-${reg.n}` : null, expiresAt: (opts.now || (() => NOW))() + 3600000 }
    },
  }
  return o
}

/** A fake ctx.secrets: a Map, with `failSet` to play a locked keyring. */
function fakeSecrets() {
  const m = new Map()
  const s = {
    map: m,
    failSet: null,
    async get(k) {
      return m.has(k) ? m.get(k) : null
    },
    async set(k, v) {
      if (s.failSet) throw new Error(s.failSet)
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(k)) throw new Error(`bad secret key ${k}`)
      if (typeof v !== 'string' || v.length > 65536) throw new Error('bad secret value')
      m.set(k, v)
    },
    async delete(k) {
      m.delete(k)
    },
    async keys() {
      return [...m.keys()].sort()
    },
  }
  return s
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-test-'))
}

/** An in-memory ctx.storage (structured clones both ways, like the app's JSON store). */
function fakeStorage() {
  const store = new Map()
  return {
    map: store,
    async get(k) {
      return store.has(k) ? structuredClone(store.get(k)) : undefined
    },
    async set(k, v) {
      store.set(k, structuredClone(v))
    },
    async delete(k) {
      store.delete(k)
    },
    async keys() {
      return [...store.keys()]
    },
  }
}

/**
 * A ctx good enough for dist/host.js: in-memory storage and secrets, recorded posts, headers,
 * badges, sessions, perView overlays (fakeOverlay), openExternal (the url in `external`, its options in
 * `externalOpts`); services `triage` and `jira` from `opts`. `opts.old`: the members cc-cockpit 0.9.1 added
 * are left out. `opts.oldApp`: 0.27.0 (no notes, Ask, announcements or parts); `opts.noPerView`: an app before
 * overlays in every view; `opts.overlayRefuse`: main refuses every overlay.
 */
function fakeCtx(opts = {}) {
  const panelListeners = []
  const actionListeners = []
  const settingsListeners = []
  const dataDir = opts.dataDir || tmpDir()
  const services = { triage: opts.triage || null, jira: opts.jira || null }
  const ctx = {
    api: 1,
    pluginId: 'bronos.gmail',
    projectDir: dataDir,
    dataDir,
    settings: Object.freeze({ project: opts.project || {}, app: opts.app || {} }),
    posts: [],
    headers: [],
    badges: [],
    logs: [],
    sent: [],
    opened: [],
    external: [],
    externalOpts: [],
    overlays: [],
    parts: [],
    announceListeners: [],
    buttonProviders: [],
    schedules: [],
    sessionList: opts.sessions || [],
    onSettingsChange(fn) {
      settingsListeners.push(fn)
      return () => {}
    },
    async changeSettings(project, app = ctx.settings.app) {
      ctx.settings = Object.freeze({ project, app })
      for (const fn of settingsListeners) await fn(ctx.settings)
    },
    storage: opts.storage || fakeStorage(),
    appStorage: opts.appStorage || fakeStorage(),
    // The html settings page's backend (app 0.10.1+): openSettingsPage() plays the page.
    settingsPage: {
      onOpen(fn) {
        ctx.settingsPageOpen = fn
        return () => {}
      },
    },
    openSettingsPage(scope = 'app') {
      const page = { scope, posts: [], listeners: [], closers: [] }
      ctx.settingsPageOpen({ scope, post: (m) => page.posts.push(structuredClone(m)), onMessage: (fn) => (page.listeners.push(fn), () => {}), onClose: (fn) => (page.closers.push(fn), () => {}) })
      page.send = async (m) => {
        for (const fn of page.listeners) await fn(structuredClone(m))
      }
      return page
    },
    /** A service event to our `use` handle's listeners (as the provider's ctx.services.emit). */
    async serviceEvent(name, event, data) {
      const h = ctx.handles[name]
      for (const fn of (h && h.listeners[event]) || []) await fn(structuredClone(data))
    },
    secrets: opts.secrets || fakeSecrets(),
    oauth: opts.oauth,
    log: {
      info: (...a) => ctx.logs.push(['info', a.join(' ')]),
      warn: (...a) => ctx.logs.push(['warn', a.join(' ')]),
      error: (...a) => ctx.logs.push(['error', a.join(' ')]),
    },
    badge: (panel, v) => ctx.badges.push(v),
    schedule(seconds, fn) {
      const s = { seconds, fn, stopped: false }
      ctx.schedules.push(s)
      return () => {
        s.stopped = true
      }
    },
    async exec(argv) {
      throw new Error(`the plugin must not exec (${argv[0]})`)
    },
    async openExternal(url, o) {
      if (ctx.externalError) throw new Error(ctx.externalError)
      ctx.external.push(url)
      ctx.externalOpts.push(o === undefined ? undefined : structuredClone(o))
    },
    panels: {
      post: (panel, m) => {
        if (JSON.stringify(m).length > 1024 * 1024) throw new Error('panel message over 1 MiB')
        ctx.posts.push(structuredClone(m))
      },
      onMessage: (panel, fn) => {
        panelListeners.push(fn)
        return () => {}
      },
      header: (panel, spec) => {
        if (spec && spec.meta && spec.meta.length > 120) throw new TypeError('meta over 120')
        ctx.headers.push(structuredClone(spec))
      },
      onAction: (panel, fn) => {
        actionListeners.push(fn)
        return () => {}
      },
      show() {},
    },
    async sendPanel(m) {
      for (const fn of panelListeners) await fn(m)
    },
    async clickAction(id) {
      for (const fn of actionListeners) await fn(id)
    },
    overlay: {
      start: (spec) => {
        if (guestOrigin()) throw new Error(GUEST_REFUSAL)
        return fakeOverlay(ctx, opts, structuredClone(spec), ctx.overlays)
      },
    },
    sessions: {
      async list() {
        return ctx.sessionList
      },
      async send(tabId, text) {
        ctx.sent.push({ tabId, text })
        return { delivered: true }
      },
      async open(o) {
        ctx.opened.push(o)
        return { tabId: 'new1' }
      },
    },
    cli: {
      register: (name, fn) => {
        ctx.cliName = name
        ctx.cliHandler = fn
        return () => {}
      },
    },
    async runCli(argv, cwd = dataDir) {
      return ctx.cliHandler(argv, { stdin: '', cwd, signal: new AbortController().signal })
    },
    services: {
      use: (name) => {
        const handle = { on: (ev, fn) => ((handle.listeners[ev] = handle.listeners[ev] || []).push(fn), () => {}), listeners: {} }
        ctx.handles[name] = handle
        return new Proxy(handle, {
          get(target, prop) {
            if (prop in target) return target[prop]
            return async (...args) => {
              const impl = services[name]
              if (!impl) throw new Error(`no enabled plugin in this project provides service "${name}"`)
              if (typeof impl[prop] !== 'function') throw new Error(`service "${name}" (plugin cockpit.${name}) has no method "${String(prop)}"`)
              return structuredClone(await impl[prop](...structuredClone(args)))
            }
          },
        })
      },
      available: (name) => Boolean(services[name]),
      // A newer app's pick for a used name (ctx.services.provider).
      provider: (name) => (services[name] ? `cockpit.${name}` : null),
      provide(name, impl) {
        ctx.provided[name] = impl
      },
      emit(name, event, data) {
        ctx.emitted.push({ name, event, data: structuredClone(data) })
      },
      caller: () => undefined,
    },
    handles: {},
    provided: {}, // services this plugin provides: name -> impl
    emitted: [], // ctx.services.emit calls
    lastState() {
      return [...ctx.posts].reverse().find((m) => m.type === 'state')
    },
  }
  if (opts.old) {
    delete ctx.oauth
    delete ctx.secrets
    delete ctx.openExternal
    delete ctx.panels.header
    delete ctx.panels.onAction
    delete ctx.settingsPage
  }
  // `opts.buttons`: an app with ctx.overlay.buttons (the inbox redesign); without it, as before.
  if (opts.buttons) ctx.overlay.buttons = (name, provider) => (ctx.buttonProviders.push({ name, provider }), () => {})
  // App 0.28.0 (the overlay foundation): notes, Ask, announcements and parts. `opts.oldApp` (0.27.0) has none.
  if (!opts.oldApp) {
    // Core's notes per key (ctx.notes): list, add, remove, onChange (`ctx.noteStore` holds them by key).
    ctx.noteStore = new Map()
    ctx.notes = (key) => {
      let n = ctx.noteStore.get(key)
      if (!n) ctx.noteStore.set(key, (n = { global: '', notes: [], listeners: [] }))
      const changed = () => n.listeners.slice().forEach((fn) => fn())
      return {
        async list() {
          return structuredClone({ global: n.global, notes: n.notes })
        },
        async add(note) {
          const x = { id: `n${n.notes.length + 1}`, quote: note.quote, text: note.text }
          n.notes.push(x)
          changed()
          return structuredClone(x)
        },
        async remove(id) {
          n.notes = n.notes.filter((x) => x.id !== id)
          changed()
        },
        onChange(fn) {
          n.listeners.push(fn)
          return () => (n.listeners = n.listeners.filter((f) => f !== fn))
        },
      }
    }
    ctx.overlay.onAnnounce = (kind, fn) => (ctx.announceListeners.push({ kind, fn }), () => {})
    ctx.overlay.part = (overlayId, spec) => fakeOverlay(ctx, opts, { ...spec, partOf: overlayId }, ctx.parts)
  }
  return ctx
}

/**
 * An overlay as `ctx.overlay.start` (or `part`) gives it to a perView plugin (docs/design-overlay-views.md):
 * copies connect with the app's `from` (`o.connect(from)`, `from.copy` set), `post(m, { copy })` reaches one
 * copy (recorded in `o.posts` as `{ copy, message }`; a copy that is gone is dropped), `o.send(m, from)` is a
 * page's post. The result waits for `o.close()` (Esc). `opts.noPerView`: an app before overlays in every view
 * (no onConnect); `opts.oldApp`: 0.27.0 (no onAsk, no announce); `opts.overlayRefuse`: main refuses it.
 */
// Core's cap on an overlay's own buttons (MAX_OVERLAY_BUTTONS): `start` and `setButtons` refuse a longer list.
const MAX_OVERLAY_BUTTONS = 4
function capButtons(b) {
  if (Array.isArray(b) && b.length > MAX_OVERLAY_BUTTONS) throw new Error(`at most ${MAX_OVERLAY_BUTTONS} overlay buttons`)
}

function fakeOverlay(ctx, opts, spec, list) {
  capButtons(spec.buttons)
  const o = { spec, posts: [], listeners: [], connects: [], disconnects: [], copies: new Map(), buttonHandlers: {}, buttons: spec.buttons || [], closed: false, focused: 0 }
  list.push(o)
  let close = null
  const result = opts.overlayRefuse ? Promise.reject(new Error(opts.overlayRefuse)) : new Promise((r) => (close = r))
  result.catch(() => {})
  o.close = (answer) => {
    o.closed = true
    for (const f of [...o.copies.values()]) o.disconnect(f)
    if (close) close(answer || { kind: 'dismissed' })
  }
  o.connect = (from) => {
    o.copies.set(from.copy, from)
    for (const fn of [...o.connects]) fn(structuredClone(from))
  }
  o.disconnect = (from) => {
    o.copies.delete(from.copy)
    for (const fn of [...o.disconnects]) fn(structuredClone(from))
  }
  o.send = (m, from) => o.listeners.forEach((fn) => fn(structuredClone(m), from === undefined ? undefined : structuredClone(from)))
  o.sent = (copy) => o.posts.filter((p) => p.copy === copy).map((p) => p.message)
  o.click = (id, from) => withOrigin(from, () => o.buttonHandlers[id](from))
  const handle = {
    result,
    post(message, options) {
      if (JSON.stringify(message).length > 1040384) throw new RangeError('overlay message over 1,040,384 chars of JSON')
      if (o.closed) return
      const copy = options && options.copy
      if (copy !== undefined && !o.copies.has(copy)) return
      o.posts.push({ copy, message: structuredClone(message) })
    },
    onMessage: (fn) => (o.listeners.push(fn), () => o.listeners.splice(o.listeners.indexOf(fn) >>> 0, 1)),
    onButton: (id, fn) => ((o.buttonHandlers[id] = fn), () => {}),
    setButtons: (b) => (capButtons(b), (o.buttons = structuredClone(b))),
    onDiscuss: (fn) => ((o.discuss = fn), () => {}),
    close() {
      o.close()
    },
    focus() {
      o.focused++
    },
  }
  if (!opts.noPerView) {
    handle.onConnect = (fn) => {
      o.connects.push(fn)
      for (const f of o.copies.values()) fn(structuredClone(f))
      return () => {}
    }
    handle.onDisconnect = (fn) => (o.disconnects.push(fn), () => {})
    handle.hide = () => {}
    handle.addSources = () => {}
  }
  if (!opts.oldApp && !opts.noPerView) {
    handle.onAsk = (fn) => ((o.ask = fn), () => {})
    handle.announce = (a) => (o.announced = a)
  }
  return handle
}

/**
 * What one copy of a kit page holds after the host's posts: `init` (access, tab), the last `state` (chunks
 * joined), `phase` ('loading' | 'failed' | 'ready'), the last `failed`, and the page's own messages in order.
 */
function kitView(o, copy) {
  const v = { init: null, state: undefined, phase: null, failed: null, own: [] }
  let chunks = null
  for (const m of o.sent(copy)) {
    if (m.type === 'cc-kit.init') v.init = m
    else if (m.type === 'cc-kit.loading') v.phase = 'loading'
    else if (m.type === 'cc-kit.failed') (v.phase = 'failed'), (v.failed = m)
    else if (m.type === 'cc-kit.state') (v.phase = 'ready'), (v.state = m.state)
    else if (m.type === 'cc-kit.chunk') {
      if (m.i === 0) chunks = []
      chunks.push(m.text)
      if (chunks.length === m.n) (v.phase = 'ready'), (v.state = JSON.parse(chunks.join('')))
    } else v.own.push(m)
  }
  return v
}

/** Waits until `fn()` is true (the host's work is async: the kit greets after a storage read). */
async function until(fn, ms = 3000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 2))
  }
}

// The copies of a perView overlay as the app names them (`from`): the owner's desktop, a write guest, a read guest.
const OWNER = { view: 'desktop', access: 'owner', copy: 'c-owner' }
const WRITER = { view: 'web:3', access: 'write', person: 'Bob', copy: 'c-write' }
const READER = { view: 'web:2', access: 'read', person: 'Ann', copy: 'c-read' }

/** A fake triage service: a hint decides, else priority by lane; records every call. */
function fakeTriage() {
  const t = {
    calls: [],
    overrides: {},
    async classify(source, items) {
      t.calls.push({ source, items })
      const results = {}
      for (const it of items) {
        const o = t.overrides[it.id]
        if (o) results[it.id] = { priority: o.priority, kind: null, confidence: 1, by: 'override' }
        else if (it.hint) results[it.id] = { priority: it.hint.priority, kind: null, confidence: 1, by: 'hint' }
        else results[it.id] = { priority: it.fields.lane === 'unread' ? 'action' : 'fyi', kind: 'request', confidence: 0.4, by: 'jev' }
      }
      return { results, stats: { items: items.length } }
    },
    async override(source, id, v) {
      t.overrides[id] = v
    },
    async clear(source, id) {
      const had = id in t.overrides
      delete t.overrides[id]
      return had
    },
  }
  return t
}

const JIRA_SITE = 'https://acme.atlassian.net'

/*
 * The app's origin view of a plugin's calls: a button handler's view follows its work only while the handler's
 * returned promise is pending (a dropped promise loses it, and main then reads the call as the desktop's), and main
 * refuses an overlay opened under a guest's view. Tests in one file run one at a time, so one list does.
 */
const origins = []
function withOrigin(from, fn) {
  const mark = { from }
  origins.push(mark)
  const drop = () => origins.splice(origins.indexOf(mark), 1)
  let r
  try {
    r = fn()
  } catch (e) {
    drop()
    throw e
  }
  if (r && typeof r.then === 'function') return Promise.resolve(r).finally(drop)
  drop()
  return r
}
const originNow = () => (origins.length ? origins[origins.length - 1].from : null)
const guestOrigin = () => origins.some((m) => !m.from || typeof m.from !== 'object' || m.from.access !== 'owner')
const GUEST_REFUSAL = "overlay: refused from a guest's view"

// What the Jira plugin takes as `from` (else it drops it and opens a plain issue window): a one-line `why` of 1 to
// 120 characters with none of its not-plain characters, and a positive `at`.
const JIRA_NOT_PLAIN = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/
// Jira also trims `why` (blank is refused) and takes a `source` only when it is the calling plugin.
function jiraTakesFrom(f, caller) {
  return Boolean(f) && typeof f === 'object' && f.source === caller && typeof f.id === 'string' && f.id.length > 0 && typeof f.why === 'string' && f.why.trim().length > 0 && f.why.length <= 120 && !JIRA_NOT_PLAIN.test(f.why) && Number.isFinite(f.at) && f.at > 0
}

/**
 * A fake bronos.jira `jira` service: `issues` key -> what issue() answers (merged over a default open
 * issue). `issueDelay` (ms), `site` (what site() answers). openIssue (v2, Jira 0.9.0) opens the issue's window;
 * `noOpenIssue`: a v1 Jira without it. `document` is here only to prove Gmail never calls it (0.8.0, D13).
 * Records every call.
 */
function fakeJiraService(opts = {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const j = {
    calls: [],
    issues: opts.issues || {},
    async site() {
      j.calls.push(['site'])
      return opts.site || { ready: true, site: JIRA_SITE, senders: ['jira@acme.atlassian.net'], account: { accountId: 'acc-1', displayName: 'Oleg Example' }, ...(opts.openFrom ? { openFrom: true } : {}) }
    },
    async issue(key, o) {
      j.calls.push(['issue', key, o])
      if (opts.issueDelay) await sleep(opts.issueDelay)
      const i = j.issues[key]
      if (!i) throw new Error(`jira: issue ${key}: Issue does not exist or you do not have permission to see it.`)
      return { key, summary: `Summary of ${key}`, status: 'In Progress', category: 'indeterminate', done: false, priority: 'High', type: 'Bug', assignee: 'Oleg Example', mine: true, lane: 'inProgress', url: `${JIRA_SITE}/browse/${key}`, updatedAt: 0, source: 'poll', at: 0, ...i }
    },
    async document(key) {
      j.calls.push(['document', key])
      throw new Error('Gmail must not draw the issue (D13)')
    },
  }
  if (!opts.noOpenIssue) {
    // `opts.openFrom`: a Jira that takes `from` (its site() says so, its answer too); `opts.openIssueDelay`: answers late.
    // Jira's window is an overlay: refused under a guest's view, like the app; `origins` records the view each call had.
    j.origins = []
    // Jira's issue windows: one per issue key, showing the item (`source:id`) whose `from` opened it. An open of the
    // same item focuses it (`focused: true`); another item's open replaces it, as Jira does. `j.closeWindow(id)` is
    // the person closing the window that shows that item.
    j.windows = new Map()
    j.opts = opts // live: a test may change what this Jira does between calls
    j.closeWindow = (id) => {
      for (const [key, item] of j.windows) if (item === `${opts.caller || 'bronos.gmail'}:${id}`) j.windows.delete(key)
    }
    j.openIssue = async (key, o) => {
      j.calls.push(['openIssue', key, o])
      j.origins.push(originNow())
      if (guestOrigin()) throw new Error(GUEST_REFUSAL)
      if (opts.openIssueDelay) await sleep(opts.openIssueDelay)
      if (opts.openIssueError) throw new Error(opts.openIssueError)
      // `opts.dropFrom`: a Jira that drops every `from` (a rule Gmail does not know): its plain window, no `from: true`.
      if (!(opts.openFrom && !opts.dropFrom && o && jiraTakesFrom(o.from, opts.caller || 'bronos.gmail'))) return { opened: true }
      const item = `${o.from.source}:${o.from.id}`
      const focused = j.windows.get(key) === item
      j.windows.set(key, item)
      return { opened: true, from: true, ...(focused ? { focused: true } : {}) }
    }
  }
  return j
}

module.exports = { jiraTakesFrom, withOrigin, fakeOverlay, kitView, until, OWNER, WRITER, READER, fakeJiraService, JIRA_SITE, fakeGmail, fakeOAuth, fakeSecrets, fakeStorage, fakeCtx, fakeTriage, tokens, fixture, tmpDir, picture, json, API, ME, NOW, T, CLIENT_ID, CLIENT_SECRET, SETTINGS_CLIENT }
