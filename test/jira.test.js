'use strict'
// Mail from Jira (0.2.0): which mail is Jira's and about which issue, the triage hints (moved =
// noise, Done = fyi, a mention on my open issue = floor action), the lookup cache, and (0.7.0, D13) the
// mail window announcing the issue key for the Jira plugin's part, or a Linked issue chip on an app
// without parts, all through a fake bronos.jira `jira` service. Without the service the plugin behaves as 0.1.0.
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const J = require('../dist/lib/jira')
const { esc } = require('../dist/lib/entities')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeJiraService, kitView, tokens, fixture, NOW, T, JIRA_SITE, OWNER, WRITER, READER } = require('./fakes')

const CLIENT_FILE = JSON.stringify(fixture('client_secret.json'))
const JIRA = 'Acme Jira <jira@acme.atlassian.net>'
const ID = { moved: '18f0a1b2c3d4e5b1', mention: '18f0a1b2c3d4e5b2', done: '18f0a1b2c3d4e5b3', other: '18f0a1b2c3d4e5b4', link: '18f0a1b2c3d4e5b5', mixed: '18f0a1b2c3d4e5b6' }

let n = 0
/** A format=full message (html body), unread unless said otherwise. */
function msg(threadId, o) {
  const html = o.html || `<p>${esc(o.snippet)}</p>`
  return {
    id: `${threadId.slice(0, 14)}${String(++n).padStart(2, '0')}`,
    threadId,
    labelIds: o.read ? ['INBOX'] : ['UNREAD', 'INBOX'],
    snippet: o.snippet,
    historyId: '900',
    internalDate: String(o.at || NOW - 3600000),
    payload: {
      partId: '',
      mimeType: 'text/html',
      filename: '',
      headers: [
        { name: 'From', value: o.from || JIRA },
        { name: 'To', value: 'Me <me@example.com>' },
        { name: 'Subject', value: o.subject },
      ],
      body: { size: html.length, data: Buffer.from(html).toString('base64url') },
    },
  }
}
const thread = (id, ...msgs) => ({ id, historyId: '1100', messages: msgs })

function jiraThreads() {
  return {
    [ID.moved]: thread(ID.moved, msg(ID.moved, { subject: '[Acme] (ABC-1) Checkout fails', snippet: 'Oleg Example moved a work item from To Do to In Progress' })),
    [ID.mention]: thread(ID.mention, msg(ID.mention, { subject: '[Acme] (ABC-2) Rotate keys', snippet: 'Ann Smith mentioned you on a work item ABC-2 Rotate keys: please check' })),
    [ID.done]: thread(ID.done, msg(ID.done, { subject: '[Acme] (ABC-3) Old bug', snippet: 'Ann Smith mentioned you on a work item ABC-3: looks good now' })),
    [ID.other]: thread(ID.other, msg(ID.other, { subject: '[Acme] (XYZ-9) Not mine', snippet: 'Bob Jones mentioned you on a work item XYZ-9' })),
    [ID.link]: thread(ID.link, msg(ID.link, { subject: 'A comment for you', snippet: 'Ann Smith commented', html: `<p>Ann Smith commented on <a href="${JIRA_SITE}/browse/OPS-7">the issue</a></p>` })),
    [ID.mixed]: thread(
      ID.mixed,
      msg(ID.mixed, { subject: '[Acme] (ABC-1) Checkout fails', snippet: 'Oleg Example moved a work item from To Do to In Progress', at: NOW - 7200000 }),
      msg(ID.mixed, { subject: 'Re: [Acme] (ABC-1) Checkout fails', snippet: 'Can you look at this today?', from: 'Ann Smith <ann@example.com>' }),
    ),
  }
}

const ISSUES = {
  'ABC-1': {},
  'ABC-2': { mine: true, done: false },
  'ABC-3': { status: 'Done', category: 'done', done: true },
  'XYZ-9': { mine: false, assignee: 'Bob Jones' },
  'OPS-7': {},
}

