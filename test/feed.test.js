'use strict'
// The `inbox-feed` service (v2, 0.5.0): the pure mapping (fields, labels, caps, alert threads and groups, the
// diff), the host's snapshot from its cache in each state, act with a foreign id or an action the
// item lacks, the item / gone / sync events after a poll, a mark, a sign-in and an error, and an app
// without `useAll`, `slots` or `overlay.buttons` (an older app); alert groups as one item each (alertGroupsInInbox).
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const F = require('../dist/lib/feed')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeJiraService, kitView, tokens, fixture, picture, json, NOW, T, ME, OWNER, READER } = require('./fakes')

const CLIENT_FILE = JSON.stringify(fixture('client_secret.json'))

// ---- lib/feed.js ----

const msgOf = (o) => ({ id: 'm0', address: 'ann@example.com', from: 'Ann Smith', to: `Me <${ME}>`, cc: '', subject: 'Hello', snippet: '', unread: true, at: NOW, labels: ['INBOX', 'UNREAD'], ...o })
function thread(id, o = {}) {
  return { id, messages: [msgOf({ id: 'm1', ...o.first }), msgOf({ id: 'newest', ...o.latest })] }
}
const threadRow = (id, o = {}) => ({ id, kind: 'thread', lane: o.lane || 'unread', at: NOW, unread: true, verdict: null, thread: thread(id, o) })

test('threadItem: every field of the contract; rev is the newest message, from the lead', () => {
  const t = thread('t1', { first: { subject: 'Re: Q4   budget', from: 'Ann Smith' }, latest: { subject: 'Re: Q4   budget', from: 'Ann Smith', id: 'm9', snippet: 'See  the\nnumbers', at: NOW - 5, labels: ['INBOX', 'UNREAD', 'IMPORTANT', 'STARRED', 'CATEGORY_UPDATES', 'Label_7', 'SENT'] } })
  const it = F.threadItem(t, { me: ME, labelNames: { Label_7: 'Projects/Q4' } })
  assert.deepEqual(it, {
    id: 't1',
    rev: 'm9',
    title: 'Re: Q4 budget',
    time: NOW - 5,
    read: false,
    place: { kind: 'folder', name: 'Inbox' },
    actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }],
    preview: 'See the numbers',
    from: { name: 'Ann Smith', address: 'ann@example.com' },
    to: 'direct',
    labels: ['important', 'starred', 'category:updates', 'Projects/Q4'],
  })
})

test('threadItem: a read thread offers markUnread; to is direct, cc or group; unknown without the person\'s address', () => {
  const read = thread('t', { first: { unread: false }, latest: { unread: false } })
  const it = F.threadItem(read, { me: ME })
  assert.equal(it.read, true)
  assert.deepEqual(it.actions.map((a) => a.id), ['open', 'markUnread'])
  assert.equal(F.threadItem(thread('t', { latest: { to: 'Bob <bob@example.com>', cc: ME } }), { me: ME }).to, 'cc')
  assert.equal(F.threadItem(thread('t', { latest: { to: 'list@example.com' } }), { me: ME }).to, 'group')
  assert.ok(!('to' in F.threadItem(thread('t'), { me: '' })))
  assert.ok(!('mentionsMe' in it))
  assert.equal(F.threadItem({ id: 'x', messages: [] }), null)
})

test('threadItem: caps (title 300, preview 1000, name 120, labels 20 of 40), unknown user labels dropped, jira and alert labels added, no duplicates', () => {
  const ids = Array.from({ length: 30 }, (_, k) => `Label_${k}`)
  const names = Object.fromEntries(ids.map((id, k) => [id, `${k % 2 ? 'x' : 'y'}`.repeat(60) + k]))
  const t = thread('t', { first: { subject: 's'.repeat(1000), from: 'f'.repeat(500) }, latest: { snippet: 'p'.repeat(5000), labels: [...ids, 'Label_unknown'] } })
  const it = F.threadItem(t, { me: ME, labelNames: names, jiraKeys: new Map([['t', 'ABC-2']]), alert: 'HighCPU' })
  assert.ok(it.title.length <= 300 && it.preview.length <= 1000 && it.from.name.length <= 120)
  assert.ok(it.labels.length <= 20 && it.labels.every((l) => l.length >= 1 && l.length <= 40))
  const small = F.threadItem(thread('t', { latest: { labels: ['INBOX', 'IMPORTANT', 'UNREAD'] } }), { me: ME, jiraKeys: new Map([['t', 'ABC-2']]), alert: 'HighCPU' })
  assert.deepEqual(small.labels, ['important', 'alert', 'alert:HighCPU', 'jira:ABC-2'])
  assert.deepEqual(F.threadItem(thread('t'), { me: ME, alert: true }).labels, ['alert'])
})

test('feedItems: threads of every lane, an alert group as one item per thread, newest first, deduplicated, limit cuts', () => {
  const group = { id: 'alert:HighCPU', name: 'HighCPU', threadIds: ['a1', 'a2'] }
  const rows = [
    threadRow('old', { latest: { at: 1 } }),
    threadRow('read', { lane: 'read', first: { unread: false }, latest: { unread: false, at: 50 } }),
    { id: group.id, kind: 'alert', lane: 'alerts', at: NOW, unread: true, group },
    threadRow('plain-alert', { lane: 'alerts', latest: { at: 7 } }),
  ]
  const threads = { a1: thread('a1', { latest: { at: 100 } }), a2: thread('a2', { latest: { at: 90 } }), gone: thread('gone') }
  const out = F.feedItems(rows, { me: ME, threads })
  assert.deepEqual(out.map((i) => i.id), ['a1', 'a2', 'read', 'plain-alert', 'old'])
  assert.deepEqual(out[0].labels, ['alert', 'alert:HighCPU'])
  assert.deepEqual(out[3].labels, ['alert'])
  assert.equal(out[2].read, true)
  assert.equal(F.feedItems(rows, { me: ME, threads, limit: 2 }).length, 2)
  assert.deepEqual(F.feedItems([rows[0], rows[0]], { me: ME }).length, 1)
  // `only`: the same item as in the whole list, nothing else built.
  assert.deepEqual(F.feedItems(rows, { me: ME, threads, only: 'a2' }), [out[1]])
  assert.deepEqual(F.feedItems(rows, { me: ME, threads, only: 'nope' }), [])
  const noThread = F.feedItems([rows[2]], { me: ME, threads: {} })
  assert.deepEqual(noThread, [])
  assert.equal(F.feedItems(Array.from({ length: 1200 }, (_, k) => threadRow(`t${k}`, { latest: { at: k + 1 } })), { me: ME }).length, 1000)
})

const groupOf = (o = {}) => ({ id: 'alert:HighCPU', name: 'HighCPU', nodes: ['node1', 'node2'], count: 3, firing: 2, resolved: false, at: 100, threadIds: ['a1', 'a2'], latest: msgOf({ id: 'g-newest', address: 'alerts@example.com', from: 'Grafana', subject: '[FIRING:1] HighCPU', snippet: 'Firing  now', at: 100 }), ...o })

test('groupItem: the panel\'s row as one item: title, newest alert as rev and from, unread, open and markRead only, the badge facts as labels', () => {
  const it = F.groupItem(groupOf())
  assert.deepEqual(it, {
    id: 'alert:HighCPU',
    rev: 'g-newest',
    title: 'HighCPU: node1, node2',
    time: 100,
    read: false,
    place: { kind: 'folder', name: 'Inbox' },
    actions: [{ id: 'open', label: 'Open' }, { id: 'markRead', label: 'Mark read' }],
    preview: 'Firing now',
    from: { name: 'Grafana', address: 'alerts@example.com' },
    labels: ['alert', 'alert:HighCPU', 'firing', 'count:3', 'firing:2'],
  })
  assert.deepEqual(it, structuredClone(it))
  assert.deepEqual(F.groupItem(groupOf({ resolved: true, firing: 0, count: 1 })).labels, ['alert', 'alert:HighCPU', 'resolved', 'count:1', 'firing:0'])
  // A new firing is a new newest message: the rev changes, which brings back an item Inbox marked Done.
  assert.notEqual(F.groupItem(groupOf({ latest: msgOf({ id: 'g-later', at: 200 }), at: 200 })).rev, it.rev)
  assert.equal(F.groupItem(groupOf({ latest: null })), null)
})

