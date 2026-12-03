'use strict'
// Mail from Jira (0.2.0): which mail is Jira's and about which issue, the triage hints (moved =
// noise, Done = fyi, a mention on my open issue = floor action), the lookup cache, and (0.10.0) a Jira mail
// opened as the Jira plugin's issue window (with what the mail was about), the item buttons Gmail adds there
// ("The mail" swaps back) and the mail window's "Issue KEY", all through a fake bronos.jira `jira` service.
// Without the service the plugin behaves as 0.1.0.
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const J = require('../dist/lib/jira')
const { esc } = require('../dist/lib/entities')
const { jiraTakesFrom, withOrigin, fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeJiraService, kitView, tokens, fixture, NOW, T, JIRA_SITE, OWNER, WRITER, READER } = require('./fakes')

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
  // `opts.gmailFail`: the fake's failing routes, live (a test may fail a read after sign-in).
  const gmail = fakeGmail({ tokens: reg, threads, lists: { unread, alerts: [], read: [T.t3] }, fail: opts.gmailFail })
  const oauth = fakeOAuth(reg)
  const jira = opts.jira === null ? null : opts.jira || fakeJiraService({ issues: ISSUES })
  const triage = opts.triage === null ? null : fakeTriage()
  const ctx = fakeCtx({ project: opts.project || {}, oauth, triage, jira, oldApp: opts.oldApp, buttons: true })
  let clock = NOW
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => clock, setTimeout: () => 0, clearTimeout: () => {}, cliWaitMs: 3000, imageWaitMs: 50, jiraLookupWaitMs: opts.lookupWaitMs, overlaySettleMs: 10, openIssueWaitMs: opts.openIssueWaitMs })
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

// ---- a Jira mail opened from a row: the Jira plugin's issue window, or the mail window with "Issue KEY" ----

const PERSON = '18f0a1b2c3d4e5c1'
/** A Jira mail sent as a person ("Ann Smith (Jira)"), read already. */
function personThread() {
  return { [PERSON]: thread(PERSON, msg(PERSON, { subject: '[Acme] (ABC-5) Login loop', snippet: 'Ann Smith commented on ABC-5 Login loop: still broken', from: 'Ann Smith (Jira) <jira@acme.atlassian.net>', at: NOW - 60000, read: true })) }
}
/** A Jira that takes `from` (its site() says openFrom). */
const withFrom = (o = {}) => fakeJiraService({ issues: ISSUES, openFrom: true, ...o })
const openIssueCalls = (b) => b.jira.calls.filter((c) => c[0] === 'openIssue')
/** Our item buttons on an inbox-item overlay of `id` opened by `opener` (the Jira plugin by default). */
async function itemButtons(b, id, opener = 'cockpit.jira') {
  const p = b.ctx.buttonProviders.find((x) => x.name === 'inbox-item')
  const info = { type: { name: 'inbox-item', data: { source: 'bronos.gmail', id } }, title: 'x', opener }
  // Each with the overlay's info the app passes to its run at the press.
  return (await p.provider(info)).map((x) => ({ ...x, info }))
}
const shape = (list) => list.map(({ run, info, ...rest }) => rest)
/** A type button's press as the app makes it: the overlay's info and who clicked, under that view. */
const press = (button, from) => withOrigin(from, () => button.run(button.info, from))
const ownMessages = (o, copy, type) => kitView(o, copy).own.filter((m) => m.type === type)

/** Open a row's window from the panel, connect the copies, and wait until each has the mail. */
async function openWin(b, id, ...copies) {
  const n = b.ctx.overlays.length
  await b.ctx.sendPanel({ type: 'open', id })
  const o = b.ctx.overlays[n]
  assert.ok(o, 'a mail window opened')
  for (const c of copies) o.connect(c)
  for (const c of copies) await until(() => kitView(o, c.copy).phase === 'ready')
  return o
}