function boot(opts = {}) {
  const reg = tokens()
  const base = Object.fromEntries(Object.entries({ t1: T.t1, t2: T.t2, t3: T.t3, a1: T.a1, a2: T.a2, a3: T.a3, c1: T.c1 }).map(([k, id]) => [id, fixture(`thread-${k}.json`)]))
  const threads = { ...base, ...jiraThreads(), ...(opts.extraThreads || {}) }
  const unread = [T.t1, T.t2, ID.moved, ID.mention, ID.done, ID.other, ID.link, ID.mixed, ...Object.keys(opts.extraThreads || {})]
  const gmail = fakeGmail({ tokens: reg, threads, lists: { unread, alerts: [], read: [T.t3] } })
  const oauth = fakeOAuth(reg)
  const jira = opts.jira === null ? null : opts.jira || fakeJiraService({ issues: ISSUES })
  const triage = fakeTriage()
  const ctx = fakeCtx({ project: {}, oauth, triage, jira, oldApp: opts.oldApp })
  let clock = NOW
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => clock, setTimeout: () => 0, clearTimeout: () => {}, cliWaitMs: 3000, imageWaitMs: 50, jiraLookupWaitMs: opts.lookupWaitMs, overlaySettleMs: 10 })
  return { gmail, ctx, h, jira, triage, tick: (ms) => (clock += ms) }
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function signedIn(opts) {
  const b = boot(opts)
  await b.h.ready
  await b.ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  await b.ctx.sendPanel({ type: 'signIn' })
  await until(() => b.h.S.cache && b.h.S.cache.lastPoll)
  await b.h.S.polling
  await b.h.S.classifying
  return b
}

/** The newest triage item the host sent for each id. */
function lastItems(triage) {
  const out = {}
  for (const c of triage.calls) for (const it of c.items) out[it.id] = it
  return out
}

// ---- lib/jira.js ----

test('keys: the first issue key of the subject, else a link to <site>/browse/KEY', () => {
  assert.equal(J.keyFromSubject('[Acme] (ABC-12) Fix login'), 'ABC-12')
  assert.equal(J.keyFromSubject('Re: OPS_2-7 and ABC-1'), 'OPS_2-7')
  for (const s of ['Re: lunch', 'xABC-1 y', 'ABC-0', 'abc-12', '']) assert.equal(J.keyFromSubject(s), null, s)
  assert.equal(J.keyFromLinks(`see ${JIRA_SITE}/browse/OPS-7?focusedCommentId=1`, JIRA_SITE), 'OPS-7')
  assert.equal(J.keyFromLinks('see https://other.atlassian.net/browse/OPS-7', JIRA_SITE), null)
  assert.equal(J.keyFromLinks(`${JIRA_SITE}/browse/nope ${JIRA_SITE}/browse/ABC-9`, JIRA_SITE), 'ABC-9')
})

test('jiraContext: the service\'s site() only when ready, https and with senders', () => {
  assert.deepEqual(J.jiraContext({ ready: true, site: JIRA_SITE, senders: ['Jira@Acme.atlassian.net'] }), { site: JIRA_SITE, senders: ['jira@acme.atlassian.net'] })
  for (const bad of [null, { ready: false, site: JIRA_SITE, senders: ['a@b.c'] }, { ready: true, site: 'http://x', senders: ['a@b.c'] }, { ready: true, site: JIRA_SITE, senders: [] }, { ready: true, site: `${JIRA_SITE}/path`, senders: ['a@b.c'] }]) assert.equal(J.jiraContext(bad), null)
})

const j = { site: JIRA_SITE, senders: ['jira@acme.atlassian.net'] }
const cm = (o) => ({ address: 'jira@acme.atlassian.net', from: 'Acme Jira', subject: '[Acme] (ABC-2) Rotate keys', snippet: '', unread: true, at: NOW - 1000, ...o })
const rowOf = (...messages) => ({ kind: 'thread', unread: messages.some((m) => m.unread), thread: { messages }, facts: { subject: messages[0].subject, lead: messages[messages.length - 1] } })