test('groupItemId: alert:<name> while it fits 200 characters, else the name cut with a hash of the whole name', () => {
  assert.equal(F.groupItemId('HighCPU'), 'alert:HighCPU')
  const fits = 'x'.repeat(194)
  assert.equal(F.groupItemId(fits), `alert:${fits}`)
  const a = F.groupItemId(`${'y'.repeat(199)}A`)
  const b = F.groupItemId(`${'y'.repeat(199)}B`)
  assert.equal(a.length, 200)
  assert.match(a, /^alert:y+~[a-f0-9]{16}$/)
  assert.notEqual(a, b, 'two long names stay two items')
  const astral = F.groupItemId(`${'z'.repeat(176)}${'😀'.repeat(20)}`)
  assert.ok(!/[\ud800-\udbff]~/.test(astral), 'no half character before the hash')
  assert.equal(F.groupItem(groupOf({ name: 'q'.repeat(200) })).id.length, 200)
})

test('feedItems with groups: one item per alert group, plain alert threads and the rest stay per thread; only matches a group id', () => {
  const group = groupOf({ at: 95 })
  const rows = [
    threadRow('old', { latest: { at: 1 } }),
    { id: group.id, kind: 'alert', lane: 'alerts', at: 95, unread: true, group },
    threadRow('plain-alert', { lane: 'alerts', latest: { at: 7 } }),
  ]
  const threads = { a1: thread('a1', { latest: { at: 100 } }), a2: thread('a2', { latest: { at: 90 } }) }
  const out = F.feedItems(rows, { me: ME, threads, groups: true })
  assert.deepEqual(out.map((i) => i.id), ['alert:HighCPU', 'plain-alert', 'old'])
  assert.deepEqual(out[1].labels, ['alert'])
  assert.deepEqual(F.feedItems(rows, { me: ME, threads, groups: true, only: 'alert:HighCPU' }), [out[0]])
  assert.deepEqual(F.feedItems(rows, { me: ME, threads, groups: true, only: 'a1' }), [], 'a grouped thread is no item of its own')
  // Off (groups absent or false): the 0.5.0 feed, one item per thread of the group.
  assert.deepEqual(F.feedItems(rows, { me: ME, threads, groups: false }).map((i) => i.id), ['a1', 'a2', 'plain-alert', 'old'])
})

test('diffFeed: new and changed (each field) are items, missing ids are gone, a no-op is nothing', () => {
  const base = F.threadItem(thread('t', { latest: { snippet: 'a' } }), { me: ME })
  const other = F.threadItem(thread('u'), { me: ME })
  assert.deepEqual(F.diffFeed([base, other], [base, other]), { items: [], gone: [] })
  assert.deepEqual(F.diffFeed([], [base]), { items: [base], gone: [] })
  assert.deepEqual(F.diffFeed(new Map([['t', base], ['u', other]]), [base]), { items: [], gone: ['u'] })
  const changes = [
    (i) => ({ ...i, rev: 'zz' }),
    (i) => ({ ...i, title: 'new' }),
    (i) => ({ ...i, preview: 'new' }),
    (i) => ({ ...i, time: i.time + 1 }),
    (i) => ({ ...i, read: !i.read }),
    (i) => ({ ...i, to: 'cc' }),
    (i) => ({ ...i, labels: ['starred'] }),
    (i) => ({ ...i, from: { name: 'Bob' } }),
    (i) => ({ ...i, actions: [{ id: 'open', label: 'Open' }] }),
    (i) => ({ ...i, place: { kind: 'folder', name: 'Other' } }),
  ]
  for (const mutate of changes) {
    const next = mutate(base)
    assert.deepEqual(F.diffFeed([base], [next]), { items: [next], gone: [] })
  }
  // key order does not matter
  const reordered = Object.fromEntries(Object.entries(base).reverse())
  assert.deepEqual(F.diffFeed([base], [reordered]).items, [])
})

test('goneChunks: at most 500 ids to an event', () => {
  assert.deepEqual(F.goneChunks([]), [])
  assert.deepEqual(F.goneChunks(Array.from({ length: 1001 }, (_, k) => String(k))).map((c) => c.length), [500, 500, 1])
})

test('scopeLine: from the settings, a hidden lane left out, at most 120 characters', () => {
  assert.equal(F.scopeLine({ lanes: { unread: true, alerts: true, read: true }, unreadDays: 14, readDays: 2, alertSenders: [] }), 'unread of the last 14 days + read of the last 2 days')
  assert.equal(F.scopeLine({ lanes: { unread: true, read: false }, unreadDays: 3, readDays: 2, alertSenders: [] }), 'unread of the last 3 days')
  assert.equal(F.scopeLine({ lanes: { unread: false, alerts: false, read: true }, unreadDays: 3, readDays: 2, alertSenders: [] }), 'read of the last 2 days')
  assert.match(F.scopeLine({ lanes: { unread: false, alerts: false, read: false }, unreadDays: 3, readDays: 2 }), /^nothing/)
})

// ---- the host ----

const ID = { jira: '18f0a1b2c3d4e5b2' }
function jiraThread() {
  const html = '<p>Ann Smith mentioned you on a work item ABC-2 Rotate keys</p>'
  return {
    id: ID.jira,
    historyId: '1100',
    messages: [
      {
        id: `${ID.jira}01`,
        threadId: ID.jira,
        labelIds: ['UNREAD', 'INBOX'],
        snippet: 'Ann Smith mentioned you on a work item ABC-2 Rotate keys',
        historyId: '900',
        internalDate: String(NOW - 3600000),
        payload: { partId: '', mimeType: 'text/html', filename: '', headers: [{ name: 'From', value: 'Acme Jira <jira@acme.atlassian.net>' }, { name: 'To', value: 'Me <me@example.com>' }, { name: 'Subject', value: '[Acme] (ABC-2) Rotate keys' }], body: { size: html.length, data: Buffer.from(html).toString('base64url') } },
      },
    ],
  }
}

function boot(opts = {}) {
  const reg = tokens()
  const base = Object.fromEntries(Object.entries({ t1: T.t1, t2: T.t2, t3: T.t3, a1: T.a1, a2: T.a2, a3: T.a3, c1: T.c1 }).map(([k, id]) => [id, fixture(`thread-${k}.json`)]))
  const threads = opts.jira ? { ...base, [ID.jira]: jiraThread() } : base
  const lists = { unread: [T.t1, T.t2, ...(opts.jira ? [ID.jira] : [])], alerts: [T.a1, T.a2, T.a3], read: [T.t3] }
  const gmail = fakeGmail({ tokens: reg, threads, lists, ...(opts.gmail || {}) })
  const ctx = fakeCtx({ project: { alertSenders: ['alerts@example.com'], ...(opts.project || {}) }, oauth: fakeOAuth(reg), triage: opts.triage === undefined ? fakeTriage() : opts.triage, jira: opts.jira ? fakeJiraService({ issues: { 'ABC-2': { mine: true, done: false } } }) : null, overlayRefuse: opts.overlayRefuse })
  let clock = NOW
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => clock, setTimeout: () => 0, clearTimeout: () => {}, cliWaitMs: 3000, imageWaitMs: 50, overlaySettleMs: 10, ...(opts.io || {}) })
  return { gmail, ctx, h, feed: ctx.provided['inbox-feed'], tick: (ms) => (clock += ms) }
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