test('mailWhy and mailIssue: what a Jira mail was about, decided from the row alone', () => {
  const why = (from, snippet, subject = '[Acme] (ABC-1) Fix it') => J.mailWhy({ from, snippet }, subject, 'ABC-1')
  assert.equal(why('Ann Smith (Jira)', 'Ann Smith commented on ABC-1'), 'Ann Smith commented')
  assert.equal(why('Ann Smith (Jira)', 'Ann Smith mentioned you on a work item ABC-1'), 'Ann Smith mentioned you')
  assert.equal(why('Bob Jones', 'Bob Jones created a work item ABC-1'), 'Bob Jones created')
  assert.equal(why('Oleg Example (Jira)', 'Oleg Example moved a work item from To Do to Done'), 'Oleg Example moved')
  // No person (a plain Jira sender) or a wording it does not know: the subject; nothing at all: the key.
  assert.equal(why('Acme Jira', 'Ann Smith commented'), '[Acme] (ABC-1) Fix it')
  assert.equal(why('Jira', 'Ann Smith commented'), '[Acme] (ABC-1) Fix it')
  assert.equal(why('Ann Smith (Jira)', 'Ann Smith changed the priority'), '[Acme] (ABC-1) Fix it')
  assert.equal(why('', '', ''), 'Mail about ABC-1')
  // One line, at most 120 characters (the Jira plugin refuses more).
  const long = J.mailWhy({ from: 'Jira', snippet: '' }, `Line one\n${'x'.repeat(200)}`, 'ABC-1')
  assert.equal(long.length, J.WHY_MAX)
  assert.equal(J.WHY_MAX, 120)
  assert.ok(!long.includes('\n') && long.startsWith('Line one x') && long.endsWith('…'))

  const j = { site: JIRA_SITE, senders: ['jira@acme.atlassian.net'] }
  const row = (msgs, subject) => ({ kind: 'thread', facts: { subject }, thread: { messages: msgs } })
  const jm = (o) => ({ address: 'jira@acme.atlassian.net', from: 'Ann Smith (Jira)', subject: '', snippet: '', at: 0, unread: false, ...o })
  // Read mail counts too (the hints look at unread mail only).
  assert.deepEqual(J.mailIssue(row([jm({ at: 5, snippet: 'Ann Smith commented' })], '[Acme] (ABC-2) Rotate keys'), j), { key: 'ABC-2', why: 'Ann Smith commented', at: 5 })
  // The newest Jira message says why; a person's reply after it does not.
  const mixed = [jm({ at: 1, snippet: 'Ann Smith commented' }), jm({ at: 3, from: 'Bob Jones (Jira)', snippet: 'Bob Jones mentioned you on ABC-7' }), { address: 'ann@example.com', from: 'Ann', at: 9, snippet: 'see above' }]
  assert.deepEqual(J.mailIssue(row(mixed, 'Re: ABC-7 Fix'), j), { key: 'ABC-7', why: 'Bob Jones mentioned you', at: 3 })
  // A key in the newest Jira message's subject, or in its snippet's site link; an older Jira message's is not read.
  assert.equal(J.mailIssue(row([jm({ subject: 'OPS-3 moved' })], 'Fwd: something'), j).key, 'OPS-3')
  assert.equal(J.mailIssue(row([jm({ snippet: `see ${JIRA_SITE}/browse/OPS-4 now` })], 'Fwd'), j).key, 'OPS-4')
  assert.equal(J.mailIssue(row([jm({ at: 1, subject: 'OPS-3 moved' }), jm({ at: 2, subject: 'no key here' })], 'Fwd'), j), null)
  // No Jira message, no key (one in a body only), an alert row, no Jira: null.
  assert.equal(J.mailIssue(row([{ address: 'ann@example.com', subject: 'ABC-1' }], 'ABC-1 talk'), j), null)
  assert.equal(J.mailIssue(row([jm({})], 'A comment for you'), j), null)
  assert.equal(J.mailIssue({ kind: 'alert' }, j), null)
  assert.equal(J.mailIssue(row([jm({})], 'ABC-1'), null), null)
  // jiraContext keeps openFrom only when it is true.
  assert.deepEqual(J.jiraContext({ ready: true, site: JIRA_SITE, senders: ['jira@x.io'], openFrom: true }), { site: JIRA_SITE, senders: ['jira@x.io'], openFrom: true })
  assert.deepEqual(J.jiraContext({ ready: true, site: JIRA_SITE, senders: ['jira@x.io'], openFrom: 'yes' }), { site: JIRA_SITE, senders: ['jira@x.io'] })
})

