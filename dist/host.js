'use strict'
// bronos.gmail: your Gmail in lanes (Unread, Alerts, Read), sorted by jev-triage; since 0.3.0 it
// marks threads read or unread, and changes nothing else in the mailbox.
// Plain JavaScript with no build step; the pure logic is in ./lib (node:test suites in test/).
// Design: docs/design.md. The app API: `ccc guide api` (this file uses only what it documents).
// Built the way bronos.jira is built (its host is the model for this one).
//
// Life of a project window: activate reads the settings, the sign-in state and the stored lanes,
// then polls every `pollMinutes` while the window is open (a closed project has no host, so it does
// nothing). A poll asks Gmail's history whether anything changed (almost free); only then, or every
// 10th poll, it runs the lane searches and reads the changed threads' headers; then triage judges
// what changed, and the state goes to the panel. Nothing is polled until an OAuth client is set
// and the person signed in with Google.
//
// Writes (0.3.0, design "Read state"): only the read state, through client.setUnread (the UNREAD
// label, nothing else; http.setThreadUnread is the plugin's only write), bounded by readstate.js's
// gate. Mark read / Mark unread on a row, `ccc gmail read|unread`, and opening a thread from the
// panel while the project setting markReadOnOpen is on (off by default since 0.4.0: a look should
// not take a thread out of Unread).

const path = require('node:path')
const { readSettings, readAppSettings } = require('./lib/settings')
const { createAuth, AuthError } = require('./lib/auth')
const { shortClientId } = require('./lib/oauth-client')
const { createClient } = require('./lib/client')
const { isBusy, WRITE_SCOPE_TEXT } = require('./lib/http')
const { createGate, overlayCache, GateStopped } = require('./lib/readstate')
const { poll, buildView, allRows, loadCache, emptyCache } = require('./lib/poll')
const { compactMessage } = require('./lib/model')
const { groupTitle } = require('./lib/alerts')
const { triageItem } = require('./lib/triage')
const { walkMessage, decodeText } = require('./lib/mime')
const { decode } = require('./lib/entities')
const { threadDocument, buildCards } = require('./lib/document')
const R = require('./lib/remote')
const { readableText, discussPrompt, gmailUrl, alertUrl } = require('./lib/readable')
const { selectImages, gatherImages, imageCache, dataUrlLength, MAX_IMAGE_BYTES, WAIT_MS } = require('./lib/images')
const { pickTab } = require('./lib/actions')
const { headerSpec } = require('./lib/header')
const { STEPS, linkUrl } = require('./lib/setup')
const { runCli } = require('./lib/cli')
const { jsonFile } = require('./lib/store')
const F = require('./lib/feed')
const { hashOf, sha, oneLine, cut, rowId, mapLimit, gmailId, emailAddress, ALERT } = require('./lib/util')
const J = require('./lib/jira')
const { MAX_TOTAL_CHARS } = require('./lib/images')
const V = require('./lib/views')
const C = require('./lib/content')
const { createLimiter } = require('./lib/limit')
// The overlay kit's host side (vendored and pinned, D9: vendor/cc-kit, test/kit-pin.test.js).
const { makePage } = require('../vendor/cc-kit/host/shared-page')

const PANEL = 'main'
const SOURCE = 'gmail' // the triage source name: verdicts, overrides and cases group by it
const TRIAGE_CHUNK = 500 // triage.classify takes at most 500 items a call
const ROWS_PER_LANE = 300 // the panel message stays far below the 1 MiB post limit
const CLI_WAIT_MS = 25000 // `ccc` gives a handler 30 s
const IMAGE_TIMEOUT_MS = 20000
const BACKOFF_MAX_MINUTES = 30
const ALERT_THREADS_SHOWN = 10 // design: opening an alert row shows its newest 10 threads
const CONTENT_WAIT_MS = 20000 // a content(id) call's budget: the thread, its long bodies and pictures
const CONTENT_RATE_MS = 60000 // after a 429 on a content read without Retry-After: none for this long
const BODY_PART_MAX = 2 * 1024 * 1024 // a text body Gmail did not send inline, fetched apart
// Jira mail (0.2.0, the bronos.jira plugin's `jira` service). A poll waits for Jira at most this long
// (site() and the lookups of one triage round); what lands later re-judges the rows.
const JIRA_SITE_WAIT_MS = 2000
const JIRA_LOOKUP_WAIT_MS = 4000
// Overlay buttons that close the item's overlay once they worked (Inbox's "Close the item after Mark read
// or Done", on unless the overlay's data says `closeOnAction: false`). Mark unread stays open.
const CLOSING_ACTIONS = new Set(['markRead'])
// ctx.overlay.start gives no "shown" signal: main's refusal (3 open, 10 a minute) rejects the handle's
// `result` within one host-to-main round trip, while an overlay that opened settles only when it
// closes. The mail window counts as up once this long passed without a rejection.
const OVERLAY_SETTLE_MS = 500
// The pictures of one mail window: at most this many (with MAX_TOTAL_CHARS of data URLs in all), so the
// window's state stays a few chunks under the kit's cap and a page holds a mail's worth of pictures.
const MAX_ASSETS = 30
// How long a Jira mail's open waits for the Jira plugin's openIssue (a host-local call that resolves once the
// issue's window is up); past it the mail window opens instead (a late issue window is accepted).
const OPEN_ISSUE_WAIT_MS = 5000
// ctx.appStorage key of the always-show senders (app-wide: the settings page edits it in any window).
const SENDERS_KEY = 'imageSenders'

let instance = null

/** What this app lacks of what the plugin needs (cc-cockpit 0.9.1); empty on a new enough app. */
function apiGaps(ctx) {
  const gaps = []
  if (!ctx.oauth || typeof ctx.oauth.authorize !== 'function' || typeof ctx.oauth.refresh !== 'function') gaps.push('ctx.oauth')
  if (!ctx.secrets || typeof ctx.secrets.get !== 'function') gaps.push('ctx.secrets')
  if (!ctx.panels || typeof ctx.panels.header !== 'function') gaps.push('ctx.panels.header')
  // ctx.openExternal came with cc-cockpit 0.9.1: it stands in for that version.
  if (typeof ctx.openExternal !== 'function') gaps.push('ctx.openExternal')
  return gaps
}

/**
 * The host, with its I/O injectable for the suites (`fetch`, timers, the clock). The app calls
 * `activate(ctx)`, which uses the real ones.
 */