const lastOf = (b, ev) => b.ctx.emitted.filter((e) => e.event === ev)
const events = (b) => b.ctx.emitted.filter((e) => e.name === 'inbox-feed')

test('the plugin provides inbox-feed v2 with the contract\'s methods and describes itself with its scope', async () => {
  const { feed, h } = boot({ project: { unreadDays: 7, readDays: 3 } })
  assert.deepEqual(Object.keys(feed).sort(), ['act', 'content', 'describe', 'features', 'snapshot'])
  assert.deepEqual(await feed.describe(), { label: 'Mail', badge: 'MAIL', color: 'red', kind: 'mail', scope: 'unread of the last 7 days + read of the last 3 days' })
  assert.deepEqual(await feed.features(), ['content', 'forwarded'])
  await h.stop()
})

test('snapshot, signed in, alert groups off: the unread and read threads and the alert threads from the cache, no API call, plain data', async () => {
  const { feed, gmail, h } = await signedIn({ project: { alertGroupsInInbox: false } })
  const calls = gmail.calls.length
  const r = await feed.snapshot()
  assert.equal(gmail.calls.length, calls, 'answered from the cache')
  assert.equal(r.state, 'ok')
  assert.equal(r.message, undefined)
  assert.equal(r.asOf, NOW)
  assert.deepEqual(r, structuredClone(r))
  const byId = Object.fromEntries(r.items.map((i) => [i.id, i]))
  for (const id of [T.t1, T.t2, T.t3, T.a1, T.a2, T.a3]) assert.ok(byId[id], id)
  assert.ok(!('alert:HighCPU' in byId), 'no alert groups in the feed')
  assert.equal(byId[T.t1].rev, '18f0a1b2c3d4e503', 'the newest message of the thread')
  assert.equal(byId[T.t1].title, 'Re: Q4 budget')
  assert.equal(byId[T.t1].from.name, 'Ann Smith')
  assert.equal(byId[T.t1].to, 'direct')
  assert.equal(byId[T.t1].read, false)
  assert.deepEqual(byId[T.t1].place, { kind: 'folder', name: 'Inbox' })
  assert.ok(byId[T.t1].labels.includes('important'))
  assert.equal(byId[T.t3].read, true)
  assert.deepEqual(byId[T.t3].actions.map((a) => a.id), ['open', 'markUnread'])
  assert.ok(byId[T.a1].labels.includes('alert') && byId[T.a1].labels.some((l) => l.startsWith('alert:')))
  assert.ok(!byId[T.t1].labels.includes('alert'))
  assert.ok(r.items.every((i) => i.time > 0))
  assert.deepEqual(r.items.map((i) => i.time), [...r.items.map((i) => i.time)].sort((a, b) => b - a))
  await h.stop()
})

test('snapshot: user label names are read once a poll ends and join the labels', async () => {
  const b = await signedIn()
  await until(() => b.h.S.labels)
  const t1 = (await b.feed.snapshot()).items.find((i) => i.id === T.t1)
  assert.ok(t1.labels.length >= 2, 'a user label by name next to important')
  await b.h.stop()
})

test('snapshot: a hidden Read lane leaves the read thread out; Jira mail carries jira:KEY', async () => {
  const hidden = await signedIn({ project: { lanes: { read: false } } })
  assert.ok(!(await hidden.feed.snapshot()).items.some((i) => i.id === T.t3))
  await hidden.h.stop()
  const b = await signedIn({ jira: true })
  const it = (await b.feed.snapshot()).items.find((i) => i.id === ID.jira)
  assert.ok(it.labels.includes('jira:ABC-2'))
  await b.h.stop()
})

test('snapshot, not set up or signed out: state signedOut with a message and no items', async () => {
  const b = boot()
  await b.h.ready
  const r = await b.feed.snapshot()
  assert.equal(r.state, 'signedOut')
  assert.ok(r.message && r.message.length <= 300)
  assert.deepEqual(r.items, [])
  await b.h.stop()
})

test('snapshot, signed out after having mail: the last cached items still come; a failed poll gives error with them', async () => {
  const b = await signedIn()
  b.h.S.error = 'Gmail said:\nboom'
  const e = await b.feed.snapshot()
  assert.equal(e.state, 'error')
  assert.equal(e.message, 'Gmail said: boom')
  assert.ok(e.items.length > 0)
  b.h.S.error = null
  b.h.auth.status = () => ({ signedIn: false, signedOutReason: 'Your Google sign-in expired.' })
  const r = await b.feed.snapshot()
  assert.equal(r.state, 'signedOut')
  assert.equal(r.message, 'Your Google sign-in expired.')
  assert.ok(r.items.length > 0)
  await b.h.stop()
})

test('act refuses a foreign id, a bad argument and an action the item lacks; nothing reaches Gmail', async () => {
  const b = await signedIn()
  const calls = b.gmail.calls.length
  for (const bad of [undefined, null, 5, {}, '', '../x', 'alert:Nope', T.a1, 'ffffffffffffffff']) {
    const r = await b.feed.act(bad, 'markRead')
    assert.equal(r.ok, false, String(bad))
    assert.match(r.message, /^gmail: /)
  }
  assert.equal((await b.feed.act(T.t1, 'markUnread')).ok, false, 'an unread thread has no markUnread')
  assert.equal((await b.feed.act(T.t3, 'markRead')).ok, false, 'a read thread has no markRead')
  assert.equal((await b.feed.act(T.t1, 'done')).ok, false)
  assert.equal((await b.feed.act(T.t1, 7)).ok, false)
  assert.equal(b.gmail.calls.length, calls)
  assert.deepEqual(b.gmail.state.modifies, [])
  await b.h.stop()
})

test('act markRead: the existing write path (the UNREAD label), then the item is read; markUnread brings it back', async () => {
  const b = await signedIn()
  const r = await b.feed.act(T.t1, 'markRead')
  assert.deepEqual(r, { ok: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.t1])
  assert.deepEqual(b.gmail.state.modifies[0].body, { removeLabelIds: ['UNREAD'] })
  const it = (await b.feed.snapshot()).items.find((i) => i.id === T.t1)
  assert.equal(it.read, true)
  assert.deepEqual(it.actions.map((a) => a.id), ['open', 'markUnread'])
  assert.deepEqual(await b.feed.act(T.t3, 'markUnread'), { ok: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies[1].body, { addLabelIds: ['UNREAD'] })
  await b.h.stop()
})

test('alert groups off: act markRead on a thread of an alert group works (the thread is its own item), the group is no item', async () => {
  const b = await signedIn({ project: { alertGroupsInInbox: false } })
  assert.equal((await b.feed.act('alert:HighCPU', 'markRead')).ok, false)
  assert.deepEqual(await b.feed.act(T.a1, 'markRead'), { ok: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.a1])
  await b.h.stop()
})

test('act: a Gmail refusal comes back as { ok: false, message } and the item stays unread', async () => {
  const b = await signedIn({ gmail: { fail: { [`modify:${T.t1}`]: 500 } } })
  const r = await b.feed.act(T.t1, 'markRead')
  assert.equal(r.ok, false)
  assert.ok(r.message.length > 0 && r.message.length <= 300)
  assert.equal((await b.feed.snapshot()).items.find((i) => i.id === T.t1).read, false)
  await b.h.stop()
})

test('act open: the mail window opens the way a row click does', async () => {
  const b = await signedIn()
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  // act answers once the window is up: the read goes on after it.
  await until(() => b.ctx.overlays.length === 1)
  const o = b.ctx.overlays[0]
  assert.equal(o.spec.file, 'panels/thread.html')
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  assert.ok(b.gmail.calls.some((c) => c.path.endsWith(`/threads/${T.t2}`) && /format=full/.test(c.url)))
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [], 'opening marks nothing read')
  await b.h.stop()
})