test('the hints, rule by rule (the old connector\'s decisions)', () => {
  const open = { done: false, mine: true }
  // 1. only moves: noise, no lookup needed.
  const moved = J.jiraFacts(rowOf(cm({ snippet: 'Ann moved a work item from To Do to Done' })), j, 'me@example.com')
  assert.deepEqual(J.jiraHint(moved, undefined), { hint: { priority: 'noise' }, why: 'moved' })
  // 2. about a Done issue: fyi, even a mention.
  const mention = J.jiraFacts(rowOf(cm({ snippet: 'Ann mentioned you on a work item' })), j, 'me@example.com')
  assert.equal(mention.key, 'ABC-2')
  assert.deepEqual(J.jiraHint(mention, { done: true, mine: true }), { hint: { priority: 'fyi' }, why: 'done' })
  // 3. a mention on, or the creation of, my open issue: floor action.
  assert.deepEqual(J.jiraHint(mention, open), { floor: 'action', why: 'mine' })
  const created = J.jiraFacts(rowOf(cm({ snippet: 'Ann created a work item ABC-2' })), j, 'me@example.com')
  assert.deepEqual(J.jiraHint(created, open), { floor: 'action', why: 'mine' })
  // Someone else's issue, a plain comment, or a lookup not there (yet): Jev decides.
  assert.equal(J.jiraHint(mention, { done: false, mine: false }), null)
  assert.equal(J.jiraHint(J.jiraFacts(rowOf(cm({ snippet: 'Ann commented on a work item' })), j, ''), open), null)
  assert.equal(J.jiraHint(mention, undefined), null)
  assert.equal(J.jiraHint(mention, null), null)
  // A human reply among the new messages: no "only moves"/"only mentions" rule; Done still counts.
  const mixed = J.jiraFacts(rowOf(cm({ snippet: 'Ann moved a work item' }), cm({ address: 'ann@example.com', snippet: 'please look' })), j, '')
  assert.equal(J.jiraHint(mixed, undefined), null)
  assert.equal(J.jiraHint(mixed, open), null)
  assert.deepEqual(J.jiraHint(mixed, { done: true }), { hint: { priority: 'fyi' }, why: 'done' })
  // A read thread, or no Jira message among the new ones: nothing.
  assert.equal(J.jiraFacts(rowOf(cm({ unread: false, snippet: 'Ann moved a work item' })), j, ''), null)
  assert.equal(J.jiraFacts(rowOf(cm({ unread: false, snippet: 'x' }), cm({ address: 'ann@example.com' })), j, ''), null)
  assert.equal(J.jiraFacts(rowOf(cm({})), null, ''), null)
})

test('lookups: cached with a TTL, asked again for a newer mail, bounded in time, late ones re-judge', async () => {
  let t = NOW
  const calls = []
  let late = 0
  let delay = 0
  const L = J.createLookups({
    now: () => t,
    onLate: () => late++,
    issue: async (key, o) => {
      calls.push([key, o.maxAgeMs])
      if (delay) await new Promise((r) => setTimeout(r, delay))
      if (key === 'BAD-1') throw new Error('jira: busy')
      return { key, done: key === 'ABC-3', mine: true, status: 'x' }
    },
  })
  await L.ensure([{ key: 'ABC-1', newestAt: NOW - 1000 }, { key: 'ABC-1', newestAt: NOW - 1000 }, { key: 'ABC-3', newestAt: NOW - 600000 }], 1000)
  assert.deepEqual(calls, [['ABC-1', 15000], ['ABC-3', 600000]], 'one call per key; as fresh as the mail')
  assert.deepEqual(L.peek('ABC-3', 0), { key: 'ABC-3', done: true, mine: true, status: 'x' })
  await L.ensure([{ key: 'ABC-1', newestAt: NOW - 1000 }], 1000)
  assert.equal(calls.length, 2, 'cached')
  // A newer mail about ABC-1: asked again.
  t += 5000
  assert.equal(L.peek('ABC-1', NOW + 4000), undefined)
  await L.ensure([{ key: 'ABC-1', newestAt: NOW + 4000 }], 1000)
  assert.equal(calls.length, 3)
  // Past the TTL: still used until the new answer is there, and asked again.
  t += J.TTL_MS
  assert.equal(L.peek('ABC-3', 0).done, true)
  await L.ensure([{ key: 'ABC-3', newestAt: 0 }], 1000)
  assert.equal(calls.length, 4)
  // A failure is null for a minute, then tried again.
  await L.ensure([{ key: 'BAD-1', newestAt: 0 }], 1000)
  assert.equal(L.peek('BAD-1', 0), null)
  await L.ensure([{ key: 'BAD-1', newestAt: 0 }], 1000)
  assert.equal(calls.filter((c) => c[0] === 'BAD-1').length, 1)
  t += J.ERROR_MS
  await L.ensure([{ key: 'BAD-1', newestAt: 0 }], 1000)
  assert.equal(calls.filter((c) => c[0] === 'BAD-1').length, 2)
  // Slow: the wait ends at the budget; onLate once when they land.
  delay = 60
  const r = await L.ensure([{ key: 'SLOW-1', newestAt: 0 }, { key: 'SLOW-2', newestAt: 0 }], 10)
  assert.deepEqual(r, { started: 2, late: 2 })
  assert.equal(L.peek('SLOW-1', 0), undefined)
  await until(() => late === 1)
  assert.equal(L.peek('SLOW-1', 0).key, 'SLOW-1')
  // At most MAX_STARTED a round.
  delay = 0
  const before = calls.length
  await L.ensure(Array.from({ length: 25 }, (_, i) => ({ key: `MANY-${i + 1}`, newestAt: 0 })), 1000)
  assert.equal(calls.length - before, J.MAX_STARTED)
})

