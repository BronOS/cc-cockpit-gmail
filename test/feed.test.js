'use strict'
// The `inbox-feed` service (v2, 0.5.0): the pure mapping (fields, labels, caps, alert threads and groups, the
// diff), the host's snapshot from its cache in each state, act with a foreign id or an action the
// item lacks, the item / gone / sync events after a poll, a mark, a sign-in and an error, and an app
// without `useAll`, `slots` or `overlay.buttons` (an older app); alert groups as one item each (alertGroupsInInbox).
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const F = require('../dist/lib/feed')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeJiraService, tokens, fixture, NOW, T, ME } = require('./fakes')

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
  const ctx = fakeCtx({ project: { alertSenders: ['alerts@example.com'], ...(opts.project || {}) }, oauth: fakeOAuth(reg), triage: opts.triage === undefined ? fakeTriage() : opts.triage, jira: opts.jira ? fakeJiraService({ issues: { 'ABC-2': { mine: true, done: false } } }) : null, reviewer: opts.reviewer })
  let clock = NOW
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => clock, setTimeout: () => 0, clearTimeout: () => {}, cliWaitMs: 3000, imageWaitMs: 50 })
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
  assert.deepEqual(Object.keys(feed).sort(), ['act', 'describe', 'features', 'snapshot'])
  assert.deepEqual(await feed.describe(), { label: 'Mail', badge: 'MAIL', color: 'red', kind: 'mail', scope: 'unread of the last 7 days + read of the last 3 days' })
  assert.deepEqual(await feed.features(), [])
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

test('act open: the thread opens the way a row click does (the plugin\'s reader page with no reviewer)', async () => {
  const b = await signedIn()
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  // act answers once the open has started: the read goes on after it.
  await until(() => b.gmail.calls.some((c) => c.path.endsWith(`/threads/${T.t2}`) && /format=full/.test(c.url)))
  await until(() => b.ctx.overlays.some((o) => o.posts.some((m) => m.type === 'doc')))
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
    return b.ctx.overlays[n].spec.type
  }
  assert.deepEqual(await typeOf({ closeOnAction: false }), { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t2, closeOnAction: false } })
  for (const opts of [[], [{ closeOnAction: true }], [{ closeOnAction: 'false' }], [null], ['no']]) {
    assert.deepEqual(await typeOf(...opts), { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t2 } }, JSON.stringify(opts))
  }
  await b.h.writesIdle()
  await b.h.stop()
})

test('act open with closeOnAction: false through the reviewer: prepare, annotate and Try again all carry it', async () => {
  const order = []
  const reviewer = {
    features: async () => ['prepare', 'fail'],
    prepare: async (s) => (order.push(['prepare', s.type]), { opened: true }),
    cancel: async () => ({ closed: true }),
    fail: async () => ({ failed: true }),
    annotate: async (s) => (order.push(['annotate', s.type]), { opened: true }),
  }
  let down = false
  const routes = (u) => {
    if (down && u.pathname.includes(`/threads/${T.t2}`)) throw new TypeError('fetch failed')
    return null
  }
  const b = await signedIn({ reviewer, gmail: { routes } })
  down = true
  const kept = { name: 'inbox-item', data: { source: 'bronos.gmail', id: T.t2, closeOnAction: false } }
  assert.deepEqual(await b.feed.act(T.t2, 'open', { closeOnAction: false }), { ok: true })
  await until(() => b.h.S.notice && b.h.S.notice.kind === 'error')
  assert.deepEqual(order, [['prepare', kept]])
  down = false
  await b.ctx.serviceEvent('reviewer', 'action', { key: `gmail:${T.t2}`, id: 'retry', caller: 'bronos.gmail' })
  await until(() => order.length === 3)
  assert.deepEqual(order.slice(1), [['prepare', kept], ['annotate', kept]], 'Try again opens the way the first open did')
  await b.h.writesIdle()
  await b.h.stop()
})

test('act open settles once the reader is up, not when the person closes it; a later failure is a notice', async () => {
  // The read of T.t1 is slow: it fails after the reader counted as up (OVERLAY_SETTLE_MS).
  let slow = false
  const routes = async (u) => {
    if (slow && u.pathname.endsWith(`/threads/${T.t1}`)) await new Promise((r) => setTimeout(r, 700))
    return null
  }
  const b = await signedIn({ gmail: { routes } })
  // Our own reader page stays open (its result never settles), as it does until the person closes it.
  const start = b.ctx.overlay.start
  b.ctx.overlay.start = (spec) => ({ ...start(spec), result: new Promise(() => {}) })
  const late = new Promise((r) => setTimeout(() => r('late'), 1000))
  assert.deepEqual(await Promise.race([b.feed.act(T.t2, 'open'), late]), { ok: true })
  await until(() => b.ctx.overlays.some((o) => o.posts.some((m) => m.type === 'doc')))
  // The thread read fails after the reader started (gone at Google): act already answered ok, the panel says why.
  delete b.gmail.threads[T.t1]
  slow = true
  assert.deepEqual(await b.feed.act(T.t1, 'open'), { ok: true })
  await until(() => b.h.S.notice && b.h.S.notice.kind === 'error')
  assert.match(b.h.S.notice.text, /^Could not open the mail: /)
  await b.h.stop()
})