test('act open with Inbox\'s closeOnAction: false marks the overlay\'s data; true, junk or none leave it out', async () => {
  const b = await signedIn()
  const typeOf = async (...opts) => {
    const n = b.ctx.overlays.length
    assert.deepEqual(await b.feed.act(T.t2, 'open', ...opts), { ok: true })
    await until(() => b.ctx.overlays.length > n)
    const type = b.ctx.overlays[n].spec.type
    // The window is reused while open (focused, its type kept): closed, so the next act opens a new one.
    b.ctx.overlays[n].close()
    await new Promise((r) => setImmediate(r))
    return type
  }
  assert.deepEqual(await typeOf({ closeOnAction: false }), { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t2, closeOnAction: false } })
  for (const opts of [[], [{ closeOnAction: true }], [{ closeOnAction: 'false' }], [null], ['no']]) {
    assert.deepEqual(await typeOf(...opts), { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t2 } }, JSON.stringify(opts))
  }
  await b.h.writesIdle()
  await b.h.stop()
})

test('act open settles once the window is up, not when the person closes it; a later failure is the window\'s error page and a notice', async () => {
  // The read of T.t1 is slow: it fails after the window counted as up (the settle time).
  let slow = false
  const routes = async (u) => {
    if (slow && u.pathname.endsWith(`/threads/${T.t1}`)) await new Promise((r) => setTimeout(r, 300))
    return null
  }
  const b = await signedIn({ gmail: { routes } })
  const late = new Promise((r) => setTimeout(() => r('late'), 1000))
  assert.deepEqual(await Promise.race([b.feed.act(T.t2, 'open'), late]), { ok: true })
  // The thread read fails after the window started (gone at Google): act already answered ok, the window and the panel say why.
  delete b.gmail.threads[T.t1]
  slow = true
  assert.deepEqual(await Promise.race([b.feed.act(T.t1, 'open'), late]), { ok: true })
  const o = b.ctx.overlays[1]
  o.connect(OWNER)
  await until(() => b.h.S.notice && b.h.S.notice.kind === 'error')
  assert.match(b.h.S.notice.text, /^Could not open the mail: /)
  await until(() => kitView(o, 'c-owner').phase === 'failed')
  assert.match(kitView(o, 'c-owner').failed.message, /^Could not load this mail: /)
  await b.h.stop()
})

// Round-3/4 reviews: an open that ended without anything on screen answered ok. Main's refusal (3 open, 10 a
// minute) rejects the handle's result a moment later; a start that throws is one too.
test('act open: the app refusing the window is the act\'s refusal with its reason, and nothing is marked read', async () => {
  const b = await signedIn({ project: { markReadOnOpen: true }, overlayRefuse: 'overlay: bronos.gmail already has 3 overlays open' })
  const r = await b.feed.act(T.t2, 'open')
  assert.equal(r.ok, false)
  assert.match(r.message, /^gmail: Cannot open the mail: overlay: bronos\.gmail already has 3 overlays open/)
  b.ctx.overlay.start = () => {
    throw new Error('overlay: at most 3 open')
  }
  const r2 = await b.feed.act(T.t2, 'open')
  assert.equal(r2.ok, false)
  assert.match(r2.message, /^gmail: Cannot open the mail: overlay: at most 3 open/)
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [], 'a mail never shown stays unread')
  await b.h.stop()
})

// A failed read used to close the loader: a network outage made the overlay flash open and shut with no reason.
// The window shows the error with Try again (the owner's); nothing is marked read until an owner has the mail.
test('act open: a read that fails leaves the error page; Try again opens the mail; nothing is marked read until then', async () => {
  let down = false
  const routes = (u) => {
    if (down && u.pathname.includes(`/threads/${T.t2}`)) throw new TypeError('fetch failed')
    return null
  }
  const b = await signedIn({ gmail: { routes }, project: { markReadOnOpen: true } })
  down = true
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  const o = b.ctx.overlays[0]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'failed')
  assert.deepEqual(kitView(o, 'c-owner').failed, { type: 'cc-kit.failed', message: "Can't reach Gmail: cannot reach gmail.googleapis.com: fetch failed", retry: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [], 'a mail never shown stays unread')
  down = false
  o.send({ type: 'cc-kit.retry' }, OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  await until(() => b.gmail.state.modifies.length === 1)
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.t2], 'shown now: marked read')
  await b.h.stop()
})

test('markReadOnOpen: marked read once an owner\'s copy has the mail; a window only a guest saw, or closed first, marks nothing', async () => {
  const b = await signedIn({ project: { markReadOnOpen: true } })
  // Closed (Esc) before anyone had the mail.
  await b.ctx.sendPanel({ type: 'open', id: T.t2 })
  b.ctx.overlays[0].close()
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [])
  // A guest looking is not the person reading.
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  const o = b.ctx.overlays[1]
  o.connect(READER)
  await until(() => kitView(o, 'c-read').phase === 'ready')
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [])
  // The owner's copy: marked read, once.
  o.connect(OWNER)
  await until(() => b.gmail.state.modifies.length === 1)
  o.disconnect(OWNER)
  o.connect({ ...OWNER, copy: 'c-owner-2' })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.t2])
  await b.h.stop()
})

test('sync: after activate\'s first cached view (signed out here), carrying the state', async () => {
  const b = boot()
  await b.h.ready
  await until(() => lastOf(b, 'sync').length)
  const s = lastOf(b, 'sync')[0]
  assert.equal(s.name, 'inbox-feed')
  assert.equal(s.data.state, 'signedOut')
  assert.deepEqual(s.data.items, [])
  await b.h.stop()
})

test('sync after a sign-in, then items after a poll: the new list is a sync once, then only diffs', async () => {
  const b = await signedIn()
  await b.h.pollNow('test', true)
  const syncs = lastOf(b, 'sync')
  assert.ok(syncs.length >= 2, 'start and the sign-in')
  assert.equal(syncs[0].data.state, 'signedOut')
  assert.equal(syncs[syncs.length - 1].data.state, 'ok')
  assert.ok(lastOf(b, 'item').some((e) => e.data.id === T.t1), 'the first poll\'s threads come as items')
  const n = b.ctx.emitted.length
  await b.h.pollNow('test', true)
  await until(() => true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(b.ctx.emitted.length, n, 'a no-op poll emits nothing')
  await b.h.stop()
})

test('a mark emits an item with the new read state; a thread leaving the scope is gone', async () => {
  const b = await signedIn()
  await new Promise((r) => setTimeout(r, 30))
  const before = b.ctx.emitted.length
  await b.feed.act(T.t1, 'markRead')
  await b.h.writesIdle()
  await new Promise((r) => setTimeout(r, 30))
  const evs = b.ctx.emitted.slice(before)
  const item = evs.find((e) => e.event === 'item' && e.data.id === T.t1)
  assert.ok(item, 'item event')
  assert.equal(item.data.read, true)
  // an alert thread marked read leaves the Alerts lane: gone
  await b.feed.act(T.a3, 'markRead')
  await b.h.writesIdle()
  await new Promise((r) => setTimeout(r, 30))
  const gone = lastOf(b, 'gone')
  assert.ok(gone.some((e) => e.data.ids.includes(T.a3)))
  assert.ok(events(b).every((e) => ['item', 'gone', 'sync'].includes(e.event)), 'no changed event any more')
  await b.h.stop()
})

test('an error is a sync with state error, its recovery a sync with ok', async () => {
  const b = await signedIn()
  await new Promise((r) => setTimeout(r, 30))
  const n = lastOf(b, 'sync').length
  b.h.S.error = 'boom'
  await b.feed.act(T.t1, 'markRead')
  await b.h.writesIdle()
  await new Promise((r) => setTimeout(r, 30))
  const err = lastOf(b, 'sync')[n]
  assert.equal(err.data.state, 'error')
  assert.equal(err.data.message, 'boom')
  assert.ok(err.data.items.length > 0, 'the last known list comes with it')
  await b.h.pollNow('test', true)
  await new Promise((r) => setTimeout(r, 30))
  const syncs = lastOf(b, 'sync')
  assert.equal(syncs[syncs.length - 1].data.state, 'ok')
  await b.h.stop()
})

test('an app before 0.9.7 (services has no useAll, emit may be missing): still activates and provides; a throwing emit is harmless', async () => {
  const ctx = fakeCtx({ project: {}, triage: fakeTriage() })
  assert.equal(ctx.services.useAll, undefined)
  assert.equal(ctx.slots, undefined)
  assert.equal(ctx.overlay.buttons, undefined)
  const exportsHost = require('../dist/host')
  exportsHost.activate(ctx)
  assert.ok(ctx.provided['inbox-feed'], 'provides without useAll')
  assert.equal((await ctx.provided['inbox-feed'].describe()).label, 'Mail')
  assert.equal((await ctx.provided['inbox-feed'].snapshot()).state, 'signedOut')
  await exportsHost.deactivate()
  const ctx2 = fakeCtx({ project: {}, triage: fakeTriage() })
  ctx2.services.emit = () => {
    throw new Error('no such service')
  }
  const h = host._start(ctx2, { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} })
  await h.ready
  await h.pollNow('x')
  await h.stop()
  const ctx3 = fakeCtx({ project: {}, triage: fakeTriage() })
  delete ctx3.services.emit
  const h3 = host._start(ctx3, { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {} })
  await h3.ready
  await h3.pollNow('x')
  await h3.stop()
})