test('a Jira mail with a Jira that takes from: no Gmail window, openIssue with a valid from', async () => {
  const b = await signedIn({ jira: withFrom(), extraThreads: personThread() })
  await b.ctx.sendPanel({ type: 'open', id: PERSON })
  assert.equal(b.ctx.overlays.length, 0, 'no mail window')
  assert.deepEqual(openIssueCalls(b), [['openIssue', 'ABC-5', { from: { source: 'bronos.gmail', id: PERSON, why: 'Ann Smith commented', at: NOW - 60000 } }]])
  // From Inbox (the feed's act): the same, and the act answers ok once Jira's window is up.
  assert.deepEqual(await b.ctx.provided['inbox-feed'].act(ID.mention, 'open'), { ok: true })
  assert.equal(b.ctx.overlays.length, 0)
  const last = openIssueCalls(b).at(-1)
  assert.equal(last[1], 'ABC-2')
  assert.deepEqual(last[2].from, { source: 'bronos.gmail', id: ID.mention, why: '[Acme] (ABC-2) Rotate keys', at: NOW - 3600000 })
  // Not a Jira mail: the mail window, as before.
  await b.ctx.sendPanel({ type: 'open', id: T.t1 })
  assert.equal(b.ctx.overlays.length, 1)
  await b.h.stop()
  // Triage off: the row decides all the same.
  const c = await signedIn({ jira: withFrom(), triage: null })
  await c.ctx.sendPanel({ type: 'open', id: ID.mention })
  assert.equal(c.ctx.overlays.length, 0)
  assert.equal(openIssueCalls(c).length, 1)
  await c.h.stop()
})

test('a Jira mail opens the mail window with "Issue KEY": an older Jira, a refusal, no answer in time', async () => {
  // A Jira whose openIssue ignores from (its site() has no openFrom): not called at open; the key comes with the read.
  const b = await signedIn()
  const o = await openWin(b, ID.mention, OWNER)
  assert.deepEqual(openIssueCalls(b), [])
  assert.deepEqual(o.buttons[0], { id: 'issue', label: '◆ Issue ABC-2', slot: 'start', pressed: false })
  await b.h.stop()
  // A refusal (Jira's window limit): the mail window with the key from the start; the id is not kept.
  const c = await signedIn({ jira: withFrom({ openIssueError: 'jira: too many windows open' }) })
  const o2 = await openWin(c, ID.mention, OWNER)
  assert.equal(openIssueCalls(c).length, 1)
  assert.deepEqual(o2.spec.buttons[0], { id: 'issue', label: '◆ Issue ABC-2', slot: 'start', pressed: false })
  assert.deepEqual(await itemButtons(c, ID.mention), [])
  await c.h.stop()
  // No answer in time: the mail window; a late issue window still gets our buttons.
  const d = await signedIn({ jira: withFrom({ openIssueDelay: 200 }), openIssueWaitMs: 20 })
  await openWin(d, ID.mention, OWNER)
  assert.deepEqual(shape(await itemButtons(d, ID.mention)).map((x) => x.id), ['mail', 'markRead'])
  await d.h.stop()
  // A mail whose key is only in a body: the mail window (no openIssue), and "Issue OPS-7" once read.
  const e = await signedIn({ jira: withFrom() })
  const o3 = await openWin(e, ID.link, OWNER)
  assert.deepEqual(openIssueCalls(e), [])
  assert.deepEqual(o3.buttons[0], { id: 'issue', label: '◆ Issue OPS-7', slot: 'start', pressed: false })
  await e.h.stop()
})

test('type buttons on a Jira window: only for the picked jira provider and an id Gmail handed over', async () => {
  const b = await signedIn({ jira: withFrom() })
  // Before the hand-over: none on Jira's window of that id.
  assert.deepEqual(await itemButtons(b, ID.mention), [])
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  assert.deepEqual(shape(await itemButtons(b, ID.mention)), [
    { id: 'mail', label: '✉ The mail', slot: 'start', pressed: false },
    { id: 'markRead', label: 'Mark read', icon: 'check', slot: 'icon' },
  ])
  // Another opener, or an id Gmail did not hand over: none.
  assert.deepEqual(await itemButtons(b, ID.mention, 'example.other'), [])
  assert.deepEqual(await itemButtons(b, ID.done), [])
  // The project picked another jira provider since: none (asked on every call).
  const provider = b.ctx.services.provider
  b.ctx.services.provider = () => 'example.jira2'
  assert.deepEqual(await itemButtons(b, ID.mention), [])
  b.ctx.services.provider = provider
  // Our own mail window: the item buttons as icons, no "The mail".
  assert.deepEqual(shape(await itemButtons(b, T.t1, 'bronos.gmail')), [{ id: 'markRead', label: 'Mark read', icon: 'check', slot: 'icon' }])
  await b.h.stop()
})

