'use strict'
// The host end to end with a fake ctx, a fake Google sign-in and a fake Gmail: setup, sign-in,
// polling, triage, the panel actions, the mail window, the CLI, and the rule that
// no token or secret ever reaches a panel message, a log line or the CLI output.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const host = require('../dist/host')
const { refreshKey } = require('../dist/lib/auth')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, kitView, tokens, fixture, picture, tmpDir, API, ME, NOW, T, CLIENT_ID, CLIENT_SECRET, SETTINGS_CLIENT, OWNER, WRITER, READER } = require('./fakes')

const CLIENT_FILE = JSON.stringify(fixture('client_secret.json'))

function boot(opts = {}) {
  const reg = tokens()
  const gmail = fakeGmail({ tokens: reg, ...(opts.gmail || {}) })
  const oauth = fakeOAuth(reg, opts.oauthOpts)
  const ctx = fakeCtx({
    project: opts.project === undefined ? { alertSenders: ['alerts@example.com'] } : opts.project,
    oauth,
    triage: opts.triage === undefined ? fakeTriage() : opts.triage,
    sessions: opts.sessions,
    oldApp: opts.oldApp,
    noPerView: opts.noPerView,
    overlayRefuse: opts.overlayRefuse,
    storage: opts.storage,
    secrets: opts.secrets,
    dataDir: opts.dataDir,
    old: opts.old,
    buttons: !opts.noButtons,
  })
  let clock = NOW
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => clock, setTimeout: () => 0, clearTimeout: () => {}, cliWaitMs: 3000, imageWaitMs: opts.imageWaitMs, overlaySettleMs: 10 })
  return { gmail, oauth, ctx, h, reg, tick: (ms) => (clock += ms) }
}