// ---- alert groups in the feed (alertGroupsInInbox, on by default) ----

test('snapshot, alert groups on (the default): one item per group as the panel shows it; a plain alert thread stays its own item', async () => {
  const { feed, h } = await signedIn()
  const r = await feed.snapshot()
  const byId = Object.fromEntries(r.items.map((i) => [i.id, i]))
  assert.ok(!byId[T.a1] && !byId[T.a2], 'the grouped threads are no items of their own')
  assert.ok(byId[T.a3], 'a plain alert-sender thread is still an item')
  const g = byId['alert:HighCPU']
  assert.ok(g)
  assert.match(g.title, /^HighCPU: node1/)
  assert.equal(g.rev, '18f0a1b2c3d4e5b3', 'the newest alert message of the group')
  assert.equal(g.read, false)
  assert.equal(g.from.address, 'alerts@example.com')
  assert.deepEqual(g.actions.map((a) => a.id), ['open', 'markRead'])
  assert.ok(g.labels.includes('alert') && g.labels.includes('alert:HighCPU') && g.labels.includes('resolved') && g.labels.includes('count:3'))
  await h.stop()
})

test('alert groups on: act markRead marks every thread of the group read, then the group is gone; markUnread is refused', async () => {
  const b = await signedIn()
  assert.equal((await b.feed.act('alert:HighCPU', 'markUnread')).ok, false)
  await new Promise((r) => setTimeout(r, 30))
  assert.deepEqual(await b.feed.act('alert:HighCPU', 'markRead'), { ok: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id).sort(), [T.a1, T.a2].sort())
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(lastOf(b, 'gone').some((e) => e.data.ids.includes('alert:HighCPU')), 'no unread member left: gone')
  assert.ok(!(await b.feed.snapshot()).items.some((i) => i.id === 'alert:HighCPU'))
  await b.h.stop()
})

test('alert groups on: act open opens the group the way its row does (all its threads on one page)', async () => {
  const b = await signedIn()
  assert.deepEqual(await b.feed.act('alert:HighCPU', 'open'), { ok: true })
  await until(() => b.gmail.calls.some((c) => c.path.endsWith(`/threads/${T.a1}`) && /format=full/.test(c.url)))
  await until(() => b.gmail.calls.some((c) => c.path.endsWith(`/threads/${T.a2}`) && /format=full/.test(c.url)))
  const o = b.ctx.overlays[b.ctx.overlays.length - 1]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  // One mail on the page: the group's newest (its thread only), under its own subject.
  assert.match(kitView(o, 'c-owner').state.html, /^<h1>\[RESOLVED|^<h1>\[FIRING/)
  assert.doesNotMatch(kitView(o, 'c-owner').state.html, /threads of this alert/)
  assert.deepEqual(o.spec.type, { name: 'inbox-item', data: { source: 'bronos.gmail', id: 'alert:HighCPU' } })
  await b.h.writesIdle()
  await b.h.stop()
})

test('alert groups on: a new firing changes the group\'s rev (an item event), so an item Inbox marked Done comes back', async () => {
  const b = await signedIn()
  await new Promise((r) => setTimeout(r, 30))
  const before = (await b.feed.snapshot()).items.find((i) => i.id === 'alert:HighCPU')
  const t = b.gmail.threads[T.a1]
  const last = t.messages[t.messages.length - 1]
  const fresh = structuredClone(last)
  fresh.id = '18f0a1b2c3d4e5c9'
  fresh.internalDate = String(NOW + 60000)
  t.messages.push(fresh)
  b.gmail.state.historyId = '1500'
  t.historyId = '1500'
  const n = b.ctx.emitted.length
  await b.h.pollNow('test', true)
  await new Promise((r) => setTimeout(r, 30))
  const ev = b.ctx.emitted.slice(n).find((e) => e.event === 'item' && e.data.id === 'alert:HighCPU')
  assert.ok(ev, 'the group comes as an item')
  assert.equal(ev.data.rev, '18f0a1b2c3d4e5c9')
  assert.notEqual(ev.data.rev, before.rev)
  await b.h.stop()
})

test('alert groups: switching the setting is a sync with the other ids; off is the per-thread feed', async () => {
  const b = await signedIn()
  await new Promise((r) => setTimeout(r, 30))
  const n = lastOf(b, 'sync').length
  await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], alertGroupsInInbox: false })
  const off = lastOf(b, 'sync')[n]
  assert.ok(off, 'a sync, so Inbox drops the group id at once')
  const offIds = off.data.items.map((i) => i.id)
  assert.ok(offIds.includes(T.a1) && offIds.includes(T.a2) && !offIds.includes('alert:HighCPU'))
  await b.h.S.polling
  await new Promise((r) => setTimeout(r, 30))
  const m = lastOf(b, 'sync').length
  await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], alertGroupsInInbox: true })
  const on = lastOf(b, 'sync')[m]
  assert.ok(on.data.items.some((i) => i.id === 'alert:HighCPU') && !on.data.items.some((i) => i.id === T.a1))
  await b.h.S.polling
  // Another setting changed: no sync of its own.
  await new Promise((r) => setTimeout(r, 30))
  const k = lastOf(b, 'sync').length
  await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], alertGroupsInInbox: true, rowsPerLane: 5 })
  assert.equal(lastOf(b, 'sync').length, k)
  await b.h.S.polling
  await b.h.stop()
})


// ---- content(id) (0.9.0; docs/design.md "Full items for other plugins") ----