test('without the jira service: no hint, no jira field, no call (as 0.1.0)', async () => {
  const b = await signedIn({ jira: null })
  const items = lastItems(b.triage)
  for (const id of Object.values(ID)) {
    assert.ok(items[id], id)
    assert.equal(items[id].hint, undefined)
    assert.equal(items[id].floor, undefined)
    assert.equal(items[id].fields.jira, undefined)
  }
  assert.match((await b.ctx.runCli(['status'])).stdout, /jira +off: enable the Jira plugin/)
  await b.h.stop()
})

test('with the jira service: moved = noise, Done = fyi, mention on my open issue = floor action; others to Jev', async () => {
  const b = await signedIn()
  const items = lastItems(b.triage)
  assert.deepEqual(items[ID.moved].hint, { priority: 'noise' })
  assert.deepEqual(items[ID.done].hint, { priority: 'fyi' })
  assert.equal(items[ID.mention].floor, 'action')
  assert.equal(items[ID.mention].hint, undefined)
  for (const id of [ID.other, ID.link, ID.mixed]) assert.equal(items[id].hint || items[id].floor, undefined, id)
  assert.deepEqual(Object.fromEntries(Object.entries(ID).map(([k, id]) => [k, items[id].fields.jira])), { moved: 'ABC-1', mention: 'ABC-2', done: 'ABC-3', other: 'XYZ-9', link: undefined, mixed: 'ABC-1' })
  // Mail that is not Jira's is as before.
  assert.equal(items[T.t1].fields.jira, undefined)
  // A move needs no lookup; every other key once, as fresh as its mail.
  const asked = b.jira.calls.filter((c) => c[0] === 'issue').map((c) => c[1]).sort()
  assert.deepEqual(asked, ['ABC-1', 'ABC-2', 'ABC-3', 'XYZ-9'])
  assert.ok(b.jira.calls.filter((c) => c[0] === 'issue').every((c) => c[2].maxAgeMs >= 15000 && c[2].maxAgeMs <= J.TTL_MS))
  assert.match((await b.ctx.runCli(['status'])).stdout, /jira +on \(bronos\.jira\)/)
  // The next round asks nothing again (cached).
  const lookups = () => b.jira.calls.filter((c) => c[0] === 'issue').length
  const n = lookups()
  await b.h.classifyChanged(new Set([ID.mention]))
  assert.equal(lookups(), n)
  await b.h.stop()
})

test('a slow Jira does not hold the poll: no hint first, the row is judged again when the lookup lands', async () => {
  const b = await signedIn({ jira: fakeJiraService({ issues: ISSUES, issueDelay: 80 }), lookupWaitMs: 10 })
  assert.equal(lastItems(b.triage)[ID.done].hint, undefined, 'not known yet')
  await until(() => (lastItems(b.triage)[ID.done].hint || {}).priority === 'fyi')
  assert.equal(lastItems(b.triage)[ID.mention].floor, 'action')
  await b.h.stop()
})

test('a Jira that is not configured: site() not ready, so no hint and no lookup', async () => {
  const b = await signedIn({ jira: fakeJiraService({ issues: ISSUES, site: { ready: false, site: '', senders: [], account: null, error: 'jira: not configured' } }) })
  const items = lastItems(b.triage)
  assert.equal(items[ID.moved].hint, undefined)
  assert.equal(b.jira.calls.filter((c) => c[0] === 'issue').length, 0)
  await b.h.stop()
})

// ---- the mail window (0.7.0, D13): the issue key announced, never drawn here ----

/** Open a row's window from the panel, connect the copies, and wait until each has the mail. */
async function openWin(b, id, ...copies) {
  const n = b.ctx.overlays.length
  await b.ctx.sendPanel({ type: 'open', id })
  const o = b.ctx.overlays[n]
  for (const c of copies) o.connect(c)
  for (const c of copies) await until(() => kitView(o, c.copy).phase === 'ready')
  return o
}