// Round-2 review: act answered ok before anything was on screen, so a failed read went only to this
// panel's notice and Inbox ended the item's "back" mark for an open the person never saw.
test('act open with nothing on screen yet (a reviewer without prepare, or a prepare that failed): a failed read is the act\'s refusal', async () => {
  const annotated = []
  const reviewers = {
    'no prepare': { annotate: async (s) => (annotated.push(s.key), { opened: true }) },
    'prepare failed': {
      prepare: async () => {
        throw new Error('reviewer: the review overlay did not open: overlay: at most 3 open')
      },
      cancel: async () => ({ closed: false }),
      annotate: async (s) => (annotated.push(s.key), { opened: true }),
    },
  }
  for (const [name, reviewer] of Object.entries(reviewers)) {
    const b = await signedIn({ reviewer })
    delete b.gmail.threads[T.t1]
    const r = await b.feed.act(T.t1, 'open')
    assert.equal(r.ok, false, name)
    assert.match(r.message, /^gmail: /, name)
    assert.equal(b.ctx.overlays.length, 0, `${name}: no reader page either`)
    // The same reviewer opens a thread that can be read: ok once the reviewer's overlay is filled.
    assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true }, name)
    assert.deepEqual(annotated.splice(0), [`gmail:${T.t2}`], name)
    await b.h.stop()
  }
})

// Round-3 review: an open that ended without anything on screen (the reviewer refused the mail, or
// the app refused the reader page) set the panel's notice and returned, and act still answered ok.
test('act open: a reviewer (without prepare) refusing the mail is the act\'s refusal, with the notice\'s text', async () => {
  const reviewer = {
    annotate: async () => {
      throw new Error('reviewer: the review overlay did not open: overlay: at most 3 open')
    },
  }
  const b = await signedIn({ reviewer })
  const r = await b.feed.act(T.t2, 'open')
  assert.equal(r.ok, false)
  assert.match(r.message, /^gmail: The reviewer could not open the mail: .*at most 3 open/)
  assert.equal(b.h.S.notice.kind, 'error', 'the panel says it too')
  assert.equal(b.ctx.overlays.length, 0)
  await b.h.stop()
})

test('act open: the app refusing our reader page is the act\'s refusal, with the notice\'s text', async () => {
  const b = await signedIn()
  b.ctx.overlay.start = () => {
    throw new Error('overlay: at most 3 open')
  }
  const r = await b.feed.act(T.t2, 'open')
  assert.equal(r.ok, false)
  assert.match(r.message, /^gmail: Cannot open the reader: overlay: at most 3 open/)
  await b.h.stop()
})

// Round-4 review: main never throws from start(); its refusal (3 open, 10 a minute) rejects the
// handle's result a moment later, and act answered ok for a reader page that never opened. With the
// bundled reviewer the same refusal makes prepare reject, so nothing counted as shown either.
test('act open: a reader page whose result rejects (main refused it) is the act\'s refusal, and nothing is marked read', async () => {
  const b = await signedIn({ project: { markReadOnOpen: true } })
  const start = b.ctx.overlay.start
  b.ctx.overlay.start = (spec) => {
    const h = start(spec)
    const result = Promise.reject(new Error('overlay: bronos.gmail already has 3 overlays open'))
    result.catch(() => {})
    return { ...h, result }
  }
  const r = await b.feed.act(T.t2, 'open')
  assert.equal(r.ok, false)
  assert.match(r.message, /^gmail: Cannot open the reader: overlay: bronos\.gmail already has 3 overlays open/)
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [], 'a mail never shown stays unread')
  await b.h.stop()
})

test('act open: a refused prepare is no open; the loader the person closed (annotate { opened: false }) marks nothing read', async () => {
  const annotated = []
  let answer = { opened: true }
  const reviewer = {
    prepare: async () => {
      throw new Error('reviewer: the loading overlay did not open: overlay: at most 3 open')
    },
    cancel: async () => ({ closed: false }),
    annotate: async (s) => (annotated.push(s.key), answer),
  }
  const b = await signedIn({ reviewer, project: { markReadOnOpen: true } })
  // The loader was closed while the mail was read: the reviewer answers { opened: false }.
  answer = { opened: false }
  const r = await b.feed.act(T.t2, 'open')
  assert.equal(r.ok, false, 'no prepared overlay and nothing annotated on screen')
  assert.deepEqual(annotated.splice(0), [`gmail:${T.t2}`])
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies, [], 'a mail never shown stays unread')
  // Shown: marked read now.
  answer = { opened: true }
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  await b.h.writesIdle()
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.t2])
  await b.h.stop()
})