const b64 = (s) => Buffer.from(s).toString('base64url')
/** The fake's full T.t1 (what Gmail answers now), its newest message (the item's rev) with this HTML body and these parts. */
function newestBody(b, html, extra = []) {
  const t = b.gmail.threads[T.t1]
  const m = t.messages[t.messages.length - 1]
  m.payload = { partId: '', mimeType: 'multipart/related', filename: '', headers: m.payload.headers, body: { size: 0 }, parts: [{ partId: '0', mimeType: 'text/html', filename: '', headers: [{ name: 'Content-Type', value: 'text/html; charset="UTF-8"' }], body: { size: html.length, data: b64(html) } }, ...extra] }
  return m
}
/** A picture that is whole at both ends (the content check), `size` bytes. */
function whole(type, size = 64) {
  const tail = { png: Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]), jpeg: Buffer.from([0xff, 0xd9]), gif: Buffer.from([0x3b]), webp: Buffer.alloc(0) }[type]
  const buf = Buffer.concat([picture(type, size - tail.length), tail])
  if (type === 'webp') buf.writeUInt32LE(buf.length - 8, 4)
  return buf
}
/**
 * Signed in and T.t1 told (an `item` or a `sync` holding it): content answers only for a rev it
 * told, and after a sign-in the host tells only once the label names are read (emitWithLabels), so asking
 * straight after signedIn() raced that read and got null now and then under load.
 */
async function fed(opts) {
  const b = await signedIn(opts)
  await until(() => events(b).some((e) => (e.event === 'item' && e.data.id === T.t1) || (e.event === 'sync' && e.data.items.some((i) => i.id === T.t1))))
  return b
}
const fullReads = (b) => b.gmail.calls.filter((c) => /\/threads\/[A-Za-z0-9_-]+$/.test(c.path) && c.url.includes('format=full'))
const pic = (partId, o) => ({
  partId,
  mimeType: o.mime,
  filename: o.name || '',
  headers: [...(o.cid ? [{ name: 'Content-ID', value: `<${o.cid}>` }] : []), ...(o.attached ? [{ name: 'Content-Disposition', value: 'attachment' }] : [])],
  body: o.data ? { size: o.data.length, data: o.data.toString('base64url') } : { size: 100, attachmentId: `att${partId}` },
})

test('content: the thread for the rev Inbox was told, oldest first, the reader\'s own message marked, the reply\'s quote gone', async () => {
  const b = await fed()
  newestBody(b, '<div>Please confirm the key rotation by Friday.</div><div class="gmail_quote">On Mon, Me wrote:<blockquote>Sure, working on it.</blockquote></div>')
  const item = (await b.feed.snapshot()).items.find((i) => i.id === T.t1)
  const c = await b.feed.content(T.t1)
  assert.equal(c.rev, item.rev)
  assert.equal(c.parts.length, 3)
  assert.deepEqual(c.parts.map((p) => p.self === true), [false, true, false])
  assert.equal(c.parts[0].from, 'Ann Smith')
  assert.ok(c.parts.every((p, i, a) => typeof p.time === 'number' && (i === 0 || p.time >= a[i - 1].time)))
  assert.equal(c.parts[2].text, 'Please confirm the key rotation by Friday.')
  assert.equal(c.images, undefined)
  assert.deepEqual(c, structuredClone(c), 'plain data')
  await b.h.stop()
})

test('content: the sender\'s footer is cut', async () => {
  const b = await fed()
  newestBody(b, '<div>The Q4 plan is attached; please review it before the meeting.</div><div>You are receiving this email because you subscribed. <a href="https://news.example.com/u">Unsubscribe</a></div>')
  const c = await b.feed.content(T.t1)
  assert.equal(c.parts[2].text, 'The Q4 plan is attached; please review it before the meeting.')
  await b.h.stop()
})

test('content: the newest message\'s pictures, at most 4, bytes checked and copied; one only the quote shows left out; no remote picture fetched', async () => {
  const b = await fed({ gmail: { attachments: { '18f0a1b2c3d4e503': whole('jpeg') } } })
  newestBody(b, '<p>The chart <img src="cid:chart@acme"> and <img src="https://tracker.example.com/p.png" alt="logo"></p><div class="gmail_quote"><blockquote>old <img src="cid:old@acme"></blockquote></div>', [
    pic('1', { mime: 'image/png', cid: 'chart@acme', data: whole('png') }),
    pic('2', { mime: 'image/png', cid: 'old@acme', data: whole('png') }),
    pic('3', { mime: 'image/jpeg', name: 'a.jpg', attached: true }),
    pic('4', { mime: 'image/gif', name: 'b.gif', attached: true, data: whole('gif') }),
    pic('5', { mime: 'image/png', name: 'fake.png', attached: true, data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') }),
    pic('6', { mime: 'image/webp', name: 'c.webp', attached: true, data: whole('webp') }),
  ])
  const c = await b.feed.content(T.t1)
  // Four chosen (the shown inline one first, then attached in order); the fake PNG is dropped alone.
  assert.deepEqual(c.images.map((i) => i.mime), ['image/png', 'image/jpeg', 'image/gif'])
  assert.deepEqual(c.images.map((i) => i.name), ['chart', 'a.jpg', 'b.gif'])
  for (const i of c.images) {
    assert.equal(Object.getPrototypeOf(i.bytes), Uint8Array.prototype, 'a Uint8Array, not a Buffer')
    assert.equal(i.bytes.buffer.byteLength, i.bytes.byteLength, 'its own ArrayBuffer')
  }
  assert.deepEqual(Buffer.from(c.images[1].bytes), whole('jpeg'))
  assert.ok(c.parts[2].text.startsWith('The chart'))
  assert.ok(!b.gmail.calls.some((x) => x.url.includes('tracker.example.com')), 'no remote picture')
  await b.h.stop()
})

test('content answers null for an id it never told, a bad id, signed out and while the poll backs off, without reading Gmail', async () => {
  const b = await fed()
  const before = fullReads(b).length
  assert.equal(await b.feed.content('18f0a1b2c3d4e5ff'), null)
  assert.equal(await b.feed.content(42), null)
  b.h.S.backoffMinutes = 4
  assert.equal(await b.feed.content(T.t1), null)
  b.h.S.backoffMinutes = 0
  const status = b.h.auth.status
  b.h.auth.status = () => ({ signedIn: false, signedOutReason: 'expired' })
  assert.equal(await b.feed.content(T.t1), null)
  b.h.auth.status = status
  assert.equal(fullReads(b).length, before)
  assert.ok(await b.feed.content(T.t1), 'an answer once nothing stands in the way')
  await b.h.stop()
})

test('content: a 429 answers null and holds content reads for 60 s; the poll\'s backoff, error and sync state stay', async () => {
  let busy = false
  const b = await fed({ gmail: { routes: (u) => (busy && u.searchParams.get('format') === 'full' ? json(fixture('error-429.json'), 429) : null) } })
  await new Promise((r) => setTimeout(r, 30))
  const syncs = lastOf(b, 'sync').length
  busy = true
  assert.equal(await b.feed.content(T.t1), null)
  busy = false
  assert.equal(await b.feed.content(T.t1), null, 'held')
  assert.equal(b.h.S.backoffMinutes, 0)
  assert.equal(b.h.S.error, null)
  assert.equal(lastOf(b, 'sync').length, syncs)
  b.tick(60000)
  assert.ok(await b.feed.content(T.t1))
  await b.h.stop()
})

test('content: one at a time (a call meanwhile is null), past the deadline null, at most 30 started a minute', async () => {
  let hold = false
  const b = await fed({ io: { contentWaitMs: 100 }, gmail: { routes: (u, init) => (hold && u.searchParams.get('format') === 'full' ? new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))) : null) } })
  hold = true
  const first = b.feed.content(T.t1)
  assert.equal(await b.feed.content(T.t1), null, 'busy')
  assert.equal(await first, null, 'past the deadline')
  hold = false
  for (let i = 0; i < 29; i++) assert.ok(await b.feed.content(T.t1), `call ${i + 2}`)
  assert.equal(await b.feed.content(T.t1), null, 'the 31st in a minute')
  b.tick(60000)
  assert.ok(await b.feed.content(T.t1))
  await b.h.stop()
})