test('"The mail" opens the mail window and closes Jira\'s; "Issue KEY" opens the issue and closes the mail window', async () => {
  const b = await signedIn({ jira: withFrom(), extraThreads: personThread() })
  await b.ctx.sendPanel({ type: 'open', id: PERSON })
  const mail = (await itemButtons(b, PERSON)).find((x) => x.id === 'mail')
  // The owner's only: a guest's press, or one the app named no access for, is refused with the reason; nothing opens.
  const calls = openIssueCalls(b).length
  for (const from of [READER, WRITER, undefined]) await assert.rejects(press(mail, from), /Only the owner can switch between the issue and the mail/)
  assert.equal(b.ctx.overlays.length, 0)
  // The owner's: the mail window (never through openIssue again), then { close: true }.
  assert.deepEqual(await press(mail, OWNER), { close: true })
  assert.equal(openIssueCalls(b).length, calls)
  const o = b.ctx.overlays[0]
  assert.deepEqual(o.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: PERSON } })
  assert.deepEqual(o.spec.buttons[0], { id: 'issue', label: '◆ Issue ABC-5', slot: 'start', pressed: false })
  o.connect(OWNER)
  o.connect(WRITER)
  await until(() => kitView(o, 'c-owner').phase === 'ready' && kitView(o, 'c-write').phase === 'ready')
  // "Issue KEY": a read guest's click does nothing; a write guest's gets a toast in its own copies and nothing opens.
  o.click('issue', READER)
  await o.click('issue', WRITER)
  assert.equal(openIssueCalls(b).length, calls)
  assert.equal(o.closed, false)
  assert.deepEqual(ownMessages(o, 'c-write', 'notice'), [{ type: 'notice', text: 'Only the owner can switch between the issue and the mail.' }])
  assert.deepEqual(ownMessages(o, 'c-owner', 'notice'), [])
  // The owner's opens the issue with what the mail was about, under the owner's view (the handler returns its
  // work, so the view travels with it), then closes.
  await o.click('issue', OWNER)
  assert.equal(o.closed, true)
  assert.deepEqual(openIssueCalls(b).at(-1), ['openIssue', 'ABC-5', { from: { source: 'bronos.gmail', id: PERSON, why: 'Ann Smith commented', at: NOW - 60000 } }])
  assert.deepEqual(b.jira.origins.at(-1), OWNER)
  // A refused mail window: "The mail" throws (core keeps Jira's window open).
  b.ctx.overlay.start = () => {
    throw new Error('3 overlays open')
  }
  await assert.rejects(press(mail, OWNER), /3 overlays open/)
  await b.h.stop()
})