/** Boot, paste the client, sign in, wait for the first poll and triage. */
async function signedIn(opts = {}) {
  const b = boot(opts)
  await b.h.ready
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  await b.h.S.polling
  await b.h.S.classifying
  return b
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

/** Open a row's window from the panel, connect the copies, and wait until each has the mail (or the error page). */
async function openWindow(ctx, id, ...copies) {
  const n = ctx.overlays.length
  await ctx.sendPanel({ type: 'open', id })
  const o = ctx.overlays[n]
  for (const c of copies) o.connect(c)
  for (const c of copies) await until(() => ['ready', 'failed'].includes(kitView(o, c.copy).phase))
  return o
}

const lane = (st, id) => st.lanes.find((l) => l.id === id)
const tab = (tabId, status, extra = {}) => ({ tabId, status, cwd: `/p/${tabId}`, notes: [], files: [], ...extra })

/** Every string the plugin let out: panel posts, headers, logs. */
function everythingSaid(ctx) {
  return JSON.stringify([ctx.posts, ctx.headers, ctx.logs])
}

test('not configured: the setup guide, no request to Google, status says what to do', async () => {
  const { ctx, h, gmail, oauth } = boot()
  await h.ready
  await ctx.sendPanel({ type: 'hello' })
  const st = ctx.lastState()
  assert.equal(st.auth.signedIn, false)
  assert.equal(st.auth.client, null)
  assert.ok(st.steps.length >= 5)
  assert.ok(st.steps.some((s) => s.links.some((l) => l.id === 'clients')))
  await h.pollNow('test')
  assert.equal(gmail.calls.length, 0)
  assert.equal(oauth.authorizes.length, 0)
  const r = await ctx.runCli(['status'])
  assert.match(r.stdout, /client +\(none\)/)
  assert.match(r.stdout, /ccc gmail client <file.json>/)
  assert.equal(ctx.schedules[0].seconds, 120)
  await h.stop()
})

test('a setup link opens the fixed console URL with ctx.openExternal; an unknown id opens nothing', async () => {
  const { ctx, h } = boot()
  await ctx.sendPanel({ type: 'link', id: 'gmailApi' })
  await ctx.sendPanel({ type: 'link', id: 'https://evil.example' })
  await ctx.sendPanel({ type: 'link', id: 'constructor' })
  assert.deepEqual(ctx.external, ['https://console.cloud.google.com/apis/library/gmail.googleapis.com'])
  await h.stop()
})

test('an older app (no ctx.oauth, secrets, header, openExternal): the panel and the CLI say so, nothing runs', async () => {
  const { ctx, h, gmail } = boot({ old: true })
  await ctx.sendPanel({ type: 'hello' })
  assert.match(ctx.lastState().tooOld, /needs cc-cockpit 0\.9\.1 or later/)
  assert.match(ctx.lastState().tooOld, /ctx\.oauth, ctx\.secrets, ctx\.panels\.header, ctx\.openExternal/)
  assert.equal(ctx.schedules.length, 0)
  assert.match((await ctx.runCli(['status'])).stdout, /needs cc-cockpit 0\.9\.1/)
  assert.match((await ctx.runCli(['login'])).stderr, /needs cc-cockpit 0\.9\.1/)
  assert.equal(gmail.calls.length, 0)
  await h.stop()
})

test('pasting the client file: kept in this project\'s storage (it survives a reinstall), never in a post', async () => {
  const { ctx, h } = boot()
  await ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  const st = ctx.lastState()
  assert.equal(st.auth.client.source, 'pasted')
  assert.match(st.notice.text, /Client saved .*Next: Sign in with Google/)
  assert.deepEqual(await ctx.storage.get('client'), { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET })
  assert.ok(!(await ctx.secrets.keys()).some((k) => k.startsWith('client:')))
  assert.ok(!everythingSaid(ctx).includes(CLIENT_SECRET))
  await h.stop()
})

test('a bad client file is refused with a reason by the paste box; nothing is stored', async () => {
  const { ctx, h } = boot()
  await ctx.sendPanel({ type: 'client', text: JSON.stringify(fixture('client-web.json')) })
  assert.match(ctx.lastState().clientError, /Web application.*Desktop app/)
  await ctx.sendPanel({ type: 'client', text: 'not json' })
  assert.match(ctx.lastState().clientError, /not JSON/)
  assert.equal((await ctx.secrets.keys()).length, 0)
  assert.equal(ctx.lastState().auth.client, null)
  await h.stop()
})

test('sign in: the Google auth URL with offline access and consent, gmail.modify only, the refresh token per project and client', async () => {
  const { ctx, h, oauth } = await signedIn()
  assert.equal(oauth.authorizes.length, 1)
  const spec = oauth.authorizes[0]
  assert.equal(spec.authUrl, 'https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent')
  assert.equal(spec.tokenUrl, 'https://oauth2.googleapis.com/token')
  assert.deepEqual(spec.scopes, ['https://www.googleapis.com/auth/gmail.modify'])
  assert.equal(spec.clientId, CLIENT_ID)
  assert.equal(spec.clientSecret, CLIENT_SECRET)
  const pk = await ctx.storage.get('projectKey')
  assert.match(pk, /^[a-f0-9]{12}$/)
  assert.equal(await ctx.secrets.get(refreshKey(pk, CLIENT_ID)), '1//refresh-1')
  assert.match(refreshKey(pk, CLIENT_ID), /^refresh:[a-f0-9]{12}:[a-f0-9]{12}$/)
  const st = ctx.lastState()
  assert.equal(st.auth.signedIn, true)
  assert.equal(st.account, ME)
  assert.match(st.notice.text, /Signed in as me@example\.com/)
  await h.stop()
})

test('the first poll fills the lanes: Unread without chat copies, Alerts grouped, Read; only shown rows go to triage', async () => {
  const triage = fakeTriage()
  const { ctx, h } = await signedIn({ triage })
  const st = ctx.lastState()
  assert.deepEqual(st.lanes.map((l) => l.id), ['unread', 'alerts', 'read'])
  assert.deepEqual(lane(st, 'unread').rows.map((r) => r.id).sort(), [T.t1, T.t2].sort())
  const alerts = lane(st, 'alerts').rows
  assert.deepEqual(alerts.map((r) => r.id).sort(), ['alert:HighCPU', T.a3].sort())
  const g = alerts.find((r) => r.kind === 'alert')
  assert.equal(g.count, 3)
  assert.equal(g.resolved, true, 'the newest message of the name (node2) is RESOLVED (design: newest decides)')
  assert.equal(g.firing, 2)
  assert.deepEqual(lane(st, 'read').rows.map((r) => r.id), [T.t3])
  // The row facts: the newest unread message of others speaks for the thread.
  const t1 = lane(st, 'unread').rows.find((r) => r.id === T.t1)
  assert.equal(t1.from, 'Ann Smith')
  assert.equal(t1.subject, 'Re: Q4 budget')
  assert.match(t1.snippet, /Also "the logo" for the deck, it's attached/)
  assert.equal(t1.unread, true)
  assert.equal(t1.count, 3)
  // Triage: source gmail, one call with every shown row, the alert group hinted noise.
  assert.equal(triage.calls.length, 1)
  assert.equal(triage.calls[0].source, 'gmail')
  assert.deepEqual(triage.calls[0].items.map((i) => i.id).sort(), [T.t1, T.t2, T.t3, T.a3, 'alert:HighCPU'].sort())
  assert.deepEqual(triage.calls[0].items.find((i) => i.id === 'alert:HighCPU').hint, { priority: 'noise' })
  // Badge: unread real mail only.
  assert.equal(ctx.badges[ctx.badges.length - 1], 2)
  // The title bar: last poll and the address, refresh enabled.
  const head = ctx.headers[ctx.headers.length - 1]
  assert.match(head.meta, /just now · me@example\.com/)
  assert.equal(head.actions[0].disabled, false)
  await h.stop()
})

test('Grafana: a name whose newest message is RESOLVED shows as resolved', async () => {
  const threads = { [T.a2]: fixture('thread-a2.json') }
  const { ctx, h } = await signedIn({ gmail: { threads, lists: { unread: [], alerts: [T.a2], read: [] } } })
  const g = lane(ctx.lastState(), 'alerts').rows[0]
  assert.equal(g.kind, 'alert')
  assert.equal(g.resolved, true)
  assert.equal(g.subject, 'HighCPU: node2')
  await h.stop()
})

test('the token goes only to gmail.googleapis.com, with no redirect followed', async () => {
  const { gmail, h } = await signedIn()
  assert.ok(gmail.calls.length > 5)
  assert.ok(gmail.calls.every((c) => c.url.startsWith(API + '/gmail/v1/users/me/')))
  assert.ok(gmail.calls.every((c) => c.redirect === 'manual'))
  assert.ok(gmail.calls.every((c) => /^Bearer ya29\./.test(c.auth)))
  await h.stop()
})

test('a second poll with no history change makes one cheap call and classifies nothing', async () => {
  const triage = fakeTriage()
  const { gmail, h } = await signedIn({ triage })
  const before = gmail.calls.length
  await h.pollNow('schedule')
  const after = gmail.calls.slice(before)
  assert.deepEqual(after.map((c) => c.path), ['/gmail/v1/users/me/history'])
  await h.S.classifying
  assert.equal(triage.calls.length, 1)
  await h.stop()
})

test('a history change runs the searches; only threads whose historyId moved are read again', async () => {
  const { gmail, h, ctx } = await signedIn()
  gmail.state.historyId = '1050'
  gmail.threads[T.t2] = { ...gmail.threads[T.t2], historyId: '1049' }
  const before = gmail.calls.length
  await h.pollNow('schedule')
  const after = gmail.calls.slice(before).map((c) => c.path)
  assert.equal(after.filter((p) => p === '/gmail/v1/users/me/threads').length, 3)
  assert.deepEqual(after.filter((p) => p.startsWith('/gmail/v1/users/me/threads/')), [`/gmail/v1/users/me/threads/${T.t2}`])
  assert.equal(h.S.cache.historyId, '1050')
  assert.ok(lane(ctx.lastState(), 'unread'))
  await h.stop()
})

test('a history id too old (404) means a full refresh, not an error', async () => {
  const fail = {}
  const { gmail, h, ctx } = await signedIn({ gmail: { fail } })
  fail.history = 404
  const before = gmail.calls.length
  await h.pollNow('schedule')
  const after = gmail.calls.slice(before).map((c) => c.path)
  assert.equal(after.filter((p) => p === '/gmail/v1/users/me/threads').length, 3, 'the searches ran')
  assert.equal(ctx.lastState().error, null)
  await h.stop()
})

test('the Refresh button in the title bar forces the searches', async () => {
  const { gmail, h, ctx } = await signedIn()
  const before = gmail.calls.length
  await ctx.clickAction('refresh')
  await h.S.polling
  const after = gmail.calls.slice(before).map((c) => c.path)
  assert.ok(!after.includes('/gmail/v1/users/me/history'))
  assert.equal(after.filter((p) => p === '/gmail/v1/users/me/threads').length, 3)
  await h.stop()
})

test('an expired sign-in (invalid_grant) signs out, deletes the refresh token and says why, naming the 7-day Testing expiry', async () => {
  const b = await signedIn()
  const pk = await b.ctx.storage.get('projectKey')
  b.oauth.invalidGrant = true
  b.h.auth.invalidate()
  b.gmail.state.historyId = '1100'
  await b.h.pollNow('schedule')
  const st = b.ctx.lastState()
  assert.equal(st.auth.signedIn, false)
  assert.match(st.auth.signedOutReason, /invalid_grant/)
  assert.match(st.auth.signedOutReason, /7 days/)
  assert.match(st.auth.signedOutReason, /In production/)
  assert.equal(st.lanes.length, 0)
  assert.equal(await b.ctx.secrets.get(refreshKey(pk, CLIENT_ID)), null)
  assert.match((await b.ctx.runCli(['status'])).stdout, /7 days/)
  const r = await b.ctx.runCli(['list'])
  assert.equal(r.code, 1)
  assert.match(r.stderr, /Sign in again/)
  await b.h.stop()
})

test('a 401 from Gmail refreshes the access token once and retries', async () => {
  const b = await signedIn()
  b.reg.valid.clear() // every token Gmail knew is dead; the refresh hands out a new one
  b.gmail.state.historyId = '1100'
  await b.h.pollNow('schedule')
  assert.equal(b.ctx.lastState().error, null)
  assert.equal(b.oauth.refreshes.length, 1)
  assert.equal(b.oauth.refreshes[0].refreshToken, '1//refresh-1')
  await b.h.stop()
})

test('the access token is refreshed shortly before it expires, not after', async () => {
  const b = await signedIn()
  b.tick(3600000 - 30000) // 30 s left: inside the one-minute margin
  await b.h.pollNow('schedule')
  assert.equal(b.oauth.refreshes.length, 1)
  await b.h.stop()
})

test('after a restart the stored refresh token signs in without the browser', async () => {
  const dataDir = tmpDir()
  const a = await signedIn({ dataDir })
  await a.h.stop()
  const b = boot({ dataDir, storage: a.ctx.storage, secrets: a.ctx.secrets })
  b.reg.valid = a.reg.valid
  await b.h.ready
  await b.ctx.sendPanel({ type: 'hello' })
  assert.equal(b.ctx.lastState().auth.signedIn, true)
  assert.equal(b.ctx.lastState().account, ME, 'the cached account and lanes are back at once')
  assert.ok(lane(b.ctx.lastState(), 'unread').rows.length)
  await b.h.pollNow('start')
  assert.equal(b.oauth.authorizes.length, 0)
  assert.equal(b.oauth.refreshes.length, 1)
  await b.h.stop()
})

test('sign out deletes the stored sign-in and empties the lanes', async () => {
  const b = await signedIn()
  const pk = await b.ctx.storage.get('projectKey')
  await b.ctx.sendPanel({ type: 'signOut' })
  assert.equal(await b.ctx.secrets.get(refreshKey(pk, CLIENT_ID)), null)
  const st = b.ctx.lastState()
  assert.equal(st.auth.signedIn, false)
  assert.equal(st.lanes.length, 0)
  assert.equal(st.account, '')
  assert.equal((await b.ctx.storage.get('client')).clientId, CLIENT_ID, 'the client stays')
  await b.h.stop()
})

test('changing the clientId in the settings signs out (the old refresh token is deleted)', async () => {
  const b = boot({ project: { ...SETTINGS_CLIENT } })
  await b.h.ready
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  const pk = await b.ctx.storage.get('projectKey')
  assert.equal(b.oauth.authorizes[0].clientId, SETTINGS_CLIENT.clientId)
  assert.ok(await b.ctx.secrets.get(refreshKey(pk, SETTINGS_CLIENT.clientId)))
  await b.ctx.changeSettings({ clientId: '999999999999-other.apps.googleusercontent.com', clientSecret: 'GOCSPX-other' })
  assert.equal(await b.ctx.secrets.get(refreshKey(pk, SETTINGS_CLIENT.clientId)), null)
  assert.equal(b.ctx.lastState().auth.signedIn, false)
  assert.equal(b.ctx.lastState().auth.client.source, 'settings')
  await b.h.stop()
})

test('a pasted client wins over the settings fields until it is removed', async () => {
  const b = boot({ project: { ...SETTINGS_CLIENT } })
  await b.h.ready
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  assert.equal(b.ctx.lastState().auth.client.source, 'pasted')
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.oauth.authorizes.length)
  assert.equal(b.oauth.authorizes[0].clientId, CLIENT_ID)
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  await b.ctx.sendPanel({ type: 'removeClient' })
  const st = b.ctx.lastState()
  assert.equal(st.auth.client.source, 'settings')
  assert.equal(st.auth.signedIn, false, 'another client: signed out')
  assert.equal(await b.ctx.storage.get('client'), undefined)
  await b.h.stop()
})

test('a client secret only in the settings, without its id, is reported missing', async () => {
  const b = boot({ project: { clientSecret: 'GOCSPX-x' } })
  await b.h.ready
  await b.ctx.sendPanel({ type: 'hello' })
  assert.deepEqual(b.ctx.lastState().auth.settingsMissing, ['clientId'])
  assert.equal(b.ctx.lastState().auth.client, null)
  await b.h.stop()
})

test('a locked keyring: the client paste works (storage); a sign-in lasts only the session and says that', async () => {
  const b = boot()
  await b.h.ready
  b.ctx.secrets.failSet = 'cannot store secrets: no Secret Service on the session bus'
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  assert.equal(b.ctx.lastState().clientError, null)
  b.ctx.secrets.failSet = 'cannot store secrets: locked'
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  await until(() => b.ctx.lastState().notice && /until the app closes/.test(b.ctx.lastState().notice.text))
  assert.equal(b.ctx.lastState().auth.sessionOnly, true)
  await b.h.stop()
})

test('a sign-in the browser does not finish: the reason as a notice, still signed out', async () => {
  const b = boot()
  await b.h.ready
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  b.oauth.authorizeError = 'sign-in timed out (no answer from the browser within 5 minutes)'
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.ctx.lastState().notice && b.ctx.lastState().notice.kind === 'error')
  assert.match(b.ctx.lastState().notice.text, /timed out/)
  assert.equal(b.ctx.lastState().auth.signedIn, false)
  await b.h.stop()
})