test('announce carries only issue keys, never the body', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.mention, OWNER)
  assert.deepEqual(o.announced, { kind: 'mail', refs: ['ABC-2'] })
  const said = JSON.stringify(o.announced)
  for (const word of ['mentioned you', 'Rotate keys', 'please check', 'Ann Smith', 'me@example.com']) assert.ok(!said.includes(word), word)
  // The parts draw the issue: no chip on an app that has them.
  assert.equal(kitView(o, 'c-owner').state.chip, null)
  // A body link when the subject has no key.
  const link = await openWin(b, ID.link, OWNER)
  assert.deepEqual(link.announced, { kind: 'mail', refs: ['OPS-7'] })
  // Other mail, or no Jira in the project: nothing announced.
  const plain = await openWin(b, T.t1, OWNER)
  assert.equal(plain.announced, undefined)
  await b.h.stop()
  const c = await signedIn({ jira: null })
  const none = await openWin(c, ID.mention, OWNER)
  assert.equal(none.announced, undefined)
  assert.equal(kitView(none, 'c-owner').state.chip, null)
  await c.h.stop()
})

test('no addSources and no jira.document call', async () => {
  // The source: Gmail never widens a window's sources and never asks Jira for a document to draw.
  const fs = require('node:fs')
  const path = require('node:path')
  const files = [path.join(__dirname, '../dist/host.js'), ...fs.readdirSync(path.join(__dirname, '../dist/lib')).map((f) => path.join(__dirname, '../dist/lib', f))]
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
    assert.doesNotMatch(code, /addSources/, f)
    assert.doesNotMatch(code, /\.document\(/, f)
  }
  // At run time, on an app with parts and one without.
  for (const oldApp of [false, true]) {
    const b = await signedIn({ oldApp })
    const added = []
    const start = b.ctx.overlay.start
    b.ctx.overlay.start = (spec) => {
      const handle = start(spec)
      handle.addSources = (...a) => added.push(a)
      return handle
    }
    await openWin(b, ID.mention, OWNER)
    await openWin(b, ID.link, OWNER)
    assert.deepEqual(added, [])
    assert.deepEqual(b.jira.calls.filter((c) => c[0] === 'document'), [])
    await b.h.stop()
  }
})

test('without parts the chip opens the issue; a guest\'s click is refused', async () => {
  const b = await signedIn({ oldApp: true })
  const o = await openWin(b, ID.mention, OWNER, WRITER, READER)
  assert.equal(o.announced, undefined)
  assert.deepEqual(kitView(o, 'c-owner').state.chip, { key: 'ABC-2', canOpen: true })
  assert.deepEqual(kitView(o, 'c-write').state.chip, { key: 'ABC-2', canOpen: false })
  assert.deepEqual(kitView(o, 'c-read').state.chip, { key: 'ABC-2', canOpen: false })
  // A guest's click, one with no or a malformed `from`, and a key the window did not find: refused.
  o.send({ type: 'openIssue', key: 'ABC-2' }, WRITER)
  o.send({ type: 'openIssue', key: 'ABC-2' }, READER)
  o.send({ type: 'openIssue', key: 'ABC-2' })
  o.send({ type: 'openIssue', key: 'ABC-2' }, { view: 'desktop', copy: 'c-owner' })
  o.send({ type: 'openIssue', key: 'XYZ-9' }, OWNER)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(b.jira.calls.filter((c) => c[0] === 'openIssue'), [])
  assert.deepEqual(b.ctx.external, [])
  // The owner's: the Jira plugin's own window.
  o.send({ type: 'openIssue', key: 'ABC-2' }, OWNER)
  await until(() => b.jira.calls.some((c) => c[0] === 'openIssue'))
  assert.equal(b.jira.calls.find((c) => c[0] === 'openIssue')[1], 'ABC-2')
  assert.deepEqual(b.ctx.external, [])
  await b.h.stop()
  // A Jira without openIssue (service v1): the issue's page in the clicking view's browser.
  const c = await signedIn({ oldApp: true, jira: fakeJiraService({ issues: ISSUES, noOpenIssue: true }) })
  const o2 = await openWin(c, ID.mention, OWNER)
  o2.send({ type: 'openIssue', key: 'ABC-2' }, OWNER)
  await until(() => c.ctx.external.length === 1)
  assert.deepEqual(c.ctx.external, [`${JIRA_SITE}/browse/ABC-2`])
  assert.deepEqual(c.ctx.externalOpts, [{ view: 'desktop' }])
  await c.h.stop()
  // An app with announce but no ctx.overlay.part: no part can draw the issue, so the chip.
  const d = await signedIn()
  delete d.ctx.overlay.part
  const o3 = await openWin(d, ID.mention, OWNER)
  assert.equal(o3.announced, undefined)
  assert.deepEqual(kitView(o3, 'c-owner').state.chip, { key: 'ABC-2', canOpen: true })
  await d.h.stop()
})