test('the from Gmail sends is one Jira takes: no not-plain characters in why, never a time of 0 or less', async () => {
  const ch = (...cps) => String.fromCodePoint(...cps)
  // A direction mark, an emoji's joiner, a line separator, a byte-order mark: gone or a space, never sent.
  const subject = `[Acme] (ABC-7) Fix ${ch(0x1f469, 0x200d, 0x1f4bb)} build${ch(0x200f)}${ch(0x2028)}now${ch(0xfeff)}`
  assert.equal(J.mailWhy({ from: 'Acme Jira', snippet: '' }, subject, 'ABC-7'), `[Acme] (ABC-7) Fix ${ch(0x1f469, 0x1f4bb)} build now`)
  assert.equal(J.mailWhy({ from: `Ann${ch(0x202e)} Smith (Jira)`, snippet: 'Ann Smith commented' }, '', 'ABC-7'), 'Ann Smith commented')
  // A cut never ends in half an emoji.
  const long = J.mailWhy({ from: 'Jira', snippet: '' }, 'x'.repeat(118) + ch(0x1f469) + 'y', 'ABC-7')
  const beforeEllipsis = long.charCodeAt(long.length - 2)
  assert.ok(long.length <= J.WHY_MAX && long.endsWith('…') && !(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff), long)
  // at: the Jira message's time, else the row's, else none (then Gmail's own window).
  const row = (at, rowAt) => ({ kind: 'thread', at: rowAt, facts: { subject: '(ABC-7) x' }, thread: { messages: [{ from: 'Jira <jira@acme.atlassian.net>', address: 'jira@acme.atlassian.net', subject: '(ABC-7) x', snippet: '', at }] } })
  const j = { site: JIRA_SITE, senders: ['jira@acme.atlassian.net'] }
  assert.equal(J.mailIssue(row(5, 9), j).at, 5)
  assert.equal(J.mailIssue(row(0, 9), j).at, 9)
  assert.equal(J.mailIssue(row(undefined, -1), j).at, null)
  assert.equal(J.mailFrom([{ from: 'Ann <ann@x.com>', address: 'ann@x.com', at: 7 }], j, 's', 'ABC-7').at, 7)
  assert.equal(J.mailFrom([], j, 's', 'ABC-7').at, null)
  // Through the host: the fake Jira checks `from` as Jira does, and answers `from: true` only for one it took.
  const ODD = '18f0a1b2c3d4e5d7'
  const odd = { [ODD]: thread(ODD, msg(ODD, { subject, snippet: 'Ann Smith changed the priority', from: 'Ann Smith (Jira) <jira@acme.atlassian.net>', at: NOW - 1000, read: true })) }
  const b = await signedIn({ jira: withFrom(), extraThreads: odd })
  await b.ctx.sendPanel({ type: 'open', id: ODD })
  const sent = openIssueCalls(b).at(-1)[2].from
  assert.equal(sent.why, `[Acme] (ABC-7) Fix ${ch(0x1f469, 0x1f4bb)} build now`)
  assert.equal(sent.at, NOW - 1000)
  assert.equal(b.ctx.overlays.length, 0, 'Jira took it: no mail window')
  assert.equal((await itemButtons(b, ODD))[0].id, 'mail')
  await b.h.stop()
})

test('a Jira that drops the from is no hand-over: the id is forgotten, the mail window opens, nothing is marked read', async () => {
  const b = await signedIn({ jira: withFrom({ dropFrom: true }), project: { markReadOnOpen: true } })
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  assert.equal(openIssueCalls(b).length, 1)
  assert.equal(b.ctx.overlays.length, 1, 'the mail window as well')
  assert.deepEqual(b.ctx.overlays[0].spec.buttons[0], { id: 'issue', label: '◆ Issue ABC-2', slot: 'start', pressed: false })
  assert.deepEqual(await itemButtons(b, ID.mention), [], 'no buttons on its plain window')
  await b.h.writesIdle()
  assert.equal(b.gmail.calls.filter((x) => x.method !== 'GET').length, 0)
  // "Issue KEY" with no hand-over keeps the mail window (Jira's has no way back to it).
  const o = b.ctx.overlays[0]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  await o.click('issue', OWNER)
  assert.equal(openIssueCalls(b).length, 2)
  assert.equal(o.closed, false)
  await b.h.stop()
})