test('ccc gmail login only starts the sign-in and returns at once; a second one starts over', async () => {
  const b = boot()
  await b.h.ready
  assert.match((await b.ctx.runCli(['login'])).stderr, /No OAuth client yet/)
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  let open
  b.oauth.gate = new Promise((r) => (open = r))
  const r = await b.ctx.runCli(['login'])
  assert.equal(r.code, 0)
  assert.match(r.stdout, /browser opens the Google sign-in/)
  assert.match((await b.ctx.runCli(['login'])).stdout, /Started over/)
  assert.match((await b.ctx.runCli(['status'])).stdout, /waiting for the browser/)
  open()
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  assert.match((await b.ctx.runCli(['status'])).stdout, /account +me@example\.com/)
  await b.h.stop()
})

test('ccc gmail client <file> reads the client file from the caller\'s folder', async () => {
  const b = boot()
  await b.h.ready
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'client.json'), CLIENT_FILE)
  const r = await b.ctx.runCli(['client', 'client.json'], dir)
  assert.equal(r.code, 0)
  assert.match(r.stdout, /Client saved \(123456789012…\)\. Next: ccc gmail login/)
  assert.ok(!r.stdout.includes(CLIENT_SECRET))
  assert.match((await b.ctx.runCli(['client', 'missing.json'], dir)).stderr, /cannot read/)
  await b.h.stop()
})