test('content: a message newer than the told rev is left out (the poll is behind); the rev\'s message gone is null', async () => {
  const b = await fed()
  const t = b.gmail.threads[T.t1]
  const rev = t.messages[t.messages.length - 1].id
  const newer = structuredClone(t.messages[t.messages.length - 1])
  newer.id = '18f0a1b2c3d4e5e9'
  newer.internalDate = String(Number(newer.internalDate) + 60000)
  t.messages.push(newer)
  const c = await b.feed.content(T.t1)
  assert.equal(c.rev, rev)
  assert.equal(c.parts.length, 3)
  t.messages.splice(t.messages.length - 2, 1)
  assert.equal(await b.feed.content(T.t1), null)
  await b.h.stop()
})

test('content of an alert group: only the thread holding its rev\'s message is read', async () => {
  const b = await fed()
  const item = (await b.feed.snapshot()).items.find((i) => i.id === 'alert:HighCPU')
  const before = fullReads(b).length
  const group = b.h.S.view.lanes.flatMap((l) => l.rows).find((r) => r.kind === 'alert' && r.group.name === 'HighCPU').group
  assert.ok(group.threadIds.length > 1, 'a group of several threads')
  const holder = group.threadIds.find((tid) => b.gmail.threads[tid].messages.some((m) => m.id === item.rev))
  const c = await b.feed.content('alert:HighCPU')
  assert.equal(c.rev, item.rev)
  assert.deepEqual(fullReads(b).slice(before).map((x) => x.path.split('/').pop()), [holder])
  assert.ok(c.parts.length >= 1)
  await b.h.stop()
})

test('the share setting: off leaves content out of features() and content answers null; each change is a sync', async () => {
  const b = await fed()
  await new Promise((r) => setTimeout(r, 30))
  const n = lastOf(b, 'sync').length
  await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], shareFullItems: false })
  assert.equal(lastOf(b, 'sync').length, n + 1)
  assert.deepEqual(await b.feed.features(), [])
  await b.h.S.polling
  const before = fullReads(b).length
  assert.equal(await b.feed.content(T.t1), null)
  assert.equal(fullReads(b).length, before, 'nothing read')
  await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], shareFullItems: true })
  assert.equal(lastOf(b, 'sync').length, n + 2)
  assert.deepEqual(await b.feed.features(), ['content', 'forwarded'])
  await b.h.S.polling
  assert.ok(await b.feed.content(T.t1))
  await b.h.stop()
})

test('content: a picture over 700 KiB is left out, one of exactly 700 KiB kept', async () => {
  const b = await fed()
  newestBody(b, '<p>Two photos</p>', [pic('1', { mime: 'image/png', name: 'big.png', attached: true, data: whole('png', 716801) }), pic('2', { mime: 'image/png', name: 'max.png', attached: true, data: whole('png', 716800) })])
  const c = await b.feed.content(T.t1)
  assert.deepEqual(c.images.map((i) => [i.name, i.bytes.byteLength]), [['max.png', 716800]])
  await b.h.stop()
})

test('content: a picture not downloaded by the deadline is left out and the text still answers', async () => {
  const b = await fed({ io: { contentWaitMs: 100 }, gmail: { attachments: { '18f0a1b2c3d4e503': whole('jpeg') }, attachmentDelay: 400 } })
  newestBody(b, '<p>The photo</p>', [pic('1', { mime: 'image/jpeg', name: 'a.jpg', attached: true })])
  const c = await b.feed.content(T.t1)
  assert.equal(c.parts[2].text, 'The photo')
  assert.equal(c.images, undefined)
  await b.h.stop()
})

test('content: the mail window\'s image cache is never written (a second read downloads again)', async () => {
  const b = await fed({ gmail: { attachments: { '18f0a1b2c3d4e503': whole('jpeg') } } })
  newestBody(b, '<p>The photo</p>', [pic('1', { mime: 'image/jpeg', name: 'a.jpg', attached: true })])
  const downloads = () => b.gmail.calls.filter((x) => x.path.includes('/attachments/')).length
  assert.equal((await b.feed.content(T.t1)).images.length, 1)
  assert.equal((await b.feed.content(T.t1)).images.length, 1)
  assert.equal(downloads(), 2)
  await b.h.stop()
})

test('content: a 429 with Retry-After holds content reads that long', async () => {
  let busy = false
  const b = await fed({ gmail: { routes: (u) => (busy && u.searchParams.get('format') === 'full' ? json(fixture('error-429.json'), 429, { 'retry-after': '120' }) : null) } })
  busy = true
  assert.equal(await b.feed.content(T.t1), null)
  busy = false
  b.tick(60000)
  assert.equal(await b.feed.content(T.t1), null, 'still held at 60 s')
  b.tick(60000)
  assert.ok(await b.feed.content(T.t1), 'free at 120 s')
  await b.h.stop()
})

test('content: a picture cut off at its end is dropped alone, whole ones of every type kept', async () => {
  const b = await fed()
  const cutOff = (buf, n = 1) => buf.subarray(0, buf.length - n)
  newestBody(b, '<p>Screenshots</p>', [
    pic('1', { mime: 'image/png', name: 'cut.png', attached: true, data: cutOff(whole('png')) }),
    pic('2', { mime: 'image/png', name: 'ok.png', attached: true, data: whole('png') }),
    pic('3', { mime: 'image/jpeg', name: 'cut.jpg', attached: true, data: cutOff(whole('jpeg')) }),
    pic('4', { mime: 'image/webp', name: 'ok.webp', attached: true, data: whole('webp') }),
  ])
  let c = await b.feed.content(T.t1)
  assert.deepEqual(c.images.map((i) => i.name), ['ok.png', 'ok.webp'])
  newestBody(b, '<p>More</p>', [
    pic('1', { mime: 'image/gif', name: 'cut.gif', attached: true, data: cutOff(whole('gif')) }),
    pic('2', { mime: 'image/gif', name: 'ok.gif', attached: true, data: whole('gif') }),
    pic('3', { mime: 'image/webp', name: 'cut.webp', attached: true, data: cutOff(whole('webp'), 4) }),
    pic('4', { mime: 'image/jpeg', name: 'ok.jpg', attached: true, data: whole('jpeg') }),
  ])
  c = await b.feed.content(T.t1)
  assert.deepEqual(c.images.map((i) => i.name), ['ok.gif', 'ok.jpg'])
  assert.equal(c.parts[2].text, 'More', 'the text kept')
  await b.h.stop()
})

test('content: a mail with no text at all is no parts (not null, which means "not now"); its pictures still come', async () => {
  const b = await fed()
  for (const m of b.gmail.threads[T.t1].messages) {
    m.snippet = ''
    m.payload = { partId: '', mimeType: 'multipart/mixed', filename: '', headers: m.payload.headers, body: { size: 0 }, parts: [] }
  }
  const last = b.gmail.threads[T.t1].messages.at(-1)
  last.payload.parts.push(pic('1', { mime: 'image/png', name: 'only.png', attached: true, data: whole('png') }))
  const c = await b.feed.content(T.t1)
  assert.equal(c.rev, last.id)
  assert.deepEqual(c.parts, [])
  assert.deepEqual(c.images.map((i) => i.name), ['only.png'])
  await b.h.stop()
})


// ---- content(id), Verify round 1 (G1-G9) ----

/** A route that holds the full read of T.t1 until `release()`; `held` resolves once the read is waiting. */
function gate() {
  let open
  let arrived
  const g = { on: false, held: new Promise((r) => (arrived = r)), release: () => open() }
  const wait = new Promise((r) => (open = r))
  g.routes = async (u) => {
    if (g.on && u.pathname.endsWith(`/threads/${T.t1}`) && u.searchParams.get('format') === 'full') {
      arrived()
      await wait
    }
    return null
  }
  return g
}
const within = (p, ms = 2000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('content never settled')), ms))])
/** A message's body sent apart (an attachment id, as Gmail does for a long body). */
const longBody = (m) => {
  m.payload = { partId: '', mimeType: 'text/html', filename: '', headers: m.payload.headers, body: { size: 2000, attachmentId: 'ANGjdJ_long' } }
}