test('Gmail\'s buttons on Jira\'s window are checked again at the press; a second open keeps the first keep-open', async () => {
  const b = await signedIn({ jira: withFrom() })
  await b.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  const [mail, markRead] = await itemButtons(b, ID.mention)
  assert.deepEqual([mail.id, markRead.id], ['mail', 'markRead'])
  // The project picked another jira provider since the list was built: refused, nothing written.
  const provider = b.ctx.services.provider
  b.ctx.services.provider = () => 'example.jira2'
  await assert.rejects(press(markRead, OWNER), /no longer gets Gmail's buttons/)
  await assert.rejects(press(mail, OWNER), /no longer gets Gmail's buttons/)
  assert.equal(b.gmail.calls.filter((x) => x.method !== 'GET').length, 0)
  assert.equal(b.ctx.overlays.length, 0)
  b.ctx.services.provider = provider
  // Opened again from the panel (which would close after ✓): Jira's window keeps the first open's keep-open.
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  const [, again] = await itemButtons(b, ID.mention)
  assert.equal(await press(again, OWNER), undefined, 'kept open')
  await b.h.writesIdle()
  await b.h.stop()
})

test('a new Jira window takes its own open\'s keep-open; only a window Jira just focused keeps the earlier one', async () => {
  const markRead = async (b) => (await itemButtons(b, ID.mention)).find((x) => x.id === 'markRead')
  // From the panel (closes after ✓), Jira's window closed, then from Inbox with its keep-open: ✓ keeps it.
  const b = await signedIn({ jira: withFrom() })
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  b.jira.closeWindow(ID.mention)
  await b.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  assert.equal(openIssueCalls(b).length, 2)
  assert.equal(await press(await markRead(b), OWNER), undefined, 'kept open, as Inbox asked')
  await b.h.writesIdle()
  await b.h.stop()
  // The reverse: from Inbox with keep-open, closed, then from the panel: ✓ closes.
  const c = await signedIn({ jira: withFrom() })
  await c.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  c.jira.closeWindow(ID.mention)
  await c.ctx.sendPanel({ type: 'open', id: ID.mention })
  assert.deepEqual(await press(await markRead(c), OWNER), { close: true })
  await c.h.writesIdle()
  await c.h.stop()
})

test('"Issue KEY" before the thread is read sends the row\'s time; an owner on a browser view keeps that view', async () => {
  const fail = {}
  const b = await signedIn({ jira: withFrom({ dropFrom: true }), gmailFail: fail })
  // Jira drops the first hand-over (the id is forgotten) and the thread cannot be read: the window has no mail.
  fail[`thread:${ID.mention}`] = 500
  await b.ctx.sendPanel({ type: 'open', id: ID.mention }).catch(() => {})
  const o = b.ctx.overlays[0]
  assert.ok(o, 'the mail window')
  b.jira.opts.dropFrom = false
  const OWNER_WEB = { view: 'web:5', access: 'owner', copy: 'c-owner-web' }
  o.connect(OWNER_WEB)
  await until(() => kitView(o, 'c-owner-web').phase === 'failed')
  await o.click('issue', OWNER_WEB)
  const from = openIssueCalls(b).at(-1)[2].from
  assert.ok(Number.isFinite(from.at) && from.at > 0, 'the row\'s time')
  assert.equal(from.id, ID.mention)
  assert.deepEqual(b.jira.origins.at(-1), OWNER_WEB, 'under the owner\'s browser view')
  assert.equal(o.closed, true, 'Jira took it: the mail window closes')
  await b.h.stop()
})

test('"Issue KEY" that only focuses Jira\'s open window keeps that window\'s keep-open; a refused open leaves the entry as it was', async () => {
  const b = await signedIn({ jira: withFrom() })
  // From the panel: Jira's window, which closes after ✓.
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  // From Inbox with keep-open while Jira refuses: the mail window (kept after ✓), and the entry as it was.
  b.jira.opts.openIssueError = 'jira: too many windows open'
  await b.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  const o = b.ctx.overlays.at(-1)
  assert.equal(o.spec.type.data.closeOnAction, false)
  assert.equal((await itemButtons(b, ID.mention))[0].id, 'mail', 'Jira\'s window keeps Gmail\'s buttons')
  // "Issue KEY" from that mail window: Jira only focuses its window, which still closes after ✓.
  b.jira.opts.openIssueError = undefined
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  await o.click('issue', OWNER)
  assert.equal(o.closed, true)
  const markRead = (await itemButtons(b, ID.mention)).find((x) => x.id === 'markRead')
  assert.deepEqual(await press(markRead, OWNER), { close: true }, 'the window the panel opened')
  await b.h.writesIdle()
  await b.h.stop()
})

test('while a reopen waits for Jira, ✓ on Jira\'s open window does what that window was opened to do', async () => {
  const b = await signedIn({ jira: withFrom() })
  await b.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  b.jira.opts.openIssueDelay = 100
  const reopen = b.ctx.sendPanel({ type: 'open', id: ID.mention })
  await until(() => openIssueCalls(b).length === 2)
  const markRead = (await itemButtons(b, ID.mention)).find((x) => x.id === 'markRead')
  assert.equal(await press(markRead, OWNER), undefined, 'kept open, as Inbox asked')
  await reopen
  await b.h.writesIdle()
  await b.h.stop()
})

test('the fake Jira takes a from as Jira does and keeps one window per issue', async () => {
  const f = (o = {}) => ({ source: 'bronos.gmail', id: 'A', why: 'Ann Smith commented', at: 5, ...o })
  assert.equal(jiraTakesFrom(f(), 'bronos.gmail'), true)
  assert.equal(jiraTakesFrom(f({ why: '  padded  ' }), 'bronos.gmail'), true, 'Jira trims')
  for (const bad of [{ why: '   ' }, { why: '' }, { source: 'example.other' }, { at: 0 }, { at: -1 }, { why: 'x'.repeat(121) }, { id: '' }]) {
    assert.equal(jiraTakesFrom(f(bad), 'bronos.gmail'), false, JSON.stringify(bad))
  }
  const j = withFrom()
  assert.deepEqual(await j.openIssue('ABC-1', { from: f({ why: '   ' }) }), { opened: true }, 'blank: dropped')
  assert.deepEqual(await j.openIssue('ABC-1', { from: f({ source: 'example.other' }) }), { opened: true }, 'not the caller: dropped')
  // One window per issue: the same item focuses it, another item's open replaces it.
  assert.deepEqual(await j.openIssue('ABC-1', { from: f() }), { opened: true, from: true })
  assert.deepEqual(await j.openIssue('ABC-1', { from: f() }), { opened: true, from: true, focused: true })
  assert.deepEqual(await j.openIssue('ABC-1', { from: f({ id: 'B' }) }), { opened: true, from: true })
  assert.deepEqual(await j.openIssue('ABC-1', { from: f() }), { opened: true, from: true }, 'A replaced B')
  j.closeWindow('A')
  assert.deepEqual(await j.openIssue('ABC-1', { from: f() }), { opened: true, from: true }, 'closed: a new window')
})

test('"Issue KEY": a refused open keeps the mail window; a Jira without openIssue opens the issue page in the clicking view', async () => {
  const b = await signedIn({ jira: withFrom({ openIssueError: 'jira: too many windows open' }) })
  const o = await openWin(b, ID.mention, OWNER)
  o.click('issue', OWNER)
  await until(() => openIssueCalls(b).length === 2)
  await until(() => /Could not open ABC-2/.test((b.ctx.lastState().notice || {}).text || ''))
  assert.equal(o.closed, false)
  // In the window too, in the clicking view: the click does not seem to do nothing.
  assert.deepEqual(ownMessages(o, 'c-owner', 'notice'), [{ type: 'notice', text: 'Could not open ABC-2: jira: too many windows open' }])
  await b.h.stop()
  const c = await signedIn({ jira: fakeJiraService({ issues: ISSUES, noOpenIssue: true }) })
  const OWNER_WEB = { view: 'web:5', access: 'owner', copy: 'c-owner-web' }
  const o2 = await openWin(c, ID.mention, OWNER_WEB)
  o2.click('issue', OWNER_WEB)
  await until(() => c.ctx.external.length === 1)
  assert.deepEqual(c.ctx.external, [`${JIRA_SITE}/browse/ABC-2`])
  assert.deepEqual(c.ctx.externalOpts, [{ view: 'web:5' }], 'in the clicking browser view')
  assert.equal(o2.closed, false)
  await c.h.stop()
})

test('Inbox\'s keep-open reaches Mark read on a Jira window; markReadOnOpen marks a Jira mail read once its issue is up', async () => {
  const b = await signedIn({ jira: withFrom() })
  await b.ctx.provided['inbox-feed'].act(ID.mention, 'open', { closeOnAction: false })
  await b.ctx.provided['inbox-feed'].act(ID.other, 'open')
  const keep = (await itemButtons(b, ID.mention)).find((x) => x.id === 'markRead')
  const close = (await itemButtons(b, ID.other)).find((x) => x.id === 'markRead')
  assert.equal(await press(keep, OWNER), undefined)
  assert.deepEqual(await press(close, OWNER), { close: true })
  await b.h.stop()
  // markReadOnOpen on: written once Jira's window is up.
  const c = await signedIn({ jira: withFrom(), project: { markReadOnOpen: true } })
  const writes = () => c.gmail.calls.filter((x) => x.method !== 'GET').length
  assert.equal(writes(), 0)
  await c.ctx.sendPanel({ type: 'open', id: ID.mention })
  await c.h.writesIdle()
  assert.ok(writes() > 0, 'marked read')
  await c.h.stop()
  // A refused issue window with nobody looking at the mail window: never marked.
  const d = await signedIn({ jira: withFrom({ openIssueError: 'refused' }), project: { markReadOnOpen: true } })
  await d.ctx.sendPanel({ type: 'open', id: ID.mention })
  await d.h.writesIdle()
  assert.equal(d.gmail.calls.filter((x) => x.method !== 'GET').length, 0)
  await d.h.stop()
})

test('the mail window\'s buttons: ids, slots and icons; Ask counts the notes', async () => {
  const b = await signedIn({ jira: withFrom({ openIssueError: 'refused' }) })
  const o = await openWin(b, ID.mention, OWNER, READER)
  assert.deepEqual(o.spec.buttons, [
    { id: 'issue', label: '◆ Issue ABC-2', slot: 'start', pressed: false },
    { id: 'mail', label: '✉ The mail', slot: 'start', pressed: true },
    { id: 'ask', label: '✦ Ask' },
    { id: 'more', label: 'More: view and pictures', icon: 'icons/more.svg', slot: 'icon' },
  ])
  const ask = () => o.buttons.find((x) => x.id === 'ask').label
  const notes = b.ctx.notes(`gmail:${ID.mention}`)
  await notes.add({ quote: 'a', text: 'one' })
  await until(() => ask() === '✦ Ask · 1 note')
  await notes.add({ quote: 'b', text: '' })
  await until(() => ask() === '✦ Ask · 2 notes')
  await notes.remove('n1')
  await notes.remove('n2')
  await until(() => ask() === '✦ Ask')
  // At most 4 (the app's cap, which the fake enforces): with the switch, ↗ goes (⋯ has Open in Gmail).
  assert.deepEqual(o.buttons.map((x) => x.id), ['issue', 'mail', 'ask', 'more'])
  // The switch's pressed half does nothing: this window is the mail.
  const before = b.ctx.overlays.length
  await o.click('mail', OWNER)
  assert.equal(b.ctx.overlays.length, before)
  assert.equal(openIssueCalls(b).length, 1, 'only the open\'s own call')
  // Ask is drawn pressed while a writing view's drawer is open (the page says so); a read copy's word changes nothing.
  const pressed = () => o.buttons.find((x) => x.id === 'ask').pressed === true
  o.connect(WRITER)
  o.send({ type: 'drawer', open: true }, READER)
  assert.equal(pressed(), false)
  o.send({ type: 'drawer', open: true }, OWNER)
  await until(pressed)
  o.send({ type: 'drawer', open: false }, WRITER)
  await until(() => !pressed())
  o.send({ type: 'drawer', open: 'yes' }, OWNER)
  assert.equal(pressed(), false)
  await b.h.stop()
})

test('the window\'s read state follows ✓ / ◉ on an open window, in every copy', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.done, OWNER, READER)
  assert.equal(kitView(o, 'c-owner').state.unread, true)
  const read = (await itemButtons(b, ID.done, 'bronos.gmail')).find((x) => x.id === 'markRead')
  await press(read, OWNER)
  for (const c of ['c-owner', 'c-read']) assert.deepEqual(ownMessages(o, c, 'read').at(-1), { type: 'read', unread: false })
  // A copy that connects later has it in the state.
  o.connect(WRITER)
  await until(() => kitView(o, 'c-write').phase === 'ready')
  assert.equal(kitView(o, 'c-write').state.unread, false)
  // Mark unread from the panel: back, everywhere.
  await b.ctx.sendPanel({ type: 'markUnread', id: ID.done })
  for (const c of ['c-owner', 'c-read', 'c-write']) await until(() => (ownMessages(o, c, 'read').at(-1) || {}).unread === true)
  await b.h.stop()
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
    assert.doesNotMatch(code, /\.announce\(/, f)
  }
  // At run time: the mail windows of Jira mail (a key in the subject, one in a body), on a new app and an older one.
  for (const oldApp of [false, true]) {
    const b = await signedIn({ oldApp, jira: withFrom({ openIssueError: 'refused' }) })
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

test('◉ Mark unread on Jira\'s window of a mail: the app shows "Marked unread" in the clicking view (the run\'s notice)', async () => {
  const b = await signedIn({ jira: withFrom() })
  await b.ctx.sendPanel({ type: 'open', id: ID.mention })
  const read = (await itemButtons(b, ID.mention)).find((x) => x.id === 'markRead')
  await press(read, OWNER)
  // Mark read is done once its press resolves (the run awaits the write), so the item offers ◉ now.
  const unread = (await itemButtons(b, ID.mention)).find((x) => x.id === 'markUnread')
  assert.ok(unread, 'the item is read now')
  assert.deepEqual(await press(unread, OWNER), { notice: 'Marked unread' })
  await b.h.stop()
})