test('no token or secret ever reaches a panel post, a header, a log line or the CLI output', async () => {
  const b = await signedIn({ reviewer: { annotate: async () => ({ opened: true }) } })
  await b.ctx.sendPanel({ type: 'open', id: T.t1 })
  const outs = []
  for (const argv of [['status'], ['list'], ['show', T.t1], ['refresh'], ['help']]) outs.push(await b.ctx.runCli(argv))
  b.oauth.invalidGrant = true
  b.h.auth.invalidate()
  b.gmail.state.historyId = '1300'
  await b.h.pollNow('schedule')
  outs.push(await b.ctx.runCli(['status']))
  const all = everythingSaid(b.ctx) + JSON.stringify(outs)
  for (const secret of [CLIENT_SECRET, '1//refresh', 'ya29.']) assert.ok(!all.includes(secret), `leaked ${secret}`)
  await b.h.stop()
})

test('triage off: unsorted, the panel says so, nothing is classified', async () => {
  const { ctx, h } = await signedIn({ triage: null })
  const st = ctx.lastState()
  assert.equal(st.triage.on, false)
  assert.ok(st.lanes.flatMap((l) => l.rows).every((r) => r.verdict === null))
  assert.match((await ctx.runCli(['status'])).stdout, /triage +off: install and enable Jev triage/)
  await h.stop()
})

test('a triage change event classifies those ids again, other sources are ignored', async () => {
  const triage = fakeTriage()
  const { ctx, h } = await signedIn({ triage })
  ctx.handles.triage.listeners.change[0]({ source: 'gmail', ids: [T.t2] })
  ctx.handles.triage.listeners.change[0]({ source: 'jira', ids: [T.t1] })
  await h.S.classifying
  assert.equal(triage.calls.length, 2)
  assert.deepEqual(triage.calls[1].items.map((i) => i.id), [T.t2])
  ctx.handles.triage.listeners.change[0]({ source: 'gmail', ids: null })
  await h.S.classifying
  assert.equal(triage.calls[2].items.length, 5)
  await h.stop()
})

test('the verdict chooser stores an override and the row shows it; Undo clears it', async () => {
  const triage = fakeTriage()
  const { ctx, h } = await signedIn({ triage })
  await ctx.sendPanel({ type: 'wrong', id: T.t2, priority: 'urgent' })
  let row = lane(ctx.lastState(), 'unread').rows[0]
  assert.deepEqual(triage.overrides[T.t2], { priority: 'urgent' })
  assert.equal(row.id, T.t2, 'urgent sorts first')
  assert.equal(row.verdict.by, 'override')
  assert.match(ctx.lastState().notice.text, /Jev triage panel/)
  await ctx.sendPanel({ type: 'undoWrong', id: T.t2 })
  row = lane(ctx.lastState(), 'unread').rows.find((r) => r.id === T.t2)
  assert.equal(row.verdict.by, 'jev')
  await ctx.sendPanel({ type: 'wrong', id: T.t2, priority: 'whatever' })
  assert.equal(triage.overrides[T.t2], undefined)
  await h.stop()
})

test('Open: the mail window, a perView overlay asked for before the thread is read, then filled for each copy', async () => {
  const { ctx, h, gmail } = await signedIn({ project: { alertSenders: ['alerts@example.com'], markReadOnOpen: false }, gmail: { attachments: { '18f0a1b2c3d4e503': picture('png', 300) } } })
  const reads = () => gmail.calls.filter((x) => /\/threads\//.test(x.path)).length
  const before = reads()
  const start = ctx.overlay.start
  let readsAtStart = -1
  ctx.overlay.start = (spec) => ((readsAtStart = reads() - before), start(spec))
  const o = await openWindow(ctx, T.t1, OWNER)
  assert.equal(readsAtStart, 0, 'the window was asked for before the thread was read')
  assert.equal(o.spec.kind, 'html')
  assert.equal(o.spec.file, 'panels/thread.html')
  assert.equal(o.spec.size, 'large')
  // The header names the source; the subject is the page's heading.
  assert.equal(o.spec.title, '✉ Gmail')
  assert.deepEqual(o.spec.notes, { key: `gmail:${T.t1}` })
  assert.deepEqual(o.spec.buttons, [
    { id: 'ask', label: '✦ Ask' },
    { id: 'open-gmail', label: 'Open in Gmail', icon: 'open-external', slot: 'icon' },
    { id: 'more', label: 'More: view and pictures', icon: 'icons/more.svg', slot: 'icon' },
  ])
  assert.deepEqual(o.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t1 } })
  const v = kitView(o, 'c-owner')
  assert.equal(v.init.access, 'owner')
  const s = v.state
  assert.equal(s.key, `gmail:${T.t1}`)
  // The newest message's own subject, "Re:" kept.
  assert.equal(s.title, 'Re: Q4 budget')
  assert.match(s.html, /^<h1>Re: Q4 budget<\/h1>/)
  assert.equal(s.assets.length, 1)
  assert.match(s.assets[0].dataUrl, /^data:image\/png;base64,/)
  assert.ok(s.html.includes(`<img data-asset="${s.assets[0].id}" alt="Acme logo"`))
  assert.ok(!/<script|onclick|javascript:|track\.example/i.test(s.html))
  // Quoted history folds under "··· quoted text"; an attachment is a 📎 chip with its size; the account is "you" / "You".
  assert.match(s.html, /<details><summary>··· quoted text<\/summary>/)
  assert.match(s.html, /<a href="https:\/\/acme\.com\/deck">the deck<\/a>/)
  assert.match(s.html, /<li>📎 Q4\.pdf <span class="muted">178 KB<\/span><\/li>/)
  assert.match(s.html, /<span class="mail-name">You<\/span>/)
  assert.match(s.html, /data-part="recipients">to you, \+1 cc</)
  // The details: the shown message's sender with its address, plain text, no Unread among the labels.
  assert.match(s.aside, /^<dl class="facts"><dt>From<\/dt><dd>Ann Smith &lt;ann@acme\.com&gt;<\/dd><dt>To<\/dt><dd>you<\/dd>/)
  assert.doesNotMatch(s.aside, /Unread|Started|Open in Gmail|class="person"|lozenge|Sent/)
  assert.match(s.aside, /<dt>Labels<\/dt><dd>Inbox · Important · Finance<\/dd>/)
  assert.match(s.aside, /<dt>Thread<\/dt><dd>3 messages<\/dd>/)
  assert.match(s.aside, /<dl class="facts">/)
  assert.match(s.aside, /Finance/, 'a user label by its name')
  assert.equal(s.start, 'end', 'a thread of several mails opens at its newest')
  assert.equal(s.unread, true, 'the sender line shows Unread')
  // Open in Gmail (the header's ↗): the thread's link, in the clicking view's browser.
  o.click('open-gmail', OWNER)
  await until(() => ctx.external.length === 1)
  assert.equal(ctx.external[0], `https://mail.google.com/mail/?authuser=me%40example.com#all/${T.t1}`)
  assert.deepEqual(ctx.externalOpts[0], { view: 'desktop' })
  // markReadOnOpen off: opening changes nothing in Gmail.
  await h.writesIdle()
  assert.ok(gmail.calls.every((x) => x.method === 'GET' && !/modify|batchModify|trash|send/.test(x.path)))
  assert.equal(lane(ctx.lastState(), 'unread').rows.some((r) => r.id === T.t1), true)
  await h.stop()
})