function start(ctx, io = {}) {
  const fetchFn = io.fetch || globalThis.fetch
  const now = io.now || Date.now
  const triage = ctx.services.use('triage')
  const jira = ctx.services.use('jira')
  const cacheFile = jsonFile(ctx.dataDir, 'cache.json')
  const abort = new AbortController()
  const gaps = apiGaps(ctx)
  const tooOld = gaps.length ? `The Gmail plugin needs cc-cockpit 0.9.1 or later (this app has no ${gaps.join(', ')}). Update cc-cockpit, then reopen this project.` : null

  const S = {
    settings: readSettings(ctx.settings.project),
    cache: null, // poll.loadCache: the account, the lists and the threads' headers
    view: { lanes: [], unread: 0 },
    gen: 0, // bumped when the client or account changes: a poll of the old one is thrown away
    polling: null, // the running poll's promise: one at a time
    error: null, // the last poll's failure, shown as a notice
    laneErrors: {},
    stats: null,
    backoffMinutes: 0, // set while Gmail is busy (429 / 5xx): the poll interval, doubled each time
    verdicts: {}, // row id -> { priority, kind, confidence, by }
    sigs: {}, // row id -> hash of the triage item it was judged on
    triageError: null,
    classifying: Promise.resolve(),
    labels: null, // label id -> name, read once a run when a thread shows a user label
    ui: { collapsed: {}, expanded: {} }, // per lane id; `expanded` = Show all pressed
    notice: null, // { text, kind: 'info'|'error' } after an action, until dismissed or replaced
    clientError: null, // why the pasted client file was refused (shown by the paste box)
    choose: null, // { id, tabs } when Discuss needs the person to pick a tab
    // Mark read / unread shown before Gmail answers: thread id -> { unread, done, prev } (readstate.js).
    // `done`: Gmail took it; dropped after the next full poll that started later has read Gmail again.
    marks: new Map(),
    scopePromptHidden: false, // "Not now" on the sign-in-again prompt, for this run
    jiraKeys: new Map(), // row id -> the issue key of a Jira mail (classifyChanged), for the inbox-feed
    // Remote pictures (0.6.0): the app settings (Ask / Always, the proxy), the always-show senders as
    // last read from ctx.appStorage (read again on every open: another window may have changed it), and
    // the window keys the owner pressed Show images on this run (the next open loads them at once). The
    // pictures an open window has not loaded yet are its own (win.remote).
    app: readAppSettings(ctx.settings && ctx.settings.app),
    senders: [],
    shownKeys: new Set(),
    stopped: false,
  }
  const cfg = () => S.settings.cfg

  const auth = tooOld ? null : createAuth({ oauth: ctx.oauth, secrets: ctx.secrets, storage: ctx.storage, log: ctx.log, now })
  const gmail = createClient({ getToken: () => auth.token(), invalidate: () => auth.invalidate(), fetch: fetchFn })
  const signedIn = () => Boolean(auth) && auth.status().signedIn
  const clientHash = () => {
    const c = auth && auth.client()
    return c ? sha(c.clientId, 12) : ''
  }

  // ---- stored state ----

  const ready = (async () => {
    await loadSenders()
    const ui = await ctx.storage.get('ui').catch(() => undefined)
    if (ui && typeof ui === 'object') {
      const obj = (v) => (v && typeof v === 'object' ? { ...v } : {})
      S.ui = { collapsed: obj(ui.collapsed), expanded: obj(ui.expanded) }
    }
    if (!auth) return
    await auth.load(cfg())
    S.cache = loadCache(await cacheFile.read(null), clientHash())
    const t = await ctx.storage.get('triage').catch(() => undefined)
    if (t && S.cache.account && t.account === S.cache.account && t.verdicts && t.sigs) {
      S.verdicts = t.verdicts
      S.sigs = t.sigs
    }
    rebuild()
  })().catch((e) => ctx.log.error('loading the stored state failed:', e && e.stack ? e.stack : e))

  function saveCache() {
    if (!S.cache) return Promise.resolve()
    return cacheFile.write(S.cache).catch((e) => ctx.log.warn('writing the thread cache failed:', e.message))
  }
  function saveTriage() {
    return ctx.storage.set('triage', { account: S.cache && S.cache.account, verdicts: S.verdicts, sigs: S.sigs }).catch((e) => ctx.log.warn('saving triage verdicts failed:', e.message))
  }

  /** Forget everything of the previous client or account: lanes, verdicts, a running poll's result. */
  function resetAccount() {
    S.gen++
    S.cache = emptyCache(clientHash())
    S.verdicts = {}
    S.sigs = {}
    S.error = null
    S.laneErrors = {}
    S.stats = null
    S.labels = null
    S.backoffMinutes = 0
    S.marks.clear()
    images = null
    rebuild()
    void saveCache()
    void saveTriage()
  }

  let images = null
  /** The image cache of the signed-in account. */
  function imgCache() {
    const account = (S.cache && S.cache.account) || ''
    if (!images || images.account !== account) images = { account, cache: imageCache(path.join(ctx.dataDir, 'images'), account) }
    return images.cache
  }

  // ---- the view ----

  /** The cache with the pending marks laid over it (what the panel and the feed show before the calls land). */
  function markedCache() {
    return overlayCache(S.cache, new Map([...S.marks].map(([id, m]) => [id, m.unread])))
  }

  function rebuild() {
    S.view = S.cache && signedIn() ? buildView({ cfg: cfg(), cache: markedCache(), verdicts: triageOn() ? S.verdicts : {} }) : { lanes: [], unread: 0 }
    try {
      ctx.badge(PANEL, S.view.unread || null)
    } catch (e) {
      ctx.log.warn('badge:', e.message)
    }
  }

  function triageOn() {
    return ctx.services.available('triage')
  }
  function jiraOn() {
    return ctx.services.available('jira')
  }

  // ---- Jira mail (lib/jira.js; optional: without the jira service nothing here runs) ----

  const jiraSite = J.createSiteCache({ site: () => jira.site(), now })
  const lookups = J.createLookups({ issue: (key, o) => jira.issue(key, o), now, onLate: () => void classifyChanged() })

  /** The Jira hints of the rows that are Jira mail: row id -> `{ key, hint? , floor? }`. */
  async function jiraHints(rows, me) {
    const out = new Map()
    if (!jiraOn()) return out
    const j = await jiraSite.get(JIRA_SITE_WAIT_MS)
    if (!j) return out
    const found = []
    for (const r of rows) {
      const f = J.jiraFacts(r, j, me)
      if (f) found.push([r.id, f])
    }
    if (!found.length) return out
    // A move needs no lookup (rule 1); the others ask Jira, bounded in time.
    const wants = found.filter(([, f]) => f.key && !J.jiraHint(f, undefined)).map(([, f]) => ({ key: f.key, newestAt: f.newestAt }))
    const r = await lookups.ensure(wants, io.jiraLookupWaitMs === undefined ? JIRA_LOOKUP_WAIT_MS : io.jiraLookupWaitMs)
    if (r.late) ctx.log.info(`jira: ${r.late} issue lookup(s) still running; those rows are judged again when they land`)
    for (const [id, f] of found) {
      const h = J.jiraHint(f, f.key ? lookups.peek(f.key, f.newestAt) : undefined)
      out.set(id, { key: f.key, ...(h && h.hint ? { hint: h.hint } : {}), ...(h && h.floor ? { floor: h.floor } : {}) })
    }
    return out
  }

  /** Resolves null once an overlay is up (no refusal within OVERLAY_SETTLE_MS, or it already ended), else main's refusal. */
  function overlayRefusal(handle) {
    let timer
    const wait = new Promise((resolve) => (timer = setTimeout(resolve, io.overlaySettleMs === undefined ? OVERLAY_SETTLE_MS : io.overlaySettleMs, null)))
    return Promise.race([handle.result.then(() => null, (e) => e || new Error('refused')), wait]).finally(() => clearTimeout(timer))
  }

  /** A promise that rejects after `ms` (another plugin's service calls have no timeout of their own). */
  function within(p, ms, what) {
    let timer
    return Promise.race([p, new Promise((_, rej) => (timer = setTimeout(() => rej(Object.assign(new Error(`${what} did not answer in time`), { timeout: true })), ms)))]).finally(() => clearTimeout(timer))
  }

  /**
   * The Jira issue a thread opened in full is about, when it is Jira mail: `{ key, url }` (the issue's page on
   * the service's site), for a mail window whose row named no key (it was in a body): the window then offers
   * "Issue KEY". Only the key leaves this plugin; Gmail never draws the issue itself. Null for any other mail, an
   * alert group, or without Jira.
   */
  async function jiraIssueOf(t) {
    if (t.alert || !jiraOn()) return null
    const j = await jiraSite.get(JIRA_SITE_WAIT_MS)
    if (!j) return null
    const facts = t.messages.map(compactMessage)
    const texts = []
    t.messages.forEach((raw, i) => {
      if (!J.isFromJira(facts[i], j.senders)) return
      const w = walkMessage(raw)
      const extra = t.bodies && t.bodies.get(String(raw.id))
      for (const x of [w.html, w.plain, extra && extra.html, extra && extra.plain]) if (x) texts.push(decode(x))
    })
    const found = J.threadIssue({ title: t.title, facts, texts }, j)
    return found ? { key: found.key, url: `${j.site}/browse/${found.key}` } : null
  }

  // ---- polling ----

  /** Poll now unless a poll is running (then that one's promise). Never rejects. */
  function pollNow(reason, force = false) {
    if (S.polling) return S.polling
    if (!auth || S.stopped) return Promise.resolve()
    S.polling = (async () => {
      try {
        await ready
        if (!signedIn()) return
        const gen = S.gen
        const cache = S.cache
        // Marks Gmail took before this poll started: a full poll reads them back, so they can go.
        const settled = [...S.marks].filter(([, m]) => m.done)
        const r = await poll({ client: gmail, cfg: cfg(), cache, force, now: now(), signal: abort.signal })
        if (gen !== S.gen) return // signed out or another client meanwhile: not this account's lanes
        S.stats = r.stats
        S.laneErrors = r.laneErrors
        S.error = null
        let cleared = false
        // Only a full poll: a "no change" answer did not read the lists again.
        if (r.full) for (const [id, m] of settled) if (S.marks.get(id) === m) cleared = S.marks.delete(id) || cleared
        if (r.changed || cleared) rebuild()
        for (const e of r.stats.threadErrors) ctx.log.warn(`reading thread ${e.id} failed: ${e.message}`)
        for (const [lane, m] of Object.entries(r.laneErrors)) ctx.log.warn(`${lane} search: ${m}`)
        await saveCache()
        ctx.log.info(`poll (${reason}): ${r.full ? `${r.stats.listed} listed, ${r.stats.fetched} read${r.stats.note ? `, ${r.stats.note}` : ''}` : 'no change'}`)
        // Some thread reads were refused as busy: what was read is shown, and the polls slow down.
        if (r.busy) failed(reason, r.busy)
        else if (S.backoffMinutes) {
          S.backoffMinutes = 0
          reschedule()
        }
        postState()
        if (r.changed) await classifyChanged()
      } catch (e) {
        failed(reason, e)
      } finally {
        S.polling = null
        postState()
        emitWithLabels()
      }
    })()
    postState()
    return S.polling
  }

  function failed(reason, e) {
    if (e instanceof AuthError && (e.kind === 'invalidGrant' || e.kind === 'signedOut')) {
      // The panel shows the sign-in again, with the reason; not an error notice on top of it.
      S.error = null
      rebuild()
      ctx.log.warn(`poll (${reason}): signed out (${e.kind})`)
      return
    }
    if (isBusy(e)) {
      S.backoffMinutes = Math.min(BACKOFF_MAX_MINUTES, (S.backoffMinutes || cfg().pollMinutes) * 2)
      reschedule()
      S.error = `${e.message} (every ${S.backoffMinutes} min for now).`
    } else {
      S.error = e && e.message ? e.message : String(e)
    }
    ctx.log.error(`poll (${reason}) failed: ${S.error}`)
  }

  let stopSchedule = null
  let scheduledMinutes = 0
  function reschedule() {
    if (tooOld) return
    const minutes = S.backoffMinutes || cfg().pollMinutes
    if (stopSchedule && minutes === scheduledMinutes) return
    if (stopSchedule) stopSchedule()
    scheduledMinutes = minutes
    // The tick only starts a poll and returns: a first poll can outlast ctx.schedule's 60 s per
    // run, and pollNow already keeps polls from overlapping.
    stopSchedule = ctx.schedule(minutes * 60, () => {
      void pollNow('schedule')
    })
  }
  reschedule()
  // Not inside activate: the poll ends in a triage call, and a service call during activate can
  // close a cycle (`ccc guide api`, Cycles).
  const firstPoll = tooOld ? null : (io.setTimeout || setTimeout)(() => void pollNow('start'), io.firstPollMs === undefined ? 1500 : io.firstPollMs)

  // ---- triage ----

  /**
   * Classify the rows whose triage item changed since they were judged (or `force`d by a triage
   * `change` event). One at a time: an event during a classify waits for it.
   */
  function classifyChanged(force = new Set()) {
    S.classifying = S.classifying.then(async () => {
      if (!triageOn() || !signedIn()) {
        S.triageError = null
        return
      }
      const me = (S.cache && S.cache.account) || ''
      const rows = allRows(S.view)
      const jiraOf = await jiraHints(rows, me).catch((e) => {
        ctx.log.warn(`jira hints: ${e && e.message ? e.message : e}`)
        return new Map()
      })
      S.jiraKeys = new Map([...jiraOf].filter(([, v]) => v.key).map(([id, v]) => [id, v.key]))
      const items = rows.map((r) => triageItem(r, cfg().triageText, me, jiraOf.get(r.id) || null))
      const ids = new Set(items.map((i) => i.id))
      const todo = items.filter((it) => force.has(it.id) || S.sigs[it.id] !== hashOf(it))
      // Forget verdicts of rows no longer shown (bounded by what the lanes hold).
      for (const k of Object.keys(S.verdicts)) if (!ids.has(k)) delete S.verdicts[k]
      for (const k of Object.keys(S.sigs)) if (!ids.has(k)) delete S.sigs[k]
      if (!todo.length) return
      try {
        for (let i = 0; i < todo.length; i += TRIAGE_CHUNK) {
          const chunk = todo.slice(i, i + TRIAGE_CHUNK)
          const { results } = await triage.classify(SOURCE, chunk)
          for (const it of chunk) {
            const v = results && results[it.id]
            if (v && !v.error && v.priority) {
              S.verdicts[it.id] = { priority: v.priority, kind: v.kind || null, confidence: typeof v.confidence === 'number' ? v.confidence : 1, by: v.by || '' }
              S.sigs[it.id] = hashOf(it)
            } else if (v && v.error) {
              ctx.log.warn(`triage of ${it.id}: ${v.error}`)
            }
          }
        }
        S.triageError = null
      } catch (e) {
        // jev-triage's own message (jev missing, a cap reached): the person reads it as is.
        S.triageError = e && e.message ? e.message : String(e)
        ctx.log.warn('triage:', S.triageError)
      }
      await saveTriage()
      rebuild()
      postState()
      emitWithLabels()
    })
    return S.classifying
  }

  // After a rescore, a correction or a jev-triage settings change: judge those ids again.
  triage.on('change', (data) => {
    if (!data || data.source !== SOURCE) return
    const force = new Set()
    if (data.ids === null || data.ids === undefined) S.sigs = {}
    else for (const id of data.ids) force.add(String(id))
    void classifyChanged(force)
  })

  // ---- settings ----

  // The always-show senders' page (settings/index.html, app scope). Every message is checked: the
  // page is a web page. An older app has no ctx.settingsPage (the form alone works there).
  if (ctx.settingsPage && typeof ctx.settingsPage === 'object' && typeof ctx.settingsPage.onOpen === 'function') {
    ctx.settingsPage.onOpen((page) => {
      const send = (m) => {
        try {
          page.post(m)
        } catch {}
      }
      page.onMessage(async (m) => {
        if (!m || typeof m !== 'object') return
        try {
          if (m.type === 'ready') return send({ type: 'senders', list: await loadSenders() })
          if (m.type !== 'add' && m.type !== 'remove') return
          const address = typeof m.address === 'string' ? emailAddress(m.address) : null
          if (!address) return send({ type: 'refused', reason: 'Not an email address: type one like ann@example.com.' })
          send({ type: 'senders', list: await changeSenders(address, m.type === 'add'), added: m.type === 'add' })
        } catch (e) {
          send({ type: 'refused', reason: `Not saved: ${e.message}` })
        }
      })
    })
  }

  ctx.onSettingsChange(async () => {
    const groupsBefore = cfg().alertGroupsInInbox
    const shareBefore = cfg().shareFullItems
    const before = S.settings
    S.settings = readSettings(ctx.settings.project)
    S.app = readAppSettings(ctx.settings.app)
    // An app settings save (Remote images, the proxy) changes nothing a poll reads: no poll for it.
    if (JSON.stringify(before) === JSON.stringify(S.settings)) return postState()
    if (!auth) return postState()
    try {
      await ready
      // A different client id signs out (design): its refresh token is deleted in auth.js.
      if (await auth.settingsChanged(cfg())) resetAccount()
    } catch (e) {
      ctx.log.warn(`applying the settings failed: ${e.message}`)
    }
    reschedule()
    rebuild()
    // Grouping on or off changes every alert item's id (a group's `alert:<name>` against its thread
    // ids): a `sync`, so Inbox drops the old ids at once, rather than a diff of gone and new items.
    // The share setting changes features() (content), which a caller reads again on each sync (nothing else announces it).
    if ((cfg().alertGroupsInInbox !== groupsBefore || cfg().shareFullItems !== shareBefore) && told.started && !S.stopped) feedEmit('sync', feedSync())
    postState()
    if (signedIn()) void pollNow('settings', true)
  })

  // ---- sign-in ----

  /** The browser sign-in, started from the panel or `ccc gmail login`; it settles in the background. */
  function startSignIn(from) {
    if (!auth) return { error: tooOld }
    if (!auth.client()) return { error: 'No OAuth client yet: paste the client file in the Gmail panel, or ccc gmail client <file.json>.' }
    // Already open: start over (the panel's "Start over", a second `ccc gmail login`). The stuck
    // case is Google's error page ("Access blocked"), which never comes back to the app.
    const restarted = auth.status().signingIn
    void (async () => {
      try {
        const r = await auth.signIn()
        // A new sign-in may be another Google account: nothing of the last one carries over. The same
        // account (signing in again to allow marking mail read, after invalid_grant) keeps its lanes
        // and verdicts, so nothing is read or judged again for it.
        const before = S.cache && S.cache.account
        let same = false
        if (before) {
          try {
            same = (await gmail.profile(abort.signal)).emailAddress === before
          } catch (e) {
            ctx.log.warn(`reading the account after the sign-in failed: ${e.message}`)
          }
        }
        if (same) {
          S.error = null
          S.scopePromptHidden = false
          rebuild()
        } else resetAccount()
        emitWithLabels() // Inbox hears the sign-in at once (a sync), not with the first poll
        const again = same && !r.sessionOnly ? `Signed in again as ${before}${auth.status().needsWriteScope ? '.' : ': Mark read and Mark unread work now.'}` : null
        setNotice(r.sessionOnly ? `Signed in, but only until the app closes: ${r.sessionOnly}. Fix the keychain (ccc guide settings-secrets) and sign in again to stay signed in.` : again || 'Signed in with Google. Reading your mail…', r.sessionOnly ? 'error' : 'info')
        ctx.log.info(`signed in (${from})`)
        await pollNow('signin', true)
        // A poll of the old account was running (its result is thrown away): poll this one now.
        if (S.cache && !S.cache.lastPoll) await pollNow('signin', true)
        if (!same && S.cache && S.cache.account && !r.sessionOnly) setNotice(`Signed in as ${S.cache.account}.`)
      } catch (e) {
        // Replaced by a newer sign-in: that one reports, this one says nothing.
        if (e && e.kind === 'superseded') return
        setNotice(e && e.message ? e.message : String(e), 'error')
      }
    })()
    postState()
    return { message: `${restarted ? 'Started over: the open sign-in is cancelled. ' : ''}Your browser opens the Google sign-in: finish it there (it gives up after 5 minutes). ccc gmail status shows the result.` }
  }

  async function signOut() {
    if (!auth) return { message: tooOld }
    await ready
    await auth.signOut()
    resetAccount()
    postState()
    return { message: 'Signed out: the stored Google sign-in of this project is deleted.' }
  }

  async function pasteClient(text) {
    if (!auth) return { ok: false, error: tooOld }
    await ready
    const r = await auth.pasteClient(text)
    if (!r.ok) {
      S.clientError = r.error
      postState()
      return r
    }
    S.clientError = null
    if (r.changed) resetAccount()
    const saved = `Client saved (${shortClientId(r.clientId)})`
    if (!r.changed) {
      setNotice(`${saved}; it is the client already in use.`)
      return { ok: true, message: `${saved}; it is the client already in use.` }
    }
    setNotice(`${saved}. Next: Sign in with Google.`)
    return { ok: true, message: `${saved}. Next: ccc gmail login.` }
  }

  async function removeClient() {
    await ready
    const r = await auth.removeClient()
    if (!r.ok) return setNotice(r.error, 'error')
    if (r.changed) resetAccount()
    setNotice(auth.client() ? 'The pasted client is removed; the client from the settings is used.' : 'The pasted client is removed.')
  }

  // ---- threads for the actions ----

  /** The row of an id in the current view, or null. */
  function rowOf(id) {
    return allRows(S.view).find((x) => x.id === id) || null
  }

  /**
   * A thread (or an alert group's newest threads) read fresh in full, for the view, `show` and
   * Discuss: `{ title, sender, messages, url, note, key, bodies }`.
   */
  async function loadThread(id, signal, o = {}) {
    await ready
    if (!signedIn()) throw new Error(auth ? auth.status().signedOutReason || 'Not signed in to Google.' : tooOld)
    const which = rowId(id)
    if (!which) throw new Error('not a thread id')
    const account = (S.cache && S.cache.account) || ''
    let messages
    let title
    let url
    let note = ''
    let key
    let unreadThreads // the threads shown that have an unread message now (markReadOnOpen)
    const hasUnread = (msgs) => msgs.some((m) => Array.isArray(m.labelIds) && m.labelIds.includes('UNREAD'))
    if (which.thread) {
      const raw = await gmail.thread(which.thread, 'full', signal || abort.signal)
      messages = raw.messages.filter((m) => m && m.id != null)
      if (!messages.length) throw new Error('this thread has no messages')
      unreadThreads = hasUnread(messages) ? [which.thread] : []
      const facts = messages.map(compactMessage).sort((a, b) => a.at - b.at)
      title = (facts.find((m) => m.subject) || {}).subject || '(no subject)'
      url = gmailUrl(account, which.thread)
      key = `gmail:${which.thread}`
    } else {
      const row = rowOf(id)
      if (!row || row.kind !== 'alert') throw new Error('that alert is no longer in the Alerts lane (refresh?)')
      const ids = row.group.threadIds.slice(0, ALERT_THREADS_SHOWN)
      const got = await mapLimit(ids, 4, (tid) => gmail.thread(tid, 'full', signal || abort.signal))
      messages = got.filter((r) => r.ok).flatMap((r) => r.value.messages.filter((m) => m && m.id != null))
      unreadThreads = ids.filter((tid, i) => got[i].ok && hasUnread(got[i].value.messages || []))
      const bad = got.filter((r) => !r.ok)
      if (!messages.length) throw bad.length ? bad[0].error : new Error('nothing to show: no thread of this alert')
      title = groupTitle(row.group)
      url = alertUrl(account, cfg().alertSenders, row.group.name)
      note = `${row.group.threadIds.length} thread${row.group.threadIds.length === 1 ? '' : 's'} of this alert${row.group.threadIds.length > ids.length ? `, the newest ${ids.length} shown` : ''}${bad.length ? `; ${bad.length} could not be read` : ''}`
      key = `gmail:alert:${sha(row.group.name, 16)}`
    }
    messages.sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0))
    const lead = [...messages].reverse().map(compactMessage).find((m) => m.address !== account) || compactMessage(messages[messages.length - 1])
    // content(id) reads the long bodies itself, of the messages it sends only.
    const bodies = o.bodies === false ? new Map() : await bigBodies(messages, signal)
    return { title, sender: lead.from || lead.address, messages, url, note, key, bodies, alert: Boolean(which.alert), unreadThreads }
  }

  /**
   * Text bodies Gmail did not send inline (very long mails): fetched as attachments, capped. `o.content`
   * (content(id)): a 429 ends the reads and rejects (the text would be incomplete), and a failure logs its
   * category only (Gmail's text stays out of the log).
   */
  async function bigBodies(messages, signal, o = {}) {
    const out = new Map()
    for (const m of messages) {
      const w = walkMessage(m)
      const part = w.html === null ? w.htmlPart : null
      const plainPart = w.plain === null ? w.plainPart : null
      const entry = {}
      for (const [k, p] of [['html', part], ['plain', plainPart]]) {
        if (!p || (p.size && p.size > BODY_PART_MAX)) continue
        try {
          const buf = await gmail.attachment(m.id, p.attachmentId, { maxBytes: BODY_PART_MAX, signal: signal || abort.signal })
          entry[k] = decodeText(buf.toString('base64url'), p.charset)
        } catch (e) {
          if (o.content && e && e.kind === 'rate') throw e
          if (o.content) ctx.log.warn(`content: a long body: ${failure(e)}`)
          else ctx.log.warn(`reading a long body of message ${m.id} failed: ${e.message}`)
        }
      }
      if (entry.html || entry.plain) out.set(String(m.id), entry)
    }
    return out
  }

  /** The user labels' names, read once a run (system labels need none). */
  async function labelNames(messages) {
    const ids = new Set(messages.flatMap((m) => (Array.isArray(m.labelIds) ? m.labelIds : [])))
    if (S.labels || ![...ids].some((x) => x.startsWith('Label_'))) return S.labels || {}
    try {
      S.labels = await gmail.labels(abort.signal)
    } catch (e) {
      // Not stored: a failure is retried on the next call (a poll or a thread view) instead of
      // leaving user label names out until restart.
      ctx.log.warn(`reading the label names failed: ${e.message}`)
      return {}
    }
    return S.labels
  }

  /**
   * The thread as the window's document: the mail layout (document.js `mail`) with each message's original
   * beside its Reader rendering (the Original | Reader switch), the details column for the Details tab, and the
   * pictures: the mail's own parts (images.selectImages, from the cache or downloaded, waited for at most
   * WAIT_MS) and the remote ones showRemote allows now (Always, a listed sender, Show images pressed on this
   * mail this run), loaded side by side. The images bar in the html is text only: the page draws Show images
   * and Always show by what its copy may do (projectFor). `remote` in the answer is what is left for a Show
   * images press: `{ rest, room, address }`.
   */
  const MAX_HIDDEN_IDS = 300

  /**
   * What the mail window shows of a read thread: the thread itself, or for an alert group its newest thread only (the
   * window shows one mail; Discuss and Ask still get every thread read, through `win.t`). The title is the newest
   * message's own subject ("Re: …" kept, an alert's "[FIRING:2] …"), with no note above the mail.
   */
  function windowThread(t) {
    const last = t.messages[t.messages.length - 1]
    const messages = t.alert && last && last.threadId ? t.messages.filter((m) => m.threadId === last.threadId) : t.messages
    const facts = messages.map(compactMessage)
    const newest = [...facts].reverse().find((m) => m.subject)
    return { ...t, messages, title: newest ? newest.subject : t.title, note: '' }
  }

  async function threadView(t) {
    const pics = t.messages.flatMap((m) => walkMessage(m).images.map((i) => ({ ...i, messageId: String(m.id), at: Number(m.internalDate) || 0 })))
    const { wanted } = selectImages(pics, {})
    // Remote pictures get what the mail's own pictures (as budgeted, before they are downloaded) leave of
    // MAX_ASSETS and MAX_TOTAL_CHARS, so both can be fetched at once and none has to be dropped once in.
    const room = {
      count: Math.max(0, MAX_ASSETS - wanted.length),
      chars: Math.max(0, MAX_TOTAL_CHARS - wanted.reduce((n, i) => n + dataUrlLength(i.size === null || i.size === undefined ? MAX_IMAGE_BYTES : i.size, i.mime), 0)),
    }
    const remoteLoad = startRemote(t, true, room, true)
    let assets = []
    let byKey = new Map()
    if (wanted.length) {
      const r = await gatherImages({
        wanted,
        download: (img, signal) => gmail.attachment(img.messageId, img.attachmentId, { maxBytes: MAX_IMAGE_BYTES, signal: signal || abort.signal, timeoutMs: IMAGE_TIMEOUT_MS }),
        cache: imgCache(),
        waitMs: io.imageWaitMs === undefined ? WAIT_MS : io.imageWaitMs,
        signal: abort.signal,
      })
      assets = r.assets
      byKey = r.byKey
      for (const f of r.failed) ctx.log.warn(`image ${f.name}: ${f.message}`)
      if (r.late) ctx.log.info(`${r.late} image(s) not downloaded in time, listed by name (cached for the next open)`)
    }
    const remoteAssets = remoteLoad ? (await remoteLoad).assets : []
    const loadedIds = new Set(remoteAssets.map((a) => a.id))
    assets = [...assets, ...remoteAssets]
    const me = String((S.cache && S.cache.account) || '').toLowerCase()
    const opts = { title: t.title, messages: t.messages, assets: byKey, bodies: t.bodies, url: t.url, labels: await labelNames(t.messages), note: t.note, mail: true, fold: true, original: true, now: now(), me, remote: { loaded: (id) => loadedIds.has(id) } }
    const built = buildCards(opts)
    const rest = byWeight(built.remote.filter((r) => !loadedIds.has(r.id)))
    // The bar's Always show names the newest sender whose pictures wait (buildCards lists oldest first).
    const waiting = rest.filter((r) => !r.minor)
    const address = waiting.length ? emailAddress(waiting[waiting.length - 1].address) || '' : ''
    const doc = threadDocument({ ...opts, built, aside: true, images: { actions: false, address } })
    const left = { count: Math.max(0, MAX_ASSETS - assets.length), chars: Math.max(0, MAX_TOTAL_CHARS - assets.reduce((n, a) => n + a.dataUrl.length, 0)) }
    // Whether the newest message is a designed mail (its Original's markup): the window's default view goes by it.
    const newest = (doc.originals || []).find((o) => o.id === `m${t.messages.length}`)
    // The ids of the pictures that wait, for the page's "picture hidden" blocks in the sender's design (minor ones,
    // a logo or a spacer, stay invisible as before).
    const hidden = waiting.map((r) => r.id).slice(0, MAX_HIDDEN_IDS)
    return { html: doc.html, aside: doc.aside || '', assets, remote: { rest, room: left, address }, originals: doc.originals || [], designed: Boolean(newest && V.designedMail(newest.html)), hidden }
  }

  // ---- remote pictures (0.6.0; lib/remote.js has the fetch and its address rules) ----

  /** The non-minor pictures first: with a tight budget the content goes before logos and avatars. */
  function byWeight(refs) {
    return [...refs.filter((r) => !r.minor), ...refs.filter((r) => r.minor)]
  }

  /**
   * The remote pictures of `t` that may load as it opens, loading within `room`; null when none may
   * (the usual case under Ask: then the thread is not read an extra time for their addresses).
   */
  function startRemote(t, mail, room, original = false) {
    if (S.app.proxyBroken || room.count < 1 || room.chars < 1024) return null
    const shown = S.shownKeys.has(t.key)
    const allow = (address) => R.showRemote({ mode: S.app.remoteImages, senders: S.senders, address, shown })
    if (!t.messages.some((m) => allow(compactMessage(m).address))) return null
    // Their addresses: the thread built once without its own pictures (those do not change which remote
    // ones there are); threadView builds it again with everything once they are in.
    const refs = buildCards({ messages: t.messages, bodies: t.bodies, mail, original }).remote.filter((r) => allow(r.address))
    return refs.length ? loadPictures(byWeight(refs), room) : null
  }

  /** loadRemote with the app settings; failures logged by host only (a picture URL can carry a tracking token). */
  async function loadPictures(refs, room) {
    const r = await R.loadRemote(refs, { maxCount: room.count, budgetChars: room.chars, proxy: S.app.proxy, resolve: io.resolve, send: io.send, waitMs: io.remoteWaitMs, signal: abort.signal })
    for (const f of r.failed) ctx.log.warn(`remote image from ${hostOf(f.url)}: ${f.message}`)
    return r
  }

  function hostOf(url) {
    try {
      return new URL(url).host
    } catch {
      return '?'
    }
  }

  /** Whether ctx.appStorage is there (cc-cockpit 0.3.0 on; the plugin needs 0.9.1, so only a fake lacks it). */
  function appStore() {
    return ctx.appStorage && typeof ctx.appStorage.get === 'function' ? ctx.appStorage : null
  }

  /** The always-show senders from ctx.appStorage (S.senders kept on a failed read). */
  async function loadSenders() {
    const store = appStore()
    if (!store) return S.senders
    try {
      S.senders = R.cleanSenders(await store.get(SENDERS_KEY))
    } catch (e) {
      ctx.log.warn(`reading the always-show senders failed: ${e.message}`)
    }
    return S.senders
  }

  /**
   * Adds or removes one sender: read, changed, written (another window can write between the two; the
   * list is a person's clicks, so a lost one is unlikely and harmless). Resolves the new list.
   */
  async function changeSenders(address, add) {
    const store = appStore()
    if (!store) throw new Error('this cc-cockpit has no app-wide storage')
    const list = R.cleanSenders(await store.get(SENDERS_KEY))
    const next = add ? (list.includes(address) ? list : [...list, address]) : list.filter((a) => a !== address)
    if (add && next.length > R.MAX_SENDERS) throw new Error(`the list holds at most ${R.MAX_SENDERS} senders`)
    if (next !== list) await store.set(SENDERS_KEY, next)
    S.senders = next
    return next
  }

  // ---- the Original | Reader view (0.6.0; lib/views.js) ----

  /** The address of the thread's newest message's sender (lower case), or ''. */
  function threadSender(t) {
    const msgs = Array.isArray(t.messages) ? [...t.messages].sort((a, b) => Number(a.internalDate || 0) - Number(b.internalDate || 0)) : []
    const last = msgs[msgs.length - 1]
    return last ? emailAddress(compactMessage(last).address || '') || '' : ''
  }

  /** The per-sender choices from ctx.appStorage ([] when unreadable: the setting decides then). */
  async function loadViews() {
    const store = appStore()
    if (!store) return []
    try {
      return V.cleanViews(await store.get(V.VIEWS_KEY))
    } catch (e) {
      ctx.log.warn(`reading the view choices failed: ${e.message}`)
      return []
    }
  }

  function setNotice(text, kind = 'info') {
    S.notice = { text: cut(oneLine(text), 600), kind }
    postState()
  }
  // ---- the mail window (0.10.0: one column, mail first) ----
  //
  // One perView overlay per thread (`windows`, by its key: `gmail:<thread>`, `gmail:alert:<hash>`), opened before
  // the thread is read so something is on screen at once. The kit's makePage (vendor/cc-kit/host/shared-page.js)
  // greets each copy with the access the app gave it (owner, a write guest, a read guest; never the page's word),
  // replays the mail to every copy, keeps the owner's last drawer tab, and opens only links that are in the mail.
  // The page (panels/thread.js) draws the mail in one column with the kit's renderer (Simple text) or as its
  // sender made it in the kit's sandboxed frame (As the sender designed it), and the kit's drawer (Ask, Notes:
  // core keeps the notes, in every view, over Esc). Core draws the header: Discuss with Claude (onDiscuss), our
  // buttons (Ask with the note count, which opens the drawer; ↗ Open in Gmail; ⋯, which opens the page's menu;
  // "Issue KEY" on a Jira mail) and the item buttons (✓ Mark read, ◉ Mark unread: overlayButtons).
  //
  // What a click may do is decided here by the copy's `from.access` (the app's word), never by what the page drew:
  // Show images (this mail) for the owner and write guests; Always show from the sender and the remembered view
  // for the owner only. A missing or malformed `from` refuses (makePage drops a message without one before it
  // reaches onWindowMessage; the checks below refuse it again).
  //
  // Jira mail: opened from a row, a mail from Jira (decided from the row alone: J.mailIssue) opens as the Jira
  // plugin's issue window instead of this one, through `jira.openIssue(key, { from })` with one line on what the
  // mail was about, when that Jira takes `from` (its `site()` says `openFrom`). An older Jira, a refusal or no
  // answer in time opens this window instead. The ids handed to Jira this run (`handed`) are the only Jira windows
  // that get our item buttons, "The mail" among them (it swaps back to this window); this window of a Jira mail has
  // "Issue KEY" (it swaps to the issue). Gmail never draws the issue and never widens a window's sources.

  const windows = new Map() // window key -> the open window (win)
  // Thread id -> { keep, key, why, at } of each mail handed to the Jira plugin's openIssue this run, newest last:
  // `keep` is Inbox's "Close the item after Mark read or Done" off, which Jira's window type does not carry.
  const handed = new Map()
  const HANDED_MAX = 500

  /** Owner or write guest, from the app's `from` only. A missing or malformed `from` refuses: no owner default. */
  const writer = (from) => Boolean(from) && typeof from === 'object' && (from.access === 'owner' || from.access === 'write')
  const isOwner = (from) => Boolean(from) && typeof from === 'object' && from.access === 'owner'
  // The swaps between a Jira mail's window and its issue's are the owner's (swapToIssue).
  const OWNER_ONLY = "Only the owner can switch between the issue and the mail."

  const openIssueWait = () => (io.openIssueWaitMs === undefined ? OPEN_ISSUE_WAIT_MS : io.openIssueWaitMs)

  /**
   * Remember a mail handed to openIssue (the newest last; the oldest forgotten past HANDED_MAX). Each open hands its
   * own `keep` (handPending, handTaken and handUndone decide which, by Jira's answer).
   */
  function hand(tid, entry) {
    handed.delete(tid)
    handed.set(tid, entry)
    while (handed.size > HANDED_MAX) handed.delete(handed.keys().next().value)
  }

  /*
   * One open's hand-over, in three steps, so a Jira window already open for the mail keeps behaving as the open that
   * made it asked (Inbox's keep-open must not turn into "close after ✓" from the panel, nor the reverse) until Jira
   * says what this open did. Gmail cannot see Jira's window close, so only Jira's answer tells a focus from a new window.
   * - handPending: the entry for the wait, with the earlier entry's `keep` while there is one (a ✓ pressed on that
   *   window meanwhile does what it did); returns the earlier entry.
   * - handTaken: Jira kept the `from`. `focused: true` (it only brought its open window of the mail to the front)
   *   keeps the earlier `keep`; a new window takes this open's.
   * - handUndone: refused, or no hand-over: the earlier entry as it was, else none. A timeout leaves the pending
   *   entry (a late window is accepted).
   */
  function handPending(tid, entry) {
    const had = handed.get(tid) || null
    hand(tid, had && had.key === entry.key ? { ...entry, keep: had.keep } : entry)
    return had
  }
  function handTaken(tid, had, entry, answer) {
    hand(tid, { ...entry, keep: answer.focused === true && had && had.key === entry.key ? had.keep : entry.keep })
  }
  function handUndone(tid, had) {
    if (had) hand(tid, had)
    else handed.delete(tid)
  }

  /**
   * Open a row: a Jira mail as its issue (openAsIssue), else (or `o.forceMail`, "The mail") its window, up at once and
   * filled once the thread is read. `onStarted` (feed act) runs once something is on screen. Resolves after the read
   * (a failed read is the window's error page with Try again, and the panel's notice); throws when the app refused
   * the window or the mail cannot be opened at all. With markReadOnOpen on (off by default) the thread (an alert
   * row: the threads it shows) is marked read once an owner's copy has the mail (seenOnOpen), or once the Jira
   * window of a Jira mail is up, as Gmail does; never for a mail nobody saw.
   */
  // `keep` (Inbox's "Close the item after Mark read or Done" off, feedAct) goes into the window's type data, where the
  // toolbar's Mark read reads it (overlayButtons); for a Jira window, into `handed`. A window open already keeps the
  // type it started with.
  async function openThread(id, onStarted, keep = false, o = {}) {
    let issueKey = typeof o.issueKey === 'string' ? o.issueKey : null
    if (!o.forceMail) {
      const asIssue = await openAsIssue(id, keep)
      if (asIssue && asIssue.opened) {
        if (onStarted) onStarted()
        return
      }
      if (asIssue) issueKey = asIssue.key
    }
    const win = await showWindow(id, keep, { issueKey })
    if (onStarted) onStarted()
    if (win.loaded) return win.loaded
  }

  /**
   * A Jira mail's row opened as the issue (see above): `{ opened: true }` once the Jira plugin's window is up,
   * `{ opened: false, key }` when Jira did not take it (the mail window opens, with "Issue KEY"), null when the row
   * is no Jira mail or this Jira cannot open one with `from`. Never throws.
   */
  async function openAsIssue(id, keep) {
    const which = rowId(id)
    if (!which || !which.thread || !jiraOn()) return null
    await ready
    const row = signedIn() ? rowOf(id) : null
    const j = row ? await jiraSite.get(JIRA_SITE_WAIT_MS) : null
    if (!j || j.openFrom !== true) return null
    const m = J.mailIssue(row, j)
    if (!m) return null
    // No time Jira takes (it refuses 0 or less, and with it the whole `from`): the mail window, with "Issue KEY".
    if (!m.at) return { opened: false, key: m.key }
    const tid = which.thread
    const entry = { keep: keep === true, key: m.key, why: m.why, at: m.at }
    const had = handPending(tid, entry)
    let answer
    try {
      answer = await within(jira.openIssue(m.key, { from: { source: ctx.pluginId, id: tid, why: m.why, at: m.at } }), openIssueWait(), 'the Jira plugin')
    } catch (e) {
      ctx.log.info(`jira: openIssue ${m.key} for ${tid}: ${e && e.message ? e.message : e}; the mail window instead`)
      // A refusal opened nothing: the entry is as before this open (none: the id is forgotten). Past the wait the
      // issue's window may still come (accepted), so its buttons keep working.
      if (!(e && e.timeout)) handUndone(tid, had)
      return { opened: false, key: m.key }
    }
    // Jira says `from: true` when it kept what the mail was about. Without it (it dropped the `from`) its window is a
    // plain issue: no banner, no ✓ and no way back to the mail, so this is no hand-over: the id is forgotten and the
    // mail window opens as well (the mail is never marked read on a window that does not show it).
    if (!answer || answer.from !== true) {
      ctx.log.info(`jira: openIssue ${m.key} for ${tid} kept no from; the mail window as well`)
      handUndone(tid, had)
      return { opened: false, key: m.key }
    }
    handTaken(tid, had, entry, answer)
    issueOpened(tid, row)
    return { opened: true }
  }

  /** markReadOnOpen (off by default) for a Jira mail opened as its issue: marked read once Jira's window is up. */
  function issueOpened(tid, row) {
    if (!cfg().markReadOnOpen || !canWrite() || !row.unread) return
    void writeReadState([tid], false).then((r) => {
      if (r.failed && r.failed.length && !r.scope && !S.stopped) setNotice(`Opened, but it could not be marked read in Gmail: ${r.failed[0].message}`, 'error')
      else if (!r.error && !r.scope && !(r.failed && r.failed.length)) readChanged([tid], false)
    })
  }

  /** The window of a row on screen (focused when it was open already), its read started; throws on a refusal. */
  async function showWindow(id, keep = false, o = {}) {
    await ready
    if (!signedIn()) throw new Error(auth ? auth.status().signedOutReason || 'Not signed in to Google.' : tooOld)
    const v = viewKeyOf(id)
    if (!v) throw new Error('that alert is no longer in the Alerts lane (refresh?)')
    const open = windows.get(v.key)
    if (open && !open.ended) {
      try {
        open.handle.focus()
      } catch {}
      return open
    }
    const win = startWindow(id, v, keep, o)
    // The read starts now, beside the wait for main's refusal (reading a thread with its pictures takes seconds).
    // Its failure is handled at once (the window shows it; a rejection left for later is an unhandled one).
    const loaded = loadWindow(win).catch((e) => {
      if (win.ended) return
      const msg = e && e.message ? e.message : String(e)
      ctx.log.warn(`open ${id}: ${msg}`)
      setNotice(`Could not open the mail: ${msg}`, 'error')
    })
    const refused = await overlayRefusal(win.handle)
    if (refused) {
      endWindow(win)
      throw new Error(`Cannot open the mail: ${refused.message || refused}`)
    }
    win.loaded = loaded
    return win
  }

  /**
   * The mail window's own header buttons: "Issue KEY" after the title (a Jira mail), Ask (its label counts the
   * notes), then ↗ and ⋯ as icons at the right (core places the item buttons ✓ / ◉ before them). An older app
   * ignores `slot` and shows the labels in its own order.
   */
  const MAIL_LABEL = '✉ The mail'

  function windowButtons(w) {
    const n = w.noteCount || 0
    return [
      // A Jira mail's switch: two adjoining start buttons, both with a boolean `pressed` (an app draws such a pair as
      // one control, this side, "The mail", pressed). Jira's window draws the same pair with its side pressed.
      ...(w.issueKey ? [{ id: 'issue', label: cut(`◆ Issue ${w.issueKey}`, 40), slot: 'start', pressed: false }, { id: 'mail', label: MAIL_LABEL, slot: 'start', pressed: true }] : []),
      { id: 'ask', label: n > 0 ? `✦ Ask · ${n} note${n === 1 ? '' : 's'}` : '✦ Ask', ...(w.askOpen ? { pressed: true } : {}) },
      // The app takes at most 4 opener buttons (an older one refuses the whole list past it), so with the switch ↗
      // goes: ⋯ has Open in Gmail too.
      ...(w.issueKey ? [] : [{ id: 'open-gmail', label: 'Open in Gmail', icon: 'open-external', slot: 'icon' }]),
      { id: 'more', label: 'More: view and pictures', icon: 'icons/more.svg', slot: 'icon' },
    ]
  }

  function setWindowButtons(win) {
    if (win.ended || typeof win.handle.setButtons !== 'function') return
    try {
      win.handle.setButtons(windowButtons(win))
    } catch (e) {
      ctx.log.info(`buttons ${win.key}: ${e && e.message ? e.message : e}`)
    }
  }

  /**
   * An overlay's `about`: one line of the subject, at most 200 characters, or null for none. Control characters go
   * first (a subject can carry them, RFC 2047): the app drops them and refuses an `about` left empty, which would
   * refuse the whole window.
   */
  function aboutOf(subject) {
    const line = typeof subject === 'string' ? subject.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim() : ''
    return line ? cut(line, 200) : null
  }

  /** The overlay and its page helper; throws when the app refused `start` itself or is too old for copies. */
  function startWindow(id, v, keep = false, o = {}) {
    const type = overlayType(id, keep)
    const issueKey = typeof o.issueKey === 'string' && o.issueKey ? o.issueKey : null
    let handle
    try {
      handle = ctx.overlay.start({
        kind: 'html',
        file: 'panels/thread.html',
        // The header names the source (the mail's subject is the page's heading, so it is not shown twice).
        title: rowId(id) && rowId(id).alert ? '▲ Gmail · alert group' : '✉ Gmail',
        // Drawn as a source label, not a document title (an app before it drops the field).
        titleStyle: 'source',
        // What Discuss's About line names (the title is the source): the row's subject, the mail's own before it is
        // read; plain text, 1-200 characters (an app before it drops the field).
        ...(aboutOf(v.title) ? { about: aboutOf(v.title) } : {}),
        size: 'large',
        ...(type ? { type } : {}),
        // Core's notes and Ask (app 0.28.0); an older app ignores the key and the page goes without them.
        notes: { key: v.key },
        buttons: windowButtons({ issueKey, noteCount: 0 }),
      })
    } catch (e) {
      throw new Error(`Cannot open the mail: ${e && e.message ? e.message : e}`)
    }
    // An app before overlays in every view (no onConnect) names no copy and no access: the kit's holder mode (kit
    // 0.1.1), one page with read access (fail closed: no Show images, no Try again, never marked read on open),
    // while the mail, its links and Discuss with Claude still work.
    const page = makePage(handle, {
      ctx,
      project: (state, from) => projectFor(state, from),
      // The drawer's tabs: Ask first, then the owner's last used; a read guest has Notes only.
      tabs: { ids: ['ask', 'notes'], first: 'ask' },
      guestError: 'This mail could not be loaded.',
    })
    const win = { id, key: v.key, keep, handle, page, ended: false, t: null, text: '', sender: '', loadSeq: 0, seen: false, loaded: null, state: null, remote: null, issue: null, issueKey, noteCount: 0, noteSeq: 0, notesOff: null }
    windows.set(v.key, win)
    const end = () => endWindow(win)
    handle.result.then(end, end)
    page.onMessage((m, from) => onWindowMessage(win, m, from))
    if (typeof handle.onConnect === 'function') handle.onConnect((from) => onCopy(win, from))
    if (typeof handle.onButton === 'function') {
      handle.onButton('open-gmail', (from) => {
        const url = threadLink(id)
        if (url) void openFor(url, from)
      })
      handle.onButton('ask', (from) => openDrawer(win, from))
      handle.onButton('more', (from) => openMenu(win, from))
      // The switch's pressed half: this window is the mail already.
      handle.onButton('mail', () => {})
      // Returned, not dropped: the app keeps the clicking view on the work while the handler's promise is pending.
      handle.onButton('issue', (from) => swapToIssue(win, from).catch((e) => ctx.log.warn(`issue ${win.key}: ${e && e.message ? e.message : e}`)))
    }
    // Discuss with Claude (core's header): the mail as text once it is read, else what the feed knows of it.
    if (typeof handle.onDiscuss === 'function') {
      handle.onDiscuss(() => (win.t ? { text: discussPrompt(win.t.title, win.t.sender, win.text) } : type ? overlayDiscuss(type.data.id) : null))
    }
    // Core's Ask (app 0.28.0): the mail as text for the chat; core already refuses a read guest, and so do we.
    if (typeof handle.onAsk === 'function') handle.onAsk((from) => (writer(from) && win.t ? { text: win.text } : null))
    watchNotes(win)
    return win
  }

  /**
   * The Ask button: the drawer of the clicking view, toggled, on its last tab (the kit's `page.drawer`). Read guests
   * get no header buttons (core strips them for a read view): their page draws its own Notes toggle.
   */
  function openDrawer(win, from) {
    if (win.ended || !writer(from) || typeof win.page.drawer !== 'function') return
    win.page.drawer(from, { toggle: true })
  }

  /** ⋯: the menu of the clicking view's copies only, never another screen's (the kit's `page.toView`). */
  function openMenu(win, from) {
    if (win.ended || !writer(from) || typeof win.page.toView !== 'function') return
    win.page.toView(from, { type: 'menu' })
  }

  /** The Ask button's count ("Ask · 2 notes"): the window's notes, listed again after every change. */
  function watchNotes(win) {
    if (typeof ctx.notes !== 'function') return
    let notes
    try {
      notes = ctx.notes(win.key)
    } catch (e) {
      return void ctx.log.info(`notes ${win.key}: ${e && e.message ? e.message : e}`)
    }
    if (!notes || typeof notes.list !== 'function') return
    const count = async () => {
      const seq = ++win.noteSeq
      let n
      try {
        const s = await notes.list()
        n = s && Array.isArray(s.notes) ? s.notes.length : 0
      } catch {
        return
      }
      // Two changes close together: only the newest listing counts.
      if (win.ended || seq !== win.noteSeq || n === win.noteCount) return
      win.noteCount = n
      setWindowButtons(win)
    }
    if (typeof notes.onChange === 'function') win.notesOff = notes.onChange(() => void count())
    void count()
  }

  function endWindow(win) {
    if (win.ended) return
    win.ended = true
    if (windows.get(win.key) === win) windows.delete(win.key)
    if (win.notesOff) {
      try {
        win.notesOff()
      } catch {}
    }
    win.page.dispose()
  }

  /** Read the thread into the window: loading, then the mail, or the error page with Try again (the owner's). */
  async function loadWindow(win) {
    const n = ++win.loadSeq
    const current = () => !win.ended && n === win.loadSeq
    win.page.loading()
    let t
    let v
    let shown
    try {
      t = await loadThread(win.id)
      if (!current()) return
      await loadSenders()
      shown = windowThread(t)
      v = await threadView(shown)
    } catch (e) {
      if (current()) {
        const msg = oneLine(e && e.message ? e.message : String(e))
        const head = (e && (e.kind === 'network' || e.kind === 'timeout')) || /^cannot reach /i.test(msg) ? "Can't reach Gmail" : 'Could not load this mail'
        win.page.fail(cut(`${head}: ${msg}`, 300), { retry: () => void loadWindow(win).catch((err) => ctx.log.warn(`retry ${win.key}: ${err && err.message ? err.message : err}`)) })
      }
      throw e
    }
    if (!current()) return
    // A Jira mail whose key the row named has "Issue KEY" from the start; one named only in a body gets it now.
    const issue = win.issueKey ? null : await jiraIssueOf(t).catch((e) => {
      ctx.log.warn(`jira: ${e && e.message ? e.message : e}`)
      return null
    })
    // The view a mail with an original opens in: the person's last choice for the sender, else the setting.
    const sender = threadSender(t)
    const stored = await loadViews()
    const view = v.originals.length ? V.viewFor(stored, sender, S.app.defaultView, v.designed) : 'reader'
    // The ⋯ menu says whether the owner's pick for this sender is kept already ("Remembered for this sender").
    const remembered = Boolean(sender && stored.some(([a]) => a === sender.toLowerCase()))
    if (!current()) return
    win.t = t
    win.text = cut(readableText({ subject: t.title, messages: t.messages, url: t.url, note: t.note, bodies: t.bodies }), 400000)
    win.sender = sender
    win.remote = v.remote.rest.length ? { ...v.remote, loading: null } : null
    win.issue = issue
    if (issue && !win.issueKey) {
      win.issueKey = issue.key
      setWindowButtons(win)
    }
    win.state = {
      key: win.key,
      title: shown.title,
      html: v.html,
      aside: v.aside,
      assets: v.assets,
      originals: v.originals,
      view,
      // A thread of several mails opens at its newest (last) one; a single mail at its top.
      start: t.messages.length > 1 ? 'end' : 'top',
      images: win.remote ? { address: v.remote.address } : null,
      imagesStatus: '',
      barHidden: false,
      // The sender line's Unread chip; ✓ / ◉ on an open window change it (readChanged).
      unread: t.unreadThreads.length > 0,
      // The address the remembered view is kept for (the ⋯ menu names it).
      sender,
      remembered,
      // The pictures that wait, by id: the sender's design shows each as a "picture hidden" block until it loads.
      hidden: v.hidden,
    }
    // The links a click may open are the mail's and the details column's (makePage checks every click against this).
    win.page.set(win.state, { document: `${v.html}\n${v.aside}` })
    if (win.page.copies().some((c) => isOwner(c.from))) seenOnOpen(win)
  }

  /**
   * What one copy gets: the mail, with the image buttons and the remembered view only where its access allows them.
   * The host checks each click again by the same `from`; this only keeps a guest's page from drawing them.
   */
  function projectFor(state, from) {
    if (!state || typeof state !== 'object') return state
    const images = state.images ? { show: writer(from), always: isOwner(from) && state.images.address ? state.images.address : '' } : null
    return { ...state, images, keepView: isOwner(from), remembered: isOwner(from) && state.remembered === true }
  }

  /**
   * The read state of threads changed (✓ / ◉, the panel, `ccc gmail`): an open window of one of them redraws its
   * Unread chip in every copy (and a copy connecting later gets it with the state).
   */
  function readChanged(threadIds, unread) {
    const ids = new Set(threadIds)
    for (const win of windows.values()) {
      const which = rowId(win.id)
      if (win.ended || !which || !which.thread || !ids.has(which.thread)) continue
      if (win.state) win.state.unread = unread
      win.page.each({ type: 'read', unread })
    }
  }

  /** Marked read on open (markReadOnOpen), once per window, when the mail reached an owner's copy. Never throws. */
  function seenOnOpen(win) {
    if (win.seen || !win.t) return
    win.seen = true
    const t = win.t
    if (!cfg().markReadOnOpen || !canWrite() || !t.unreadThreads.length) return
    void writeReadState(t.unreadThreads, false).then((r) => {
      if (r.failed && r.failed.length && !r.scope && !S.stopped) setNotice(`Opened, but it could not be marked read in Gmail: ${r.failed[0].message}`, 'error')
    })
  }

  /** A copy connected: an owner's marks the mail seen (a guest looking is not the person reading). */
  function onCopy(win, from) {
    if (!from || typeof from.copy !== 'string') return
    if (isOwner(from) && win.t) seenOnOpen(win)
  }

  /** What a window's page says (the kit's own messages are handled by makePage). `from` is the app's. */
  function onWindowMessage(win, m, from) {
    if (!m || typeof m !== 'object' || win.ended) return
    const log = (what) => (e) => ctx.log.warn(`${what} ${win.key}: ${e && e.message ? e.message : e}`)
    switch (m.type) {
      case 'showImages':
        return void showImages(win, from, false).catch(log('show images'))
      case 'alwaysShow':
        return void showImages(win, from, true).catch(log('always show'))
      case 'view':
        return void keepView(win, m.view, from).catch(log('view'))
      case 'openGmail': {
        // The ⋯ menu's Open in Gmail: as the header's ↗, for the copies that have one (owner and write).
        if (!writer(from)) return
        const url = threadLink(win.id)
        if (url) void openFor(url, from)
        return
      }
      case 'drawer':
        // The page's drawer opened or closed: Ask is drawn pressed while it is open. The header is one for every
        // view, so it follows the view that changed its drawer last (read copies have no Ask).
        if (!writer(from) || typeof m.open !== 'boolean' || win.askOpen === m.open) return
        win.askOpen = m.open
        return void setWindowButtons(win)
    }
  }

  /**
   * Show images (this mail): the owner's and a write guest's. Always show from <sender>: the owner's only (it
   * changes the app-wide list), and it puts the sender on the list first. The pictures go to every copy of the
   * window; the owner's press also holds for this run (the next open of the mail loads them at once).
   */
  async function showImages(win, from, always) {
    if (always ? !isOwner(from) : !writer(from)) {
      ctx.log.info(`${always ? 'Always show' : 'Show images'} on ${win.key} refused for ${from && typeof from.access === 'string' ? `a ${from.access} copy` : 'a copy the app named no access for'}`)
      return
    }
    const v = win.remote
    if (!v) return
    if (always && v.address) {
      try {
        await changeSenders(v.address, true)
      } catch (e) {
        ctx.log.warn(`adding ${v.address} to the always-show senders failed: ${e.message}`)
      }
    }
    if (isOwner(from)) S.shownKeys.add(win.key)
    // A second press while the first loads (another copy's button) joins it rather than fetching twice.
    if (!v.loading) v.loading = showPictures(win, v).finally(() => (v.loading = null))
    return v.loading
  }

  /**
   * Load the pictures a Show images press asked for and hand them to every copy (one message a picture: each stays
   * under the page message cap). The bar goes once one is in; it stays, with the reason as its status line, when
   * none could be loaded. The window's state keeps them too, so a copy that connects later has them.
   */
  async function showPictures(win, v) {
    const done = (status, keepBar, assets = []) => {
      if (win.ended || !win.state) return
      if (assets.length) win.state.assets = [...win.state.assets, ...assets]
      win.state.imagesStatus = status
      if (!keepBar) {
        win.state.barHidden = true
        win.state.images = null
      }
      for (const a of assets) win.page.each({ type: 'asset', id: a.id, dataUrl: a.dataUrl })
      win.page.each({ type: 'images', hideBar: !keepBar, status })
    }
    if (S.app.proxyBroken) return done('The image proxy setting is not valid (Settings › Plugins › Gmail): no images are loaded.', true)
    const r = await loadPictures(v.rest, v.room)
    const got = new Set(r.assets.map((a) => a.id))
    v.rest = v.rest.filter((x) => !got.has(x.id))
    v.room = { count: Math.max(0, v.room.count - r.assets.length), chars: Math.max(0, v.room.chars - r.assets.reduce((n, a) => n + a.dataUrl.length, 0)) }
    const missed = v.rest.filter((x) => !x.minor).length
    const first = r.failed[0]
    let status = ''
    if (missed) status = `${missed} image${missed === 1 ? '' : 's'} could not be loaded${first ? ` (${cut(first.message, 120)})` : ' (too many or too big for one view)'}.`
    // Every picture failed: the bar stays (the person may try again, or see why).
    done(status, !r.assets.length && missed > 0, r.assets)
    if (!v.rest.length && win.remote === v) win.remote = null
  }

  /**
   * The Original | Reader switch of the owner's copy: kept for the mail's sender (read, changed, written: another
   * window may write between, and a lost click is harmless). A guest's switch stays in its own copy (S10).
   */
  async function keepView(win, view, from) {
    if (!isOwner(from) || !V.VIEWS.includes(view) || !win.sender) return
    const store = appStore()
    if (!store) return
    const before = V.cleanViews(await store.get(V.VIEWS_KEY))
    const next = V.chooseView(before, win.sender, view)
    if (next !== before) await store.set(V.VIEWS_KEY, next)
    if (win.state) win.state.remembered = true
  }

  /**
   * "Issue KEY" on the mail window of a Jira mail, the owner's only: the app refuses an overlay opened from a guest's
   * view, so a guest's swap could only fail or, with the view lost, act as the owner. A guest's press gets a toast in
   * that view's copies. The issue's window opens first; this one closes only when Jira took the hand-over (`from:
   * true`: its window has "The mail" back); a refused open keeps it (the panel says why). A Jira without openIssue:
   * the issue's page in the clicking view's browser, and this window stays.
   */
  async function swapToIssue(win, from) {
    if (!win.issueKey || win.ended || !jiraOn()) return
    if (!isOwner(from)) {
      if (writer(from) && typeof win.page.toView === 'function') win.page.toView(from, { type: 'notice', text: OWNER_ONLY })
      return
    }
    const key = win.issueKey
    const which = rowId(win.id)
    const tid = which && which.thread ? which.thread : null
    const j = await jiraSite.get(JIRA_SITE_WAIT_MS)
    let opts = null
    let swapHad = null
    let entry = null
    if (j && j.openFrom === true && tid) {
      const had = handed.get(tid)
      let about = had && had.key === key ? had : win.t ? J.mailFrom(win.t.messages.map(compactMessage), j, win.t.title, key) : null
      // Before the thread is read (or a read that gave no time): what the row says, as an open from the row does.
      if (!about || !about.at) {
        const row = rowOf(win.id)
        const m = row ? J.mailIssue(row, j) : null
        if (m && m.key === key && m.at) about = m
      }
      // No time at all (Jira refuses 0): a plain open, and this window stays.
      if (about && about.at) {
        entry = { keep: win.keep === true, key, why: about.why, at: about.at }
        swapHad = handPending(tid, entry)
        opts = { from: { source: ctx.pluginId, id: tid, why: about.why, at: about.at } }
      }
    }
    let answer
    try {
      answer = await within(opts ? jira.openIssue(key, opts) : jira.openIssue(key), openIssueWait(), 'the Jira plugin')
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      // A Jira plugin before 0.9.0 has no openIssue (optional; the service stays major 1): its page in the browser instead.
      if (/has no method "openIssue"/.test(msg)) {
        const url = j ? `${j.site}/browse/${key}` : win.issue && win.issue.url
        if (url) await openFor(url, from)
        return
      }
      // A refused swap leaves the entry as it was (a timeout keeps the pending one: a late window is accepted).
      if (opts && !(e && e.timeout)) handUndone(tid, swapHad)
      // In the window too (the click would otherwise seem to do nothing): a toast in the clicking view's copies.
      if (typeof win.page.toView === 'function') win.page.toView(from, { type: 'notice', text: cut(`Could not open ${key}: ${msg}`, 300) })
      return setNotice(`Could not open ${key}: ${msg}`, 'error')
    }
    // No hand-over (an older Jira, no time to send, or Jira dropped the `from`): its window has no way back to the
    // mail, so this one stays.
    if (!opts || !answer || answer.from !== true) {
      if (opts) handUndone(tid, swapHad)
      return
    }
    handTaken(tid, swapHad, entry, answer)
    if (!win.ended) win.handle.close()
  }

  /** An http(s) address in the browser of the clicking view (the app's link ask there). */
  async function openFor(url, from) {
    try {
      await ctx.openExternal(url, from && typeof from.view === 'string' && from.view ? { view: from.view } : undefined)
    } catch (e) {
      setNotice(`Could not open the browser (${e && e.message ? e.message : e}). The address: ${url}`, 'error')
    }
  }

  /**
   * The `inbox-item` type of a thread overlay (Inbox's and the buttons' key). An alert row's overlay
   * is one too while the feed sends alert groups (its id is the group's feed id); with that setting
   * off it is none: it shows several threads and is no feed item. `keep` (Inbox asked for the open
   * with its "Close the item after Mark read or Done" off) adds `closeOnAction: false`: the buttons
   * run here, not in Inbox, so the overlay's own data is where they learn it (overlayButtons).
   */
  function overlayType(id, keep = false) {
    const which = rowId(id)
    const extra = keep ? { closeOnAction: false } : {}
    if (which && which.thread) return { name: 'inbox-item', data: { source: ctx.pluginId, id: which.thread, ...extra } }
    if (which && which.alert && cfg().alertGroupsInInbox) return { name: 'inbox-item', data: { source: ctx.pluginId, id: F.groupItemId(which.alert), ...extra } }
    return null
  }

  /**
   * The feed item an `inbox-item` overlay names, when we may add our buttons there: `{ item, viaJira }`, or null (the
   * data came from the opener: check it). Ours: the mail window (the opener is us). The Jira plugin's issue window of
   * a mail we handed it this run: the opener is the project's picked `jira` provider and the id one in `handed`
   * (`viaJira` is that entry), never on the overlay's data alone. Only a thread still in the feed counts: one that
   * left it (out of every lane, e.g. read and older than readDays) is no item Inbox shows, so its overlay gets no
   * buttons, as `act` refuses it.
   */
  function ownItem(info) {
    if (!info || typeof info !== 'object') return null
    const d = info.type && info.type.data
    if (!d || typeof d !== 'object' || d.source !== ctx.pluginId || typeof d.id !== 'string') return null
    let viaJira = null
    if (!trustedOpener(info.opener)) {
      viaJira = jiraOpener(info.opener) ? handed.get(d.id) || null : null
      if (!viaJira) return null
    }
    const item = feedItemOf(d.id)
    return item ? { item, viaJira } : null
  }

  /**
   * Whether an overlay's opener may get our item buttons as the mail window: only we. `opener` is the app's record
   * of who opened it (OverlayInfo), unlike `data`: another plugin opening an overlay that names one of our threads
   * gets none of our item buttons (the Jira plugin's windows of the mails we handed it: jiraOpener).
   */
  function trustedOpener(opener) {
    return opener === ctx.pluginId
  }

  /** Whether `opener` is the project's picked `jira` provider now (asked fresh; an older app has no `provider`). */
  function jiraOpener(opener) {
    if (typeof opener !== 'string' || opener === ctx.pluginId || !ctx.services || typeof ctx.services.provider !== 'function') return false
    try {
      return ctx.services.provider('jira') === opener
    } catch {
      return false
    }
  }

  // The item buttons as icons at the right of the header (core names `check`; the plugin ships its own svg).
  const ITEM_ICONS = { markRead: 'check', markUnread: 'icons/mark-unread.svg' }

  /**
   * The item's actions but open, with `run` = the same code as the feed's `act`; labels follow the item's state.
   * A refused act (a Gmail error) goes to the panel's notice and is thrown: the app only logs a run
   * that throws, and an answer it does not read would make a failed Mark read silent.
   * Mark read closes the overlay once it worked, unless Inbox asked to keep it (the mail window's type data
   * `closeOnAction: false`, set at start; for a Jira window, `keep` in `handed`). Mark unread never closes: it is a
   * "look again later" action. Gmail has no Done. On a Jira window, "The mail" (after the title) swaps to the mail.
   */
  function overlayButtons(info) {
    const own = ownItem(info)
    if (!own) return []
    const { item, viaJira } = own
    // At the press, with the overlay's info the app gives then: still ours, the same item, the same kind of window.
    // The list may be older than a change of the jira pick or of `handed` (main asks again only on some events).
    const still = (overlay) => {
      const now = ownItem(overlay)
      if (!now || now.item.id !== item.id || !now.viaJira !== !viaJira) throw new Error('gmail: this window no longer gets Gmail\'s buttons')
      return now
    }
    const run = async (action, overlay, from) => {
      const now = still(overlay)
      const close = now.viaJira ? now.viaJira.keep !== true : overlay.type.data.closeOnAction !== false
      const r = await feedAct(item.id, action)
      if (r && r.ok === false) {
        setNotice(r.message, 'error')
        throw new Error(r.message)
      }
      // ◉ leaves the window open, so it says it worked, in the view that pressed it: on Jira's window through the
      // app (`notice`, shown in the clicking view; an older app ignores it), on ours as the page's own toast (which
      // an older app shows too; returning both would say it twice).
      if (action === 'markUnread' && now.viaJira) return { notice: 'Marked unread' }
      if (action === 'markUnread') {
        const v = viewKeyOf(rowIdOfItem(item.id))
        const win = v && windows.get(v.key)
        if (win && !win.ended && from && typeof win.page.toView === 'function') win.page.toView(from, { type: 'notice', text: 'Marked unread' })
      }
      return close && CLOSING_ACTIONS.has(action) ? { close: true } : undefined
    }
    const out = item.actions.filter((a) => a.id !== 'open').map((a) => ({ id: a.id, label: a.label, ...(ITEM_ICONS[a.id] ? { icon: ITEM_ICONS[a.id], slot: 'icon' } : {}), run: (overlay, from) => run(a.id, overlay, from) }))
    // The inactive half of the switch on Jira's window (Jira's "◆ Issue KEY" beside it is pressed).
    if (viaJira) out.unshift({ id: 'mail', label: MAIL_LABEL, slot: 'start', pressed: false, run: async (overlay, from) => showMail(item.id, still(overlay).viaJira, from) })
    return out
  }

  /**
   * "The mail" on the Jira window of a mail we handed it, the owner's only (see swapToIssue: the app refuses an
   * overlay opened from a guest's view). Type buttons are answered per overlay, so a write guest may see it; the
   * press throws with the reason, which the app logs. The mail window opens first (never through openIssue again),
   * then Jira's closes; a refused open throws and keeps it.
   */
  async function showMail(id, entry, from) {
    if (!isOwner(from)) throw new Error(OWNER_ONLY)
    await showWindow(rowIdOfItem(id), entry.keep === true, { issueKey: entry.key })
    return { close: true }
  }

  /** What Discuss with Claude sends for a thread overlay: subject, sender and snippet, capped. */
  function overlayDiscuss(id) {
    const item = feedItemOf(id)
    if (!item) return null
    const from = item.from ? [item.from.name, item.from.address].filter(Boolean).join(' ') : ''
    return { text: cut([`Subject: ${item.title}`, from ? `From: ${from}` : '', item.preview || ''].filter(Boolean).join('\n'), 4000) }
  }

  if (ctx.overlay && typeof ctx.overlay.buttons === 'function') {
    // Dropped by the app when the plugin stops.
    ctx.overlay.buttons('inbox-item', (info) => overlayButtons(info))
  }

  /**
   * The window key and title of a row before its thread is read (`gmail:<thread>`, `gmail:alert:<hash>`, the
   * key loadThread gives it too, and the window's notes key), or null.
   */
  function viewKeyOf(id) {
    const which = rowId(id)
    if (!which) return null
    const row = rowOf(id)
    if (which.thread) return { key: `gmail:${which.thread}`, title: (row && row.facts && row.facts.subject) || '' }
    if (!row || row.kind !== 'alert') return null
    return { key: `gmail:alert:${sha(row.group.name, 16)}`, title: groupTitle(row.group) }
  }

  async function threadPrompt(id) {
    const t = await loadThread(id)
    return discussPrompt(t.title, t.sender, readableText({ subject: t.title, messages: t.messages, url: t.url, note: t.note, bodies: t.bodies }))
  }

  function labelOf(id) {
    const r = rowOf(id)
    if (!r) return 'the mail'
    return r.kind === 'alert' ? `the alert "${cut(r.group.name, 60)}"` : `"${cut(oneLine(r.facts.subject), 60)}"`
  }

  async function discuss(id, tabId) {
    const pick = pickTab(await ctx.sessions.list(), tabId)
    if (pick.error) return setNotice(pick.error, 'error')
    if (pick.choose) {
      S.choose = { id, label: labelOf(id), tabs: pick.choose }
      return postState()
    }
    S.choose = null
    const prompt = await threadPrompt(id)
    const r = await ctx.sessions.send(pick.tabId, prompt)
    setNotice(r && r.delivered ? `Sent ${labelOf(id)} to "${pick.label}".` : `Queued for "${pick.label}": it gets ${labelOf(id)} when Claude is waiting for input.`)
  }

  async function newSession(id) {
    const prompt = await threadPrompt(id)
    // The person clicked New session: the window shows the tab (an older app ignores `focus`).
    await ctx.sessions.open({ prompt, focus: true })
    setNotice(`Opened a new Claude tab about ${labelOf(id)}.`)
  }

  /** The Gmail link of a row (a thread, or an alert group's search), or null. */
  function threadLink(id) {
    const which = rowId(id)
    const account = (S.cache && S.cache.account) || ''
    if (which && which.thread) return gmailUrl(account, which.thread)
    if (which && which.alert) return alertUrl(account, cfg().alertSenders, which.alert)
    return null
  }

  async function openBrowser(id) {
    const url = threadLink(id)
    if (!url) return setNotice('No Gmail link for that row (the account is not known yet).', 'error')
    return openUrl(url)
  }

  /**
   * An http(s) address in the person's browser (↗, a setup link, a link in the reader page), with
   * ctx.openExternal. When the app refuses (its limit is 3 a 10 s), the address is shown so it can
   * be copied: the fallback that always works.
   */
  async function openUrl(url) {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return setNotice(`Only web links open from here; the address: ${cut(String(url), 300)}`)
    try {
      await ctx.openExternal(url)
    } catch (e) {
      setNotice(`Could not open the browser (${e && e.message ? e.message : e}). The address: ${url}`, 'error')
    }
  }

  async function wrong(id, priority) {
    if (!['urgent', 'action', 'fyi', 'noise'].includes(priority)) return
    await triage.override(SOURCE, id, { priority })
    delete S.sigs[id]
    await classifyChanged(new Set([id]))
    setNotice(`${labelOf(id)} is now ${priority} (your correction). Record why with Wrong? in the Jev triage panel, so it becomes a case for its eval.`)
  }

  async function undoWrong(id) {
    const had = await triage.clear(SOURCE, id)
    delete S.sigs[id]
    await classifyChanged(new Set([id]))
    setNotice(had ? `${labelOf(id)}: your correction is gone.` : `${labelOf(id)} had no correction.`)
  }

  // ---- read state (0.3.0: mark read / unread; lib/readstate.js) ----

  const gate = createGate({ now, sleep: io.sleep })
  const perThread = new Map() // thread id -> its last write: one thread's writes reach Gmail in order
  const writes = new Set() // running writeReadState calls (deactivate and the suites wait for them)

  /** Whether the sign-in may write (false: a gmail.readonly sign-in; the panel asks to sign in again). */
  function canWrite() {
    return Boolean(auth) && !auth.status().needsWriteScope
  }

  /**
   * Mark threads read (`unread` false) or unread in Gmail, shown at once: each thread's override
   * goes into S.marks and the panel gets the moved rows before the calls run (through the gate, one
   * thread's calls in order). A call that fails takes its override back (to the one before, when an
   * earlier mark of that thread is still waiting for a poll). Google refusing for the scope marks
   * the sign-in read-only (auth.scopeMissing) and shows the sign-in-again prompt. Resolves
   * `{ ok, done, failed: [{ id, message }], scope?, error? }`; never rejects.
   */
  function writeReadState(threadIds, unread) {
    const p = (async () => {
      try {
        await ready
        if (S.stopped) return { ok: false, done: 0, failed: [], error: 'the plugin is stopping' }
        if (!signedIn()) return { ok: false, done: 0, failed: [], error: auth ? auth.status().signedOutReason || 'Not signed in to Google.' : tooOld }
        if (!canWrite()) {
          S.scopePromptHidden = false
          postState()
          return { ok: false, done: 0, failed: [], scope: true, error: WRITE_SCOPE_TEXT }
        }
        const ids = [...new Set(threadIds.map((x) => gmailId(x)).filter(Boolean))]
        if (!ids.length) return { ok: true, done: 0, failed: [] }
        const gen = S.gen
        const mine = new Map()
        for (const id of ids) {
          const m = { unread, done: false, prev: S.marks.get(id) || null }
          S.marks.set(id, m)
          mine.set(id, m)
        }
        rebuild()
        postState()
        emitWithLabels()
        const results = await Promise.all(
          ids.map((id) => {
            const call = (perThread.get(id) || Promise.resolve())
              .catch(() => {})
              .then(() => {
                if (S.stopped || gen !== S.gen) throw new GateStopped()
                return gate.run(() => {
                  // Checked again when its turn comes: never a call on a disposed ctx.
                  if (S.stopped || gen !== S.gen) throw new GateStopped()
                  return gmail.setUnread(id, unread, abort.signal)
                })
              })
            perThread.set(id, call)
            const out = call.then(
              () => ({ id, ok: true }),
              (error) => ({ id, ok: false, error }),
            )
            void out.then(() => perThread.get(id) === call && perThread.delete(id))
            return out
          }),
        )
        if (S.stopped || gen !== S.gen) return { ok: false, done: 0, failed: [], error: 'the account changed or the plugin stopped meanwhile' }
        const failed = []
        let scope = false
        for (const r of results) {
          const m = mine.get(r.id)
          if (r.ok) {
            m.done = true
            continue
          }
          const message = r.error && r.error.message ? r.error.message : String(r.error)
          failed.push({ id: r.id, message })
          if (r.error && r.error.kind === 'scope') scope = true
          ctx.log.warn(`marking thread ${r.id} ${unread ? 'unread' : 'read'} failed: ${message}`)
          // Rolled back, unless a newer press of this thread replaced it meanwhile.
          if (S.marks.get(r.id) === m) {
            if (m.prev) S.marks.set(r.id, m.prev)
            else S.marks.delete(r.id)
          }
        }
        if (scope) {
          await auth.scopeMissing()
          S.scopePromptHidden = false
        }
        if (failed.length) {
          rebuild()
          postState()
          emitWithLabels() // the rolled-back rows are unread again
        }
        return { ok: !failed.length, done: ids.length - failed.length, failed, ...(scope ? { scope } : {}) }
      } catch (e) {
        ctx.log.warn(`mark ${unread ? 'unread' : 'read'}: ${e && e.message ? e.message : e}`)
        return { ok: false, done: 0, failed: [], error: e && e.message ? e.message : String(e) }
      }
    })()
    writes.add(p)
    void p.then(() => writes.delete(p))
    return p
  }

  /**
   * Mark read / Mark unread on a row (panel) or `ccc gmail read|unread`: a thread, or for read an
   * alert group (all of its unread threads). Resolves `{ ok, message }` or `{ error, scope? }`.
   */
  async function markRow(id, unread) {
    const which = rowId(id)
    if (!which) return { error: 'not a thread id' }
    let threadIds
    let what
    if (which.thread) {
      threadIds = [which.thread]
      what = labelOf(id) === 'the mail' ? `thread ${which.thread}` : labelOf(id)
    } else {
      if (unread) return { error: 'An alert group cannot be marked unread: mark one of its threads unread (its id from ccc gmail show).' }
      await ready
      const row = rowOf(id)
      if (!row || row.kind !== 'alert') return { error: 'that alert is no longer in the Alerts lane (refresh?)' }
      threadIds = row.group.threadIds
      what = labelOf(id)
    }
    const state = unread ? 'unread' : 'read'
    const r = await writeReadState(threadIds, unread)
    if (r.scope) return { error: WRITE_SCOPE_TEXT, scope: true }
    if (r.error) return { error: r.error }
    if (r.failed.length) {
      const n = threadIds.length
      return { error: `${n > 1 ? `${r.failed.length} of ${n} threads of ${what}` : what} could not be marked ${state} in Gmail: ${r.failed[0].message}. ${n > 1 ? 'Those are' : 'It is'} back where ${n > 1 ? 'they were' : 'it was'}.` }
    }
    readChanged(threadIds, unread)
    return { ok: true, message: `Marked ${what}${threadIds.length > 1 ? ` (${threadIds.length} threads)` : ''} ${state} in Gmail.` }
  }

  // ---- panel ----

  function stateMessage() {
    const a = auth ? auth.status() : null
    const tOn = triageOn()
    const st = S.settings
    return {
      type: 'state',
      tooOld,
      // The setup guide while there is no sign-in; the page draws the steps and asks for the links.
      auth: a
        ? {
            client: a.client ? { source: a.client.source, id: a.client.id } : null,
            pasted: a.pasted,
            pastedBroken: a.pastedBroken,
            settingsMissing: a.settingsMissing,
            signedIn: a.signedIn,
            sessionOnly: a.sessionOnly,
            signingIn: a.signingIn,
            signedOutReason: a.signedOutReason,
          }
        : null,
      steps: STEPS,
      clientError: S.clientError,
      problems: [...st.problems, ...S.app.problems],
      account: (S.cache && S.cache.account) || '',
      lastPoll: (S.cache && S.cache.lastPoll) || 0,
      scope: F.scopeLine(cfg()),
      polling: Boolean(S.polling),
      error: S.error,
      laneErrors: S.laneErrors,
      triage: { on: tOn, error: tOn ? S.triageError : null },
      // Mark read / unread: `prompt` = this sign-in only reads, ask to sign in again (until Not now).
      write: a && a.signedIn ? { allowed: !a.needsWriteScope, prompt: Boolean(a.needsWriteScope) && !S.scopePromptHidden, markReadOnOpen: cfg().markReadOnOpen } : null,
      notice: S.notice,
      choose: S.choose,
      unread: S.view.unread,
      lanes: S.view.lanes.map((l) => ({
        id: l.id,
        title: l.title,
        collapsed: Boolean(S.ui.collapsed[l.id]),
        // Only the rows the panel draws are sent: `limit` from the setting, all (capped) after Show all.
        expanded: Boolean(S.ui.expanded[l.id]),
        limit: cfg().rowsPerLane,
        total: l.rows.length,
        rows: l.rows.slice(0, S.ui.expanded[l.id] ? ROWS_PER_LANE : cfg().rowsPerLane).map(rowJson),
      })),
    }
  }

  function rowJson(r) {
    if (r.kind === 'alert') {
      const g = r.group
      return { id: r.id, kind: 'alert', lane: r.lane, from: g.latest.from || g.latest.address, subject: groupTitle(g), snippet: '', at: r.at, unread: true, count: g.count, firing: g.firing, resolved: g.resolved, verdict: r.verdict }
    }
    const f = r.facts
    return { id: r.id, kind: 'thread', lane: r.lane, from: f.lead.from || f.lead.address, address: f.lead.address, subject: f.subject, snippet: f.lead.snippet, at: r.at, unread: r.unread, count: f.count, verdict: r.verdict }
  }

  function postState() {
    if (S.stopped) return
    try {
      ctx.panels.post(PANEL, stateMessage())
    } catch (e) {
      ctx.log.warn('panel post:', e.message)
    }
    setHeader()
  }

  // ---- the title bar ----

  let lastHeader = ''
  function setHeader() {
    if (tooOld || S.stopped) return
    const spec = headerSpec({ ready: signedIn(), polling: Boolean(S.polling), lastPoll: (S.cache && S.cache.lastPoll) || 0, account: (S.cache && S.cache.account) || '' }, now())
    // Every state message calls this (a click, a triage answer): unchanged headers are not resent.
    const json = JSON.stringify(spec)
    if (json === lastHeader) return
    lastHeader = json
    try {
      ctx.panels.header(PANEL, spec)
    } catch (e) {
      ctx.log.warn('panel header:', e.message)
    }
  }
  if (!tooOld) {
    ctx.panels.onAction(PANEL, (id) => {
      if (id === 'refresh') void pollNow('header', true)
    })
  }
  // "just now" turns into "5 min ago" with nothing else happening.
  const headerTimer = tooOld ? null : (io.setInterval || setInterval)(setHeader, 60000)

  ctx.panels.onMessage(PANEL, async (m) => {
    if (!m || typeof m !== 'object') return
    try {
      switch (m.type) {
        case 'hello':
          await ready
          return postState()
        case 'refresh':
          return void pollNow('panel', true)
        case 'toggle':
        case 'expand':
          if (typeof m.lane === 'string' && ['unread', 'alerts', 'read'].includes(m.lane)) {
            const key = m.type === 'toggle' ? 'collapsed' : 'expanded'
            S.ui[key][m.lane] = !S.ui[key][m.lane]
            ctx.storage.set('ui', S.ui).catch(() => {})
            return postState()
          }
          return
        case 'dismiss':
          S.notice = null
          S.choose = null
          S.clientError = null
          return postState()
        case 'link': {
          // A setup link: the page names it, the URL is ours (setup.js).
          const url = linkUrl(m.id)
          if (url) await openUrl(url)
          return
        }
        case 'client':
          if (typeof m.text === 'string') await pasteClient(m.text)
          return
        case 'removeClient':
          return await removeClient()
        case 'signIn': {
          const r = startSignIn('panel')
          if (r.error) setNotice(r.error, 'error')
          return
        }
        case 'signOut':
          await signOut()
          return setNotice('Signed out: the stored Google sign-in of this project is deleted.')
        case 'hideScopePrompt':
          S.scopePromptHidden = true
          return postState()
      }
      // The page is ours, but its id still goes into a URL path and a Gmail request: checked.
      const id = typeof m.id === 'string' && rowId(m.id) ? m.id : null
      if (!id) return
      switch (m.type) {
        case 'open':
          return await openThread(id)
        case 'discuss':
          return await discuss(id, typeof m.tabId === 'string' ? m.tabId : undefined)
        case 'newSession':
          return await newSession(id)
        case 'browser':
          return await openBrowser(id)
        case 'wrong':
          return await wrong(id, m.priority)
        case 'undoWrong':
          return await undoWrong(id)
        case 'markRead':
        case 'markUnread': {
          // The row moved at once; only a failure says anything (the scope one is the prompt).
          const r = await markRow(id, m.type === 'markUnread')
          if (r.error && !r.scope) setNotice(r.error, 'error')
          return
        }
      }
    } catch (e) {
      ctx.log.warn(`panel ${m.type}: ${e && e.message ? e.message : e}`)
      setNotice(e && e.message ? e.message : String(e), 'error')
    }
  })

  // ---- the inbox-feed service (v2, lib/feed.js; Inbox reads it, cc-cockpit 0.9.7+) ----

  const told = { sent: new Map(), stateKey: '', started: false } // what Inbox was last told: id -> item, and the Sync state (kind + message)

  /** The rows, the threads of their alert groups and the context the feed answers from. */
  function feedRows() {
    // Signed in: the view as the panel shows it (marks included). Signed out with a cache left (an
    // expired grant keeps it): the same view built from that cache, so Inbox can say "signed out,
    // showing the last items" as the contract asks.
    if (signedIn()) return { rows: allRows(S.view), threads: S.cache ? overlayThreads() : {} }
    if (!S.cache || !S.cache.lists) return { rows: [], threads: {} }
    const cache = markedCache()
    return { rows: allRows(buildView({ cfg: cfg(), cache, verdicts: {} })), threads: cache.threads }
  }

  function overlayThreads() {
    return markedCache().threads
  }

  /** All items of the scope (`limit`: the contract's 1000 by default; `only`: just that id). */
  function feedList(limit, only) {
    const { rows, threads } = feedRows()
    return F.feedItems(rows, { me: (S.cache && S.cache.account) || '', jiraKeys: S.jiraKeys, labelNames: S.labels || {}, threads, limit, groups: cfg().alertGroupsInInbox, ...(only !== undefined ? { only } : {}) })
  }

  /**
   * The row id (what openThread and markRow take) of a feed item id: a group's feed id is its row id
   * `alert:<name>` unless the name was too long for the contract (F.groupItemId cut and hashed it),
   * so the alert rows are searched for it; any other id is a thread id, the same in both.
   */
  function rowIdOfItem(id) {
    if (!id.startsWith(ALERT)) return id
    const row = feedRows().rows.find((r) => r.kind === 'alert' && F.groupItemId(r.group.name) === id)
    return row ? row.id : id
  }

  /**
   * One feed item by id, or null: the same item feedList(Infinity) holds, without building and
   * sorting every other one (main asks the overlay buttons after every click and setButtons).
   */
  function feedItemOf(id) {
    return feedList(Infinity, id)[0] || null
  }

  /** `ok`, `signedOut` or `error`, with the message the Sync carries. */
  function feedState() {
    const a = auth ? auth.status() : null
    if (!signedIn()) return { state: 'signedOut', message: cut(oneLine(tooOld || (a && (a.signedOutReason || (a.settingsMissing && a.settingsMissing.length ? 'Gmail is not set up in this project.' : ''))) || 'Not signed in to Google.'), 300) }
    if (S.error) return { state: 'error', message: cut(oneLine(S.error), 300) }
    return { state: 'ok' }
  }

  /** The Sync: the whole list from the cache, and the baseline the next diff starts from. */
  function feedSync() {
    const items = feedList()
    const st = feedState()
    told.sent = new Map(items.map((i) => [i.id, i]))
    told.stateKey = `${st.state}|${st.message || ''}`
    return { items, ...st, asOf: (S.cache && S.cache.lastPoll) || now() }
  }

  function feedEmit(event, data) {
    try {
      ctx.services.emit('inbox-feed', event, data)
    } catch (e) {
      ctx.log.warn(`inbox-feed ${event}:`, e && e.message ? e.message : e)
    }
  }

  /**
   * Tell Inbox what changed since it was last told (after a poll, a judgement, a mark): `item` per
   * changed or new thread, `gone` for the missing ones. A change of the Sync state (a sign-in, an
   * error, a recovery) is a `sync` instead: the source is unsure it told everything. Nothing before
   * the first sync (activate's cached view). Never throws: an older app has no listener to reach.
   */
  function emitFeed() {
    if (S.stopped || !told.started || !ctx.services || typeof ctx.services.emit !== 'function') return
    try {
      const st = feedState()
      // The message counts too: error A -> error B or a new signed-out reason would otherwise stay stale in Inbox.
      if (`${st.state}|${st.message || ''}` !== told.stateKey) return feedEmit('sync', feedSync())
      const next = feedList()
      const d = F.diffFeed(told.sent, next)
      told.sent = new Map(next.map((i) => [i.id, i]))
      for (const it of d.items) feedEmit('item', it)
      for (const ids of F.goneChunks(d.gone)) feedEmit('gone', { ids })
    } catch (e) {
      ctx.log.warn('inbox-feed:', e && e.message ? e.message : e)
    }
  }

  /** The user label names the feed's labels need, read once a run (the same call a thread's page makes). */
  async function feedLabelNames() {
    if (S.labels || !S.cache || !signedIn()) return
    const ids = new Set()
    for (const t of Object.values(S.cache.threads || {})) for (const m of t.messages || []) for (const l of m.labels || []) ids.add(l)
    await labelNames([{ labelIds: [...ids] }])
  }

  /** What a poll, a mark or a sign-in ends with: the label names, then the changes (emitFeed). */
  function emitWithLabels() {
    if (S.stopped) return
    void feedLabelNames().then(emitFeed, emitFeed)
  }

  void ready.then(() => {
    if (S.stopped || !ctx.services || typeof ctx.services.emit !== 'function') return
    told.started = true
    feedEmit('sync', feedSync())
  })

  /**
   * `act(id, 'open')` of the feed: resolves once the open has started (the mail window up: main did
   * not refuse it), not when it is over. The rest (reading the mail and its pictures) runs on: Inbox
   * gives every act 10 s, and an open that waited for all that was reported as failed while it was on
   * screen (design-next §3.4: "a source answering act(id, 'open') by opening first"). A failure
   * after the start is the window's error page and this panel's notice; one before it (the app
   * refused the window) is the act's refusal. An open that ends without anything shown and without
   * throwing is a refusal too, with the panel notice's text: resolving there answered ok for nothing
   * on screen, and Inbox ended the item's "back" mark (phase-1 review round 3).
   */
  function openStarted(open) {
    return new Promise((resolve, reject) => {
      let started = false
      const before = S.notice
      open(() => {
        started = true
        resolve()
      }).then(() => {
        if (started) return
        const n = S.notice !== before && S.notice && S.notice.kind === 'error' ? S.notice.text : ''
        reject(new Error(n || 'the mail could not be shown'))
      }, (e) => {
        if (!started) return reject(e)
        const msg = e && e.message ? e.message : String(e)
        ctx.log.warn(`open: ${msg}`)
        setNotice(`Could not open the mail: ${msg}`, 'error')
      })
    })
  }

  // `opts` (Inbox 0.2.7+, with `open` only): `{ closeOnAction }`, Inbox's "Close the item after Mark read
  // or Done". From another plugin, so only a literal `false` counts (keep the overlay open); anything
  // else, and an older Inbox's missing argument, closes as before the setting.
  async function feedAct(id, action, opts) {
    await ready
    const refuse = (message) => ({ ok: false, message: cut(oneLine(message), 300) })
    if (typeof id !== 'string' || typeof action !== 'string') return refuse('gmail: act takes an item id and an action id')
    const item = feedItemOf(id)
    if (!item) return refuse('gmail: that thread is not in the inbox (refresh?)')
    if (!item.actions.some((a) => a.id === action)) return refuse(`gmail: this thread has no action "${cut(action, 40)}"`)
    try {
      const rid = rowIdOfItem(id)
      const keep = opts !== null && typeof opts === 'object' && opts.closeOnAction === false
      if (action === 'open') await openStarted((started) => openThread(rid, started, keep))
      else {
        const r = await markRow(rid, action === 'markUnread')
        if (r.error) return refuse(`gmail: ${r.error}`)
      }
      return { ok: true }
    } catch (e) {
      return refuse(`gmail: ${e && e.message ? e.message : e}`)
    }
  }

  // ---- content(id) of the inbox-feed (0.9.0, lib/content.js; docs/design.md "Full items for other plugins") ----

  // Another plugin's reads, on top of the polls: 1 at a time, 30 a minute, none waiting.
  const contentLimit = createLimiter({ concurrency: 1, perMinute: 30, queue: 0, what: 'content reads', now })
  let contentNotBefore = 0 // a 429 on a content read: none before this; the poll's backoff and S.error stay as they are

  /**
   * `content(id)`: the thread's text and its newest message's pictures, for the rev Inbox was last told,
   * or null (not an item, setting off, signed out, Gmail busy, past the deadline, the rev's message not
   * there any more): null is "not now", the caller retries later. A mail with no text is `parts: []`.
   * Never rejects.
   */
  async function feedContent(id) {
    await ready
    if (typeof id !== 'string' || !cfg().shareFullItems || !signedIn() || S.backoffMinutes || now() < contentNotBefore) return null
    // The rev as last told (an `item` or `sync`), not one built now: the caller asks for what it heard.
    const item = told.sent.get(id)
    if (!item) return null
    return contentLimit.run(() => readContent(id, item.rev)).catch(() => null)
  }

  /** The cached thread that holds message `rev`: the thread itself, or for an alert group the one of its threads (opening a group reads ten). */
  function threadOfRev(id, rev) {
    if (!id.startsWith(ALERT)) return id
    const row = rowOf(rowIdOfItem(id))
    const threads = (S.cache && S.cache.threads) || {}
    if (!row || row.kind !== 'alert') return null
    return row.group.threadIds.find((tid) => ((threads[tid] && threads[tid].messages) || []).some((m) => String(m.id) === rev)) || null
  }

  /** A failure as the log may carry it: our own category and the HTTP status, never an API's or a mail's text. */
  function failure(e) {
    const kind = e && typeof e.kind === 'string' && /^[A-Za-z]{1,20}$/.test(e.kind) ? e.kind : 'failed'
    return `${kind}${e && Number.isInteger(e.status) ? ` (HTTP ${e.status})` : ''}`
  }

  /** A 429 on any content read: none before its Retry-After, else a minute (the poll's backoff is not touched). */
  function holdContent(e) {
    contentNotBefore = Math.max(contentNotBefore, now() + (e.retryAfter > 0 ? e.retryAfter * 1000 : CONTENT_RATE_MS))
  }

  /**
   * One content read within its budget. The whole call is raced against the deadline, not only the HTTP
   * requests: a token refresh waits without a signal, and a stalled one would hold the limiter's only
   * slot. In the end the call's signal is aborted, so a picture download still running stops with it
   * rather than overlapping the next call.
   */
  async function readContent(id, rev) {
    const ms = io.contentWaitMs === undefined ? CONTENT_WAIT_MS : io.contentWaitMs
    const deadline = Date.now() + ms
    const ctl = new AbortController()
    let timer
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    })
    // The deadline (or the call ending) and the host's stop, whichever comes first (also when the host stopped already).
    const signal = AbortSignal.any([abort.signal, ctl.signal])
    try {
      return await Promise.race([contentOf(id, rev, signal, deadline), late])
    } finally {
      clearTimeout(timer)
      ctl.abort()
    }
  }

  async function contentOf(id, rev, signal, deadline) {
    const gen = S.gen
    // Sharing turned off, signed out, another account or the host stopped while a read was out: nothing goes.
    const moved = () => S.stopped || !cfg().shareFullItems || !signedIn() || S.gen !== gen
    try {
      const tid = threadOfRev(id, rev)
      if (!tid) return null
      const t = await loadThread(tid, signal, { bodies: false })
      if (moved()) return null
      const at = t.messages.findIndex((m) => String(m.id) === rev)
      if (at < 0) return null
      const account = (S.cache && S.cache.account) || ''
      const mine = (m) => Boolean(account) && compactMessage(m).address === account
      // Oldest first, up to the rev's message: what others wrote after it is the next rev's (the poll is
      // behind); the person's own later replies stay (what they answered is part of what the item wants).
      const messages = t.messages.filter((m, i) => i <= at || mine(m))
      const bodies = await bigBodies(messages, signal, { content: true })
      if (moved()) return null
      // The pictures go with the newest message still sent that the person did not write (contentParts).
      const c = C.contentParts(messages, { account, bodies })
      const images = c.pictures < 0 ? [] : await contentImages(messages[c.pictures], c.cids, signal, deadline)
      if (moved()) return null
      return { rev, parts: c.parts, ...(images.length ? { images } : {}) }
    } catch (e) {
      if (e && e.kind === 'rate') holdContent(e)
      // No id: an alert group's id carries the alert's name, text from mail.
      ctx.log.warn(`content: ${failure(e)}`)
      return null
    }
  }

  /**
   * A message's pictures as FeedContent images, within what is left of the deadline less a reserve, so the
   * text still answers before it (late pictures are left out). The mail window's image cache is read, never
   * written: a first run over hundreds of mails would push out the window's own pictures. A 429 on one ends
   * the downloads of this call (no request after it) and holds content reads.
   */
  async function contentImages(raw, cids, signal, deadline) {
    const { wanted } = selectImages(C.imageParts(raw, cids), { max: C.MAX_IMAGES })
    if (!wanted.length) return []
    const cache = imgCache()
    let held = false
    const ms = io.contentWaitMs === undefined ? CONTENT_WAIT_MS : io.contentWaitMs
    const r = await gatherImages({
      wanted,
      download: async (img, s) => {
        if (held) throw new Error('held after a 429')
        try {
          return await gmail.attachment(img.messageId, img.attachmentId, { maxBytes: MAX_IMAGE_BYTES, signal: s || signal, timeoutMs: IMAGE_TIMEOUT_MS })
        } catch (e) {
          if (e && e.kind === 'rate') {
            held = true
            holdContent(e)
          }
          throw e
        }
      },
      cache: { get: (key) => cache.get(key), put: async () => {} },
      waitMs: Math.max(0, deadline - Date.now() - Math.min(1000, ms / 5)),
      signal,
    })
    const out = []
    for (const a of r.assets) {
      // A copy with its own ArrayBuffer: structuredClone copies a Buffer's whole backing store, which for
      // a pooled Buffer holds other memory of this host. The mime is the sniffed one (gatherImages).
      const bytes = new Uint8Array(Buffer.from(a.dataUrl.slice(a.dataUrl.indexOf(',') + 1), 'base64'))
      if (bytes.byteLength <= MAX_IMAGE_BYTES && C.complete(bytes, a.mime)) out.push({ mime: a.mime, bytes, ...(a.name ? { name: a.name } : {}) })
    }
    return out
  }

  if (ctx.services && typeof ctx.services.provide === 'function') {
    ctx.services.provide('inbox-feed', {
      describe: async () => ({ ...F.DESCRIBE, scope: F.scopeLine(cfg()) }),
      features: async () => F.features(cfg()),
      async snapshot() {
        await ready
        return feedSync()
      },
      act: (id, action, opts) => feedAct(id, action, opts),
      content: (id) => feedContent(id),
    })
  }

  // ---- CLI ----

  function status() {
    const a = auth ? auth.status() : {}
    return {
      tooOld,
      client: a.client || null,
      pasted: a.pasted,
      pastedBroken: a.pastedBroken,
      settingsMissing: a.settingsMissing || [],
      signedIn: Boolean(a.signedIn),
      sessionOnly: a.sessionOnly,
      signingIn: a.signingIn,
      signedOutReason: a.signedOutReason,
      problems: [...S.settings.problems, ...S.app.problems],
      account: (S.cache && S.cache.account) || '',
      lastPoll: (S.cache && S.cache.lastPoll) || 0,
      polling: Boolean(S.polling),
      pollMinutes: cfg().pollMinutes,
      backoffMinutes: S.backoffMinutes,
      counts: S.cache && S.cache.lists && signedIn() ? S.view.lanes.map((l) => ({ id: l.id, title: l.title, total: l.rows.length, unread: l.rows.filter((r) => r.unread).length })) : null,
      triage: triageOn() ? (S.triageError ? `error: ${S.triageError}` : 'on (bronos.jev-triage)') : 'off: install and enable Jev triage (bronos.jev-triage) to sort the lanes',
      window: typeof ctx.notes === 'function' ? 'the mail window: Simple text or as the sender designed it, notes, Ask and Discuss in every view' : 'the mail window, without notes and Ask (they need cc-cockpit 0.28.0)',
      write: a.signedIn
        ? a.needsWriteScope
          ? 'off: this sign-in only reads (from before version 0.3.0, or the Gmail box was unticked). Sign in again to allow marking mail read: ccc gmail login'
          : `mark read / unread on; opening a thread from the panel ${cfg().markReadOnOpen ? 'marks it read' : 'leaves it unread (markReadOnOpen off)'}`
        : null,
      jira: jiraOn() ? 'on (bronos.jira): Jira mail gets hints and opens as its issue in the Jira plugin (The mail swaps back)' : 'off: enable the Jira plugin (bronos.jira) in this project for Jira mail hints and to open Jira mail as its issue',
      error: S.error,
      laneErrors: S.laneErrors,
      threadErrors: S.stats ? S.stats.threadErrors : [],
    }
  }

  ctx.cli.register('gmail', async (argv, call) => {
    await ready
    return runCli(
      argv,
      {
        status,
        async refresh() {
          const p = pollNow('cli', true)
          let timer
          const late = new Promise((r) => {
            timer = setTimeout(() => r('late'), io.cliWaitMs || CLI_WAIT_MS)
          })
          const got = await Promise.race([p.then(() => 'done'), late])
          clearTimeout(timer)
          if (got === 'late') return { pending: true }
          return S.error ? { error: S.error } : {}
        },
        view: () => S.view,
        async show(id, signal) {
          const t = await loadThread(id, signal)
          return readableText({ subject: t.title, messages: t.messages, url: t.url, note: t.note, bodies: t.bodies })
        },
        // Bounded like refresh: a full write window (readstate.js) could make a call wait past `ccc`'s 30 s.
        async mark(id, unread) {
          let timer
          const late = new Promise((r) => {
            timer = setTimeout(() => r({ pending: true }), io.cliWaitMs || CLI_WAIT_MS)
          })
          const got = await Promise.race([markRow(id, unread), late])
          clearTimeout(timer)
          return got
        },
        login: async () => startSignIn('cli'),
        logout: () => signOut(),
        client: (text) => pasteClient(text),
      },
      call,
    )
  })

  return {
    S,
    auth,
    ready,
    pollNow,
    classifyChanged,
    writesIdle: () => Promise.all([...writes]),
    stop() {
      S.stopped = true
      gate.stop()
      abort.abort()
      if (headerTimer) (io.clearInterval || clearInterval)(headerTimer)
      if (firstPoll) (io.clearTimeout || clearTimeout)(firstPoll)
      if (stopSchedule) stopSchedule()
      // The app closes our overlays with the plugin; their page helpers go now (no late post to a stopped host).
      for (const w of [...windows.values()]) endWindow(w)
      return Promise.all([cacheFile.flush().catch(() => {}), images ? images.cache.flush() : null])
    },
  }
}

exports.activate = (ctx) => {
  instance = start(ctx)
  const gaps = apiGaps(ctx)
  ctx.log.info(gaps.length ? `activated on an app that is too old (no ${gaps.join(', ')})` : 'activated')
}

exports.deactivate = () => {
  const i = instance
  instance = null
  return i ? i.stop() : undefined
}

// For the suites: the host with fakes in place of fetch and timers.
exports._start = start
exports._apiGaps = apiGaps