test('G1: sharing turned off, signed out or the host stopped while the read is out: nothing goes', async () => {
  for (const change of ['share', 'signOut', 'stop']) {
    const g = gate()
    const b = await fed({ gmail: { routes: g.routes } })
    g.on = true
    const p = b.feed.content(T.t1)
    await g.held
    if (change === 'share') await b.ctx.changeSettings({ alertSenders: ['alerts@example.com'], shareFullItems: false })
    if (change === 'signOut') b.h.auth.status = () => ({ signedIn: false, signedOutReason: 'expired' })
    if (change === 'stop') void b.h.stop()
    g.release()
    assert.equal(await within(p), null, change)
    await b.h.stop()
  }
})

test('G2: a stalled token wait ends at the deadline and frees the slot', async () => {
  const b = await fed({ io: { contentWaitMs: 100 } })
  const token = b.h.auth.token
  b.h.auth.token = () => new Promise(() => {})
  assert.equal(await within(b.feed.content(T.t1)), null)
  b.h.auth.token = token
  assert.ok(await within(b.feed.content(T.t1)), 'the slot is free again')
  await b.h.stop()
})

test('G3: a 429 on a long body answers null and holds content reads; on a picture, no further downloads and the text answers', async () => {
  let busy = true
  const b = await fed({ gmail: { routes: (u) => (busy && u.pathname.includes('/attachments/') ? json(fixture('error-429.json'), 429) : null), attachments: { '18f0a1b2c3d4e503': whole('jpeg') } } })
  const t = b.gmail.threads[T.t1]
  const saved = t.messages[0].payload
  longBody(t.messages[0])
  assert.equal(await b.feed.content(T.t1), null, 'a long body lost: the text is incomplete')
  busy = false
  assert.equal(await b.feed.content(T.t1), null, 'held')
  t.messages[0].payload = saved
  b.tick(60000)
  busy = true
  newestBody(b, '<p>Four photos</p>', ['1', '2', '3', '4'].map((p) => pic(p, { mime: 'image/jpeg', name: `${p}.jpg`, attached: true })))
  const n = b.gmail.calls.filter((x) => x.path.includes('/attachments/')).length
  const c = await b.feed.content(T.t1)
  assert.equal(c.parts[2].text, 'Four photos')
  assert.equal(c.images, undefined)
  // gatherImages starts 3 at once, before the first 429 is back; the fourth is never asked for.
  assert.equal(b.gmail.calls.filter((x) => x.path.includes('/attachments/')).length - n, 3, 'no download after the 429')
  busy = false
  assert.equal(await b.feed.content(T.t1), null, 'held after a picture\'s 429 too')
  await b.h.stop()
})

test('G4: a failed content read logs a category and the status, never the alert name or Gmail\'s text', async () => {
  const b = await fed({ gmail: { routes: (u) => (u.searchParams.get('format') === 'full' ? json({ error: { code: 500, message: 'boom from Gmail' } }, 500) : null) } })
  await until(() => events(b).some((e) => e.event === 'sync' && e.data.items.some((i) => i.id === 'alert:HighCPU')) || events(b).some((e) => e.event === 'item' && e.data.id === 'alert:HighCPU'))
  b.ctx.logs.length = 0
  assert.equal(await b.feed.content('alert:HighCPU'), null)
  assert.equal(await b.feed.content(T.t1), null)
  const lines = b.ctx.logs.map((l) => l[1]).join('\n')
  assert.match(lines, /content: server \(HTTP 500\)/)
  assert.doesNotMatch(lines, /HighCPU|boom/)
  await b.h.stop()
})

test('G5: the person\'s own later replies stay, marked self; pictures come from the newest kept message not theirs', async () => {
  const b = await fed()
  newestBody(b, '<p>Here is the chart</p>', [pic('1', { mime: 'image/png', name: 'chart.png', attached: true, data: whole('png') })])
  const t = b.gmail.threads[T.t1]
  const mine = structuredClone(t.messages[1]) // Me <me@example.com>
  mine.id = '18f0a1b2c3d4e5e8'
  mine.internalDate = String(Number(t.messages[2].internalDate) + 60000)
  mine.payload = { partId: '', mimeType: 'multipart/mixed', filename: '', headers: mine.payload.headers, body: { size: 0 }, parts: [{ partId: '0', mimeType: 'text/plain', filename: '', headers: [], body: { size: 9, data: b64('Got it.') } }, pic('1', { mime: 'image/png', name: 'mine.png', attached: true, data: whole('png') })] }
  t.messages.push(mine)
  const other = structuredClone(t.messages[2])
  other.id = '18f0a1b2c3d4e5e9'
  other.internalDate = String(Number(mine.internalDate) + 60000)
  t.messages.push(other)
  const c = await b.feed.content(T.t1)
  assert.equal(c.parts.length, 4, 'the rev\'s thread plus my later reply, not the other newer message')
  assert.deepEqual(c.parts[3], { text: 'Got it.', from: 'Me', time: Number(mine.internalDate), self: true })
  assert.deepEqual(c.images.map((i) => i.name), ['chart.png'])
  await b.h.stop()
})

test('G8: picture downloads still running at the deadline are cancelled with the call', async () => {
  let signal
  const b = await fed({ io: { contentWaitMs: 100 }, gmail: { routes: (u, init) => (u.pathname.includes('/attachments/') ? ((signal = init.signal), new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted'))))) : null) } })
  newestBody(b, '<p>The photo</p>', [pic('1', { mime: 'image/jpeg', name: 'a.jpg', attached: true })])
  const c = await b.feed.content(T.t1)
  assert.equal(c.parts[2].text, 'The photo')
  assert.ok(signal && signal.aborted, 'the download is cancelled')
  await b.h.stop()
})

test('G9: long bodies are read only for the messages that are sent', async () => {
  const b = await fed()
  const t = b.gmail.threads[T.t1]
  const newer = structuredClone(t.messages[2])
  newer.id = '18f0a1b2c3d4e5e9'
  newer.internalDate = String(Number(newer.internalDate) + 60000)
  longBody(newer)
  t.messages.push(newer)
  assert.ok(await b.feed.content(T.t1))
  assert.ok(!b.gmail.calls.some((x) => x.path.includes(`/messages/${newer.id}/`)), 'no read for a message after the rev')
  await b.h.stop()
})

test('round 2: no pictures from a message the 50,000 cap dropped; they come from the newest still sent', async () => {
  const b = await fed()
  newestBody(b, '<p>The chart</p>', [pic('1', { mime: 'image/png', name: 'chart.png', attached: true, data: whole('png') })])
  const t = b.gmail.threads[T.t1]
  const base = Number(t.messages[2].internalDate)
  for (let i = 0; i < 6; i++) {
    const mine = structuredClone(t.messages[1]) // Me <me@example.com>
    mine.id = `18f0a1b2c3d4e5d${i}`
    mine.internalDate = String(base + (i + 1) * 60000)
    const text = `reply ${i} `.repeat(1200)
    mine.payload = { partId: '', mimeType: 'text/plain', filename: '', headers: mine.payload.headers, body: { size: text.length, data: b64(text) } }
    t.messages.push(mine)
  }
  const c = await b.feed.content(T.t1)
  assert.ok(!c.parts.some((p) => p.text === 'The chart'), 'the chart message is dropped by the cap')
  assert.equal(c.images, undefined, 'and so are its pictures')
  await b.h.stop()
})