test('Ask and ⋯ reach only the clicking view\'s copies; a read view or an unknown caller opens nothing', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t1, OWNER, WRITER, READER)
  const kitOnly = (copy) => o.sent(copy).filter((m) => m.type === 'cc-kit.drawer' || m.type === 'menu')
  // A header click carries the view and its access, never a copy.
  o.click('ask', { view: 'desktop', access: 'owner' })
  o.click('more', { view: 'web:3', access: 'write', person: 'Bob' })
  // Core gives a read view no header buttons; a click claiming one, or with no caller, is refused anyway.
  o.click('ask', { view: 'web:2', access: 'read', person: 'Ann' })
  o.click('more', { view: 'web:2', access: 'read', person: 'Ann' })
  o.click('ask', undefined)
  o.click('more', { access: 'owner' })
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(kitOnly('c-owner'), [{ type: 'cc-kit.drawer', toggle: true }])
  assert.deepEqual(kitOnly('c-write'), [{ type: 'menu' }])
  assert.deepEqual(kitOnly('c-read'), [])
  await h.stop()
})

test('Open an alert group: one window with its newest mail (no earlier alert of its thread, its own subject), a search link in Gmail; Discuss gets every thread', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, 'alert:HighCPU', OWNER)
  assert.equal(o.spec.title, '▲ Gmail · alert group')
  assert.match(o.spec.notes.key, /^gmail:alert:[a-f0-9]{16}$/)
  const s = kitView(o, 'c-owner').state
  assert.equal(s.key, o.spec.notes.key)
  // The newest message of the group and its thread.
  const all = [fixture('thread-a1.json'), fixture('thread-a2.json')].flatMap((t) => t.messages)
  const newest = all.reduce((a, m) => (Number(m.internalDate) > Number(a.internalDate) ? m : a))
  const subject = newest.payload.headers.find((x) => x.name === 'Subject').value
  const ofThread = all.filter((m) => m.threadId === newest.threadId).length
  assert.ok(ofThread < all.length, 'the group has another thread')
  assert.ok(ofThread > 1, 'the newest thread has an earlier alert too')
  assert.equal(s.title, subject)
  assert.ok(s.html.startsWith(`<h1>${subject.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</h1>`))
  // One mail: Gmail threads alerts of one name together, but the window shows the newest alone.
  assert.equal((s.html.match(/class="mail-msg"/g) || []).length, 1)
  assert.doesNotMatch(s.html, /threads of this alert/)
  const discuss = await o.discuss()
  assert.match(discuss.text, /node1/)
  assert.match(discuss.text, /node2/)
  o.click('open-gmail', OWNER)
  await until(() => ctx.external.length === 1)
  assert.match(ctx.external[0], /#search\/from%3Aalerts%40example\.com%20subject%3A%22HighCPU%22$/)
  await h.stop()
})

test('the window: a link opens only when it is in the mail, in the clicking view; a second open focuses it', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t1, OWNER, READER)
  for (const url of ['https://acme.com/deck', 'file:///etc/passwd', 'https://evil.example/not-in-the-mail', 'javascript:alert(1)']) o.send({ type: 'cc-kit.link', url }, OWNER)
  o.send({ type: 'cc-kit.link', url: 'https://acme.com/deck' }, READER)
  await until(() => ctx.external.length === 2)
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(ctx.external, ['https://acme.com/deck', 'https://acme.com/deck'])
  assert.deepEqual(ctx.externalOpts, [{ view: 'desktop' }, { view: 'web:2' }])
  // The same row again: its window comes to the front, no second overlay.
  await ctx.sendPanel({ type: 'open', id: T.t1 })
  assert.equal(ctx.overlays.length, 1)
  assert.equal(o.focused, 1)
  // Closed (Esc): the next open starts a new window.
  o.close()
  await new Promise((r) => setTimeout(r, 0))
  await ctx.sendPanel({ type: 'open', id: T.t1 })
  assert.equal(ctx.overlays.length, 2)
  await h.stop()
})

test('Discuss and Ask on the window: the mail as text; Ask refused for a read guest and a copy with no access', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t1, OWNER)
  assert.match(o.discuss(OWNER).text, /^About the mail "Q4 budget" from Ann Smith/)
  assert.match(o.ask(OWNER).text, /Q4 budget/)
  assert.match(o.ask(WRITER).text, /Q4 budget/)
  assert.equal(o.ask(READER), null)
  assert.equal(o.ask(undefined), null)
  assert.equal(o.ask({ view: 'web:9', copy: 'x' }), null)
  await h.stop()
})