// A failed read used to cancel the reviewer's loader: a network outage made the overlay flash open
// and shut with no reason. With the reviewer's fail (cc-cockpit 0.13.2) the loader shows the error with
// Try again; the act contract is unchanged (the loader was on screen: ok at prepare), nothing is marked
// read, and Try again opens the mail in the same overlay.
test('act open: a read that fails after prepare leaves the error page; Try again opens the mail; nothing is marked read until then', async () => {
  const order = []
  const annotated = []
  const reviewer = {
    features: async () => ['prepare', 'fail'],
    prepare: async (s) => (order.push(['prepare', s.key]), { opened: true }),
    cancel: async (s) => (order.push(['cancel', s.key]), { closed: true }),
    fail: async (s) => (order.push(['fail', s]), { failed: true }),
    annotate: async (s) => (order.push(['annotate', s.key]), annotated.push(s.key), { opened: true }),
  }
  let down = false
  const routes = (u) => {
    if (down && u.pathname.includes(`/threads/${T.t2}`)) throw new TypeError('fetch failed')
    return null
  }
  const b = await signedIn({ reviewer, gmail: { routes }, project: { markReadOnOpen: true } })
  down = true
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  await until(() => order.length === 2)
  await b.h.writesIdle()
  const key = `gmail:${T.t2}`
  assert.deepEqual(order, [['prepare', key], ['fail', { key, message: "Can't reach Gmail: cannot reach gmail.googleapis.com: fetch failed", retry: true }]])
  assert.deepEqual(b.gmail.state.modifies, [], 'a mail never shown stays unread')
  await until(() => b.h.S.notice && b.h.S.notice.kind === 'error')
  // Try again: only our own caller and key count.
  await b.ctx.serviceEvent('reviewer', 'action', { key, id: 'retry', caller: 'someone.else' })
  await b.ctx.serviceEvent('reviewer', 'action', { key: 'gmail:other', id: 'retry', caller: 'bronos.gmail' })
  assert.equal(order.length, 2)
  down = false
  await b.ctx.serviceEvent('reviewer', 'action', { key, id: 'retry', caller: 'bronos.gmail' })
  await until(() => annotated.length === 1)
  await until(() => b.gmail.state.modifies.length === 1)
  assert.deepEqual(order.slice(2), [['prepare', key], ['annotate', key], ['cancel', key]])
  assert.deepEqual(b.gmail.state.modifies.map((m) => m.id), [T.t2], 'shown now: marked read')
  await b.h.stop()
})

test('act open: a reviewer without fail (an older app) cancels the loader on a failed read, as before', async () => {
  const order = []
  const reviewer = {
    features: async () => ['prepare'],
    prepare: async (s) => (order.push(['prepare', s.key]), { opened: true }),
    cancel: async (s) => (order.push(['cancel', s.key]), { closed: true }),
    annotate: async () => ({ opened: true }),
  }
  const b = await signedIn({ reviewer })
  delete b.gmail.threads[T.t2]
  await b.feed.act(T.t2, 'open')
  await until(() => order.length === 2)
  assert.deepEqual(order, [['prepare', `gmail:${T.t2}`], ['cancel', `gmail:${T.t2}`]])
  await b.h.stop()
})

test('markReadOnOpen: our reader page closed before the mail reached it marks nothing read', async () => {
  const b = await signedIn({ reviewer: null, project: { markReadOnOpen: true } })
  // The fake page ends at once (dismissed): the person closed the loader while the mail was read.
  await b.ctx.sendPanel({ type: 'open', id: T.t2 })
  await b.h.writesIdle()
  assert.ok(b.ctx.overlays.length >= 1)
  assert.deepEqual(b.gmail.state.modifies, [])
  // A page that stays open gets the mail: marked read.
  const start = b.ctx.overlay.start
  b.ctx.overlay.start = (spec) => ({ ...start(spec), result: new Promise(() => {}) })
  assert.deepEqual(await b.feed.act(T.t2, 'open'), { ok: true })
  await until(() => b.gmail.state.modifies.length === 1)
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
  await until(() => b.ctx.overlays.some((o) => o.posts.some((m) => m.type === 'doc')))
  const o = b.ctx.overlays[b.ctx.overlays.length - 1]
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