test('a read that fails: the window\'s error page with Try again (the owner\'s); Try again fills it', async () => {
  const fail = { [`thread:${T.t1}`]: 500 }
  const { ctx, h } = await signedIn({ gmail: { fail } })
  const o = await openWindow(ctx, T.t1, OWNER, READER)
  const owner = kitView(o, 'c-owner')
  assert.equal(owner.phase, 'failed')
  assert.match(owner.failed.message, /^Could not load this mail: /)
  assert.equal(owner.failed.retry, true)
  assert.equal(kitView(o, 'c-read').failed.message, 'This mail could not be loaded.', 'a guest gets no host detail')
  assert.match(ctx.lastState().notice.text, /Could not open the mail/)
  delete fail[`thread:${T.t1}`]
  o.send({ type: 'cc-kit.retry' }, READER)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(kitView(o, 'c-owner').phase, 'failed', 'a guest\'s Try again is not run')
  o.send({ type: 'cc-kit.retry' }, OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  assert.equal(kitView(o, 'c-owner').state.title, 'Re: Q4 budget')
  await h.stop()
})

test('on an old app the page opens and Discuss works', async () => {
  // 0.27.0 (copies, but no notes, Ask or announcements): the window opens for each copy and Discuss answers.
  const a = await signedIn({ oldApp: true })
  const o = await openWindow(a.ctx, T.t1, OWNER)
  assert.equal(kitView(o, 'c-owner').state.title, 'Re: Q4 budget')
  assert.equal(o.ask, undefined, 'no onAsk on that handle, nothing registered')
  assert.match(o.discuss(OWNER).text, /^About the mail "Q4 budget" from Ann Smith/)
  assert.match((await a.ctx.runCli(['status'])).stdout, /without notes and Ask \(they need cc-cockpit 0\.28\.0\)/)
  await a.h.stop()
  // An app before overlays in every view (no onConnect, no `from`): the kit's holder mode, one page with read
  // access (fail closed). It is greeted when it says hello, gets the mail, and Discuss works.
  const b = await signedIn({ noPerView: true })
  await b.ctx.sendPanel({ type: 'open', id: T.t1 })
  const h = b.ctx.overlays[0]
  h.send({ type: 'cc-kit.hello' })
  await until(() => kitView(h, undefined).phase === 'ready')
  const v = kitView(h, undefined)
  assert.equal(v.init.access, 'read')
  assert.equal(v.state.title, 'Re: Q4 budget')
  assert.match(h.discuss().text, /^About the mail "Q4 budget" from Ann Smith/)
  // Read access: no chip action, no Show images, no Always show, the switch not kept; a click is refused.
  assert.equal(v.state.keepView, false)
  h.send({ type: 'view', view: 'reader' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(await b.ctx.appStorage.get('viewBySender'), undefined)
  await b.h.stop()
})

test('the app refusing the window: the open is refused with its reason, the thread is read once at most', async () => {
  const { ctx, h } = await signedIn({ overlayRefuse: 'overlay: at most 3 open' })
  await ctx.sendPanel({ type: 'open', id: T.t1 })
  assert.match(ctx.lastState().notice.text, /at most 3 open/)
  assert.equal(ctx.overlays.length, 1)
  await h.stop()
})

test('↗ opens the thread in Gmail with ctx.openExternal; a refusal shows the address instead', async () => {
  const { ctx, h } = await signedIn()
  await ctx.sendPanel({ type: 'browser', id: T.t1 })
  assert.deepEqual(ctx.external, [`https://mail.google.com/mail/?authuser=me%40example.com#all/${T.t1}`])
  ctx.externalError = 'at most 3 per 10 s'
  await ctx.sendPanel({ type: 'browser', id: T.t2 })
  assert.match(ctx.lastState().notice.text, new RegExp(`Could not open the browser.*#all/${T.t2}`))
  await h.stop()
})

test('Discuss: the active tab gets the prompt; with several tabs and none active the person picks', async () => {
  const { ctx, h } = await signedIn({ sessions: [tab('a', 'waiting'), tab('b', 'waiting')] })
  await ctx.sendPanel({ type: 'discuss', id: T.t1 })
  const st = ctx.lastState()
  assert.equal(st.choose.id, T.t1)
  assert.equal(st.choose.tabs.length, 2)
  await ctx.sendPanel({ type: 'discuss', id: T.t1, tabId: 'b' })
  assert.equal(ctx.sent.length, 1)
  assert.equal(ctx.sent[0].tabId, 'b')
  assert.match(ctx.sent[0].text, /^About the mail "Q4 budget" from Ann Smith\n/)
  assert.match(ctx.sent[0].text, /Can you send the Q4 numbers by Friday\?/)
  assert.match(ctx.lastState().notice.text, /Sent "Re: Q4 budget" to "b"/)
  await h.stop()
})

test('panel ids are checked: a path or a query in an id never reaches Gmail', async () => {
  const { ctx, h, gmail } = await signedIn()
  const before = gmail.calls.length
  for (const id of ['../profile', 'x?y=1', '', 'a/b', 'alert:\nx']) await ctx.sendPanel({ type: 'open', id })
  assert.equal(gmail.calls.length, before)
  await h.stop()
})

test('Show all and the collapsed lanes are kept in storage', async () => {
  const { ctx, h } = await signedIn({ project: { alertSenders: ['alerts@example.com'], rowsPerLane: 1 } })
  let u = lane(ctx.lastState(), 'unread')
  assert.equal(u.rows.length, 1)
  assert.equal(u.total, 2)
  await ctx.sendPanel({ type: 'expand', lane: 'unread' })
  u = lane(ctx.lastState(), 'unread')
  assert.equal(u.rows.length, 2)
  await ctx.sendPanel({ type: 'toggle', lane: 'read' })
  assert.equal(lane(ctx.lastState(), 'read').collapsed, true)
  assert.deepEqual(await ctx.storage.get('ui'), { collapsed: { read: true }, expanded: { unread: true } })
  await ctx.sendPanel({ type: 'toggle', lane: '__proto__' })
  assert.deepEqual(await ctx.storage.get('ui'), { collapsed: { read: true }, expanded: { unread: true } })
  await h.stop()
})

test('lanes off are not searched; no alert senders means no Alerts lane', async () => {
  const { ctx, h, gmail } = await signedIn({ project: { lanes: { unread: true, alerts: true, read: false } } })
  assert.deepEqual(ctx.lastState().lanes.map((l) => l.id), ['unread'])
  const qs = gmail.calls.filter((c) => c.q).map((c) => c.q)
  assert.equal(qs.length, 1)
  assert.match(qs[0], /^is:unread -in:spam -in:trash newer_than:14d$/)
  await h.stop()
})

test('ccc gmail list, show and refresh', async () => {
  const { ctx, h } = await signedIn()
  const list = await ctx.runCli(['list'])
  assert.match(list.stdout, /^Unread \(2\)/m)
  assert.match(list.stdout, new RegExp(`\\* [A.] ${T.t1}`))
  assert.match(list.stdout, /alert:HighCPU +HighCPU: node1/)
  assert.match((await ctx.runCli(['list', 'nope'])).stderr, /unknown lane/)
  const show = await ctx.runCli(['show', T.t3])
  assert.match(show.stdout, /^Lunch\?/)
  assert.match(show.stdout, /Café at noon\? See https:\/\/example\.org\/menu\./, 'latin-1 decoded')
  const alert = await ctx.runCli(['show', 'alert:HighCPU'])
  assert.match(alert.stdout, /2 threads of this alert/)
  assert.equal((await ctx.runCli(['show', '../x'])).code, 2)
  const r = await ctx.runCli(['refresh'])
  assert.match(r.stdout, /Unread 2 · Alerts 2 \(2 unread\) · Read 1/)
  await h.stop()
})

test('a failed Read search keeps its last list and says so; a failed Unread search fails the poll', async () => {
  const fail = {}
  const b = await signedIn({ gmail: { fail } })
  // A 400, not a 5xx: Gmail being busy fails the whole poll (and backs off) instead.
  fail['list:read'] = 400
  b.gmail.state.historyId = '1400'
  await b.h.pollNow('schedule')
  let st = b.ctx.lastState()
  assert.deepEqual(lane(st, 'read').rows.map((r) => r.id), [T.t3], 'the last list stays')
  assert.ok(st.laneErrors && st.laneErrors.read, 'the lane says it is stale')
  delete fail['list:read']
  fail['list:unread'] = 400
  b.gmail.state.historyId = '1401'
  await b.h.pollNow('schedule')
  st = b.ctx.lastState()
  assert.ok(st.error)
  assert.ok(lane(st, 'unread').rows.length, 'the old lanes stay on screen')
  await b.h.stop()
})

test('a thread that cannot be read is left out with a log line; the rest show', async () => {
  const b = await signedIn({ gmail: { fail: { [`thread:${T.t2}`]: 500 } } })
  const st = b.ctx.lastState()
  assert.deepEqual(lane(st, 'unread').rows.map((r) => r.id), [T.t1])
  assert.ok(b.ctx.logs.some(([lvl, l]) => lvl === 'warn' && l.includes(`reading thread ${T.t2} failed`)))
  assert.match(st.error, /polls less often|Gmail had a problem/)
  await b.h.stop()
})

test('Gmail busy (429): the schedule backs off, doubling up to 30 min, and comes back after a good poll', async () => {
  const fail = {}
  const b = await signedIn({ project: { alertSenders: ['alerts@example.com'], pollMinutes: 10 }, gmail: { fail } })
  assert.equal(b.ctx.schedules[b.ctx.schedules.length - 1].seconds, 600)
  fail.history = 429
  await b.h.pollNow('schedule')
  assert.match(b.ctx.lastState().error, /rate limiting.*every 20 min/)
  assert.equal(b.ctx.schedules[b.ctx.schedules.length - 1].seconds, 1200)
  await b.h.pollNow('schedule')
  await b.h.pollNow('schedule')
  assert.equal(b.ctx.schedules[b.ctx.schedules.length - 1].seconds, 1800)
  delete fail.history
  await b.h.pollNow('schedule')
  assert.equal(b.ctx.lastState().error, null)
  assert.equal(b.ctx.schedules[b.ctx.schedules.length - 1].seconds, 600)
  await b.h.stop()
})

test('Gmail gave no read access (403 insufficient scope): the poll says to sign in again with the box ticked', async () => {
  const fail = {}
  const b = await signedIn({ gmail: { fail } })
  fail.history = 403
  await b.h.pollNow('schedule')
  assert.match(b.ctx.lastState().error, /no read access.*ticked/)
  await b.h.stop()
})

test('thread overlays: the window has the inbox-item type; an alert row has the group\'s, none with alert groups off', async () => {
  const { ctx, h } = await signedIn()
  const o1 = await openWindow(ctx, T.t1, OWNER)
  assert.deepEqual(o1.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t1 } })
  assert.match(o1.discuss(OWNER).text, /^About the mail "Q4 budget"/)
  const o2 = await openWindow(ctx, 'alert:HighCPU', OWNER)
  assert.deepEqual(o2.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: 'alert:HighCPU' } })
  // The group's overlay gets its item buttons (Mark read: all its threads) like a thread's.
  const buttons = await ctx.buttonProviders[0].provider({ type: o2.spec.type, title: 't', opener: 'bronos.gmail' })
  assert.deepEqual(buttons.map((b) => b.id), ['markRead'])
  o2.close()
  await new Promise((r) => setTimeout(r, 0))
  await ctx.changeSettings({ alertSenders: ['alerts@example.com'], alertGroupsInInbox: false })
  const o3 = await openWindow(ctx, 'alert:HighCPU', OWNER)
  assert.equal(o3.spec.type, undefined, 'off: an alert row shows several threads and is no feed item')
  await h.stop()
})

test('overlay buttons: only for our own items, labels follow state, run = act', async () => {
  const { ctx, h } = await signedIn()
  assert.equal(ctx.buttonProviders.length, 1)
  assert.equal(ctx.buttonProviders[0].name, 'inbox-item')
  const provider = ctx.buttonProviders[0].provider
  const own = (id, source = 'bronos.gmail') => ({ type: { name: 'inbox-item', data: { source, id } }, title: 't', opener: 'bronos.gmail' })
  assert.deepEqual(await provider(own(T.t1, 'bronos.jira')), [])
  assert.deepEqual(await provider(own('not-a-thread')), [])
  assert.deepEqual(await provider({ type: { name: 'inbox-item', data: null }, title: 't', opener: 'x' }), [])
  const before = await provider(own(T.t1))
  assert.equal(before.length, 1)
  assert.ok(!before.some((b) => b.id === 'open'))
  assert.match(before[0].label, /read/i)
  await before[0].run(own(T.t1))
  await until(() => true)
  const after = await provider(own(T.t1))
  assert.notEqual(after[0].id, before[0].id)
  assert.notEqual(after[0].label, before[0].label)
  await h.stop()
})

test('overlay buttons: only on overlays we opened, whatever the data names', async () => {
  const { ctx, h } = await signedIn()
  const provider = ctx.buttonProviders[0].provider
  // `opener` is the app's record of who opened the overlay: another plugin naming our item (a reviewer too, picked
  // or not: 0.8.0 hands no item to one), a type data claiming to be ours, the CLI or core get no buttons.
  const by = (opener) => ({ type: { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t1, opener: 'bronos.gmail' } }, title: 't', opener })
  for (const foreign of ['evil.plugin', 'bronos.inbox', 'cockpit.reviewer', 'cli', 'core', '', undefined]) {
    assert.deepEqual(await provider(by(foreign)), [], `opener ${foreign}`)
  }
  ctx.services.provider = (name) => (name === 'reviewer' ? 'cockpit.reviewer' : null)
  assert.deepEqual(await provider(by('cockpit.reviewer')), [])
  assert.deepEqual(await provider({ type: by('x').type, title: 't' }), [])
  // Our own mail window does.
  assert.equal((await provider(by('bronos.gmail'))).length, 1)
  await h.stop()
})

test('overlay buttons: a ctx without the member still activates and opens a thread', async () => {
  const { ctx, h } = await signedIn({ noButtons: true })
  assert.equal(ctx.buttonProviders.length, 0)
  await openWindow(ctx, T.t1, OWNER)
  assert.equal(ctx.overlays.length, 1)
  await h.stop()
})

test('overlay buttons: Mark read closes the overlay unless its data says closeOnAction: false; Mark unread never closes', async () => {
  const { ctx, h } = await signedIn()
  const provider = ctx.buttonProviders[0].provider
  const info = (id, extra = {}, opener = 'bronos.gmail') => ({ type: { name: 'inbox-item', data: { source: 'bronos.gmail', id, ...extra } }, title: 't', opener })
  // Off (Inbox asked for the open with its setting off): Mark read stays.
  const [kept] = await provider(info(T.t1, { closeOnAction: false }))
  assert.equal(kept.id, 'markRead')
  assert.equal(await kept.run(info(T.t1, { closeOnAction: false })), undefined)
  // Mark unread: a "look again later" action, never closes (default on included).
  const [unread] = await provider(info(T.t1))
  assert.equal(unread.id, 'markUnread')
  assert.equal(await unread.run(info(T.t1)), undefined)
  // On, the default (no field: an older Inbox, or an open from this panel); junk is not false.
  for (const extra of [{}, { closeOnAction: 'false' }]) {
    const [b] = await provider(info(T.t1, extra))
    assert.equal(b.id, 'markRead')
    assert.deepEqual(await b.run(info(T.t1, extra)), { close: true }, JSON.stringify(extra))
    const [u] = await provider(info(T.t1))
    assert.equal(u.id, 'markUnread')
    assert.equal(await u.run(info(T.t1)), undefined)
  }
  // 0.8.0: the window is ours (no reviewer path any more), so an overlay another plugin opened gets no buttons.
  ctx.services.provider = (name) => (name === 'reviewer' ? 'cockpit.reviewer' : null)
  assert.deepEqual(await provider(info(T.t1, { closeOnAction: false }, 'cockpit.reviewer')), [])
  await h.stop()
})

test('closeOnAction on an older app (0.27.0, and one before overlays in every view): the window carries it, Mark read keeps or closes', async () => {
  for (const app of [{ oldApp: true }, { noPerView: true }]) {
    for (const [opts, closes] of [[{ closeOnAction: false }, false], [undefined, true]]) {
      // A fresh start each: the Mark read below leaves the thread read.
      const b = await signedIn({ ...app, buttons: true })
      const provider = b.ctx.buttonProviders[0].provider
      assert.deepEqual(await b.ctx.provided['inbox-feed'].act(T.t1, 'open', opts), { ok: true })
      await until(() => b.ctx.overlays.length > 0)
      const o = b.ctx.overlays[0]
      const info = { type: o.spec.type, title: 't', opener: 'bronos.gmail' }
      const [markRead] = await provider(info)
      assert.equal(markRead.id, 'markRead', JSON.stringify(app))
      assert.deepEqual(await markRead.run(info), closes ? { close: true } : undefined, JSON.stringify([app, opts]))
      await b.h.writesIdle()
      await b.h.stop()
    }
  }
})

test('overlay buttons: a failed Mark read (a Gmail error) shows in the notice and throws, not silent', async () => {
  const { ctx, h } = await signedIn({ gmail: { fail: { [`modify:${T.t1}`]: 500 } } })
  const provider = ctx.buttonProviders[0].provider
  const info = { type: { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t1 } }, title: 't', opener: 'bronos.gmail' }
  const [button] = await provider(info)
  assert.equal(button.id, 'markRead')
  await assert.rejects(button.run(info), /^Error: gmail: /)
  assert.equal(ctx.lastState().notice.kind, 'error')
  assert.match(ctx.lastState().notice.text, /^gmail: /)
  // Still unread, so the button still offers Mark read.
  assert.equal((await provider(info))[0].id, 'markRead')
  await h.stop()
})

test('the ⋯ menu\'s Open in Gmail: the thread in Gmail, in the clicking view, for owner and write copies only', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t1, OWNER, READER, WRITER)
  o.send({ type: 'openGmail' }, READER)
  o.send({ type: 'openGmail' }, undefined)
  o.send({ type: 'openGmail' }, WRITER)
  await until(() => ctx.external.length === 1)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(ctx.external.length, 1)
  assert.match(ctx.external[0], /^https:\/\/mail\.google\.com\/mail\/.*18f0a1b2c3d4e5f1/)
  assert.deepEqual(ctx.externalOpts[0], { view: WRITER.view })
  await h.stop()
})

test('◉ Mark unread leaves the window open and says so in the view that pressed it; the title is a source label', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t3, OWNER, WRITER)
  assert.equal(o.spec.titleStyle, 'source')
  const buttons = await ctx.buttonProviders[0].provider({ type: o.spec.type, title: 't', opener: 'bronos.gmail' })
  const unread = buttons.find((b) => b.id === 'markUnread')
  assert.equal(await unread.run({ type: o.spec.type, title: 't', opener: 'bronos.gmail' }, WRITER), undefined)
  const notices = (copy) => kitView(o, copy).own.filter((m) => m.type === 'notice')
  await until(() => notices('c-write').length === 1)
  assert.deepEqual(notices('c-write'), [{ type: 'notice', text: 'Marked unread' }])
  assert.deepEqual(notices('c-owner'), [])
  await h.stop()
})

test('the window\'s about (Discuss\'s About line) is the mail\'s subject on one line, at most 200 characters', async () => {
  const { ctx, h } = await signedIn()
  const o = await openWindow(ctx, T.t1, OWNER)
  assert.equal(o.spec.title, '✉ Gmail')
  assert.equal(typeof o.spec.about, 'string')
  assert.ok(o.spec.about.length >= 1 && o.spec.about.length <= 200)
  assert.ok(!/\s{2}|\n/.test(o.spec.about))
  assert.equal(o.spec.about, o.spec.about.trim())
  assert.match(o.spec.about, /Q4 budget|budget/i)
  await h.stop()
})
