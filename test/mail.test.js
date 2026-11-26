'use strict'
// Remote pictures in the mail window (0.6.0; the window since 0.8.0): loaded only as the settings allow, Show
// images and Always show from <sender> as the page's messages, decided by the copy's access (S10), the pictures
// handed to every copy, and the always-show senders' settings page. DNS and the picture requests are faked
// (io.resolve / send).
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const { remoteAssetId } = require('../dist/lib/sanitize')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeStorage, kitView, tokens, fixture, picture, NOW, OWNER, WRITER, READER } = require('./fakes')

const CLIENT_FILE = JSON.stringify(fixture('client_secret.json'))
const ID = { promo: '18f0a1b2c3d4e6a1', other: '18f0a1b2c3d4e6a2' }
const HERO = 'https://cdn.example.com/hero.png'
const SIDE = 'https://cdn.example.com/side.png'
const LAN = 'https://lan.example.com/x.png'

function msg(threadId, n, o) {
  const html = o.html
  return {
    id: `${threadId.slice(0, 14)}${String(n).padStart(2, '0')}`,
    threadId,
    labelIds: ['UNREAD', 'INBOX'],
    snippet: o.snippet || 'snippet',
    historyId: '900',
    internalDate: String(o.at || NOW - 3600000),
    payload: {
      partId: '',
      mimeType: 'text/html',
      filename: '',
      headers: [
        { name: 'From', value: o.from },
        { name: 'To', value: 'Me <me@example.com>' },
        { name: 'Subject', value: o.subject },
      ],
      body: { size: html.length, data: Buffer.from(html).toString('base64url') },
    },
  }
}

function threads(extra = '') {
  const promo = `<p>Hello Ann, our spring sale starts today with new things for you.</p><img src="${HERO}" alt="Spring sale" width="600"><img src="${SIDE}" alt="Side" width="300"><img src="https://cdn.example.com/logo.png" alt="Shop logo">${extra}`
  return {
    [ID.promo]: { id: ID.promo, historyId: '1100', messages: [msg(ID.promo, 1, { from: 'Example Shop <news@shop.example.com>', subject: 'Spring sale', html: promo })] },
    [ID.other]: { id: ID.other, historyId: '1100', messages: [msg(ID.other, 2, { from: 'Ann Example <ann@example.com>', subject: 'Lunch', html: `<p>Lunch?</p><img src="${LAN}" alt="Map" width="400">` })] },
  }
}

/** The fake picture servers: cdn.example.com is public, lan.example.com private (refused). */
function net() {
  const n = { resolved: [], sent: [] }
  n.resolve = async (h) => {
    n.resolved.push(h)
    if (h === 'cdn.example.com') return [{ address: '93.184.216.34', family: 4 }]
    if (h === 'lan.example.com') return [{ address: '192.168.1.5', family: 4 }]
    throw new Error('ENOTFOUND')
  }
  n.send = async (req) => {
    n.sent.push(req.url)
    return { status: 200, type: 'image/png', body: picture('png', 3000) }
  }
  return n
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function signedIn(opts = {}) {
  const reg = tokens()
  const gmail = fakeGmail({ tokens: reg, threads: threads(opts.extraHtml), lists: { unread: [ID.promo, ID.other], alerts: [], read: [] } })
  const n = net()
  const ctx = fakeCtx({ project: {}, app: opts.app || {}, oauth: fakeOAuth(reg), triage: fakeTriage(), appStorage: opts.appStorage, old: opts.old })
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => NOW, setTimeout: () => 0, clearTimeout: () => {}, imageWaitMs: 50, remoteWaitMs: 2000, resolve: n.resolve, send: n.send, overlaySettleMs: 10 })
  await h.ready
  await ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  await ctx.sendPanel({ type: 'signIn' })
  await until(() => h.S.cache && h.S.cache.lastPoll)
  await h.S.polling
  await h.S.classifying
  return { gmail, ctx, h, n }
}

const key = (id) => `gmail:${id}`

/** Open a row's window from the panel, connect the copies, and wait until each has the mail. */
async function openWin(b, id, ...copies) {
  const n = b.ctx.overlays.length
  await b.ctx.sendPanel({ type: 'open', id })
  const o = b.ctx.overlays[n]
  for (const c of copies) o.connect(c)
  for (const c of copies) await until(() => kitView(o, c.copy).phase === 'ready')
  return o
}

const own = (o, copy, type) => kitView(o, copy).own.filter((m) => m.type === type)

test('Ask (the default): placeholders and the bar\'s text; the buttons by access; nothing is fetched until a click', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.promo, OWNER, WRITER, READER)
  const s = kitView(o, 'c-owner').state
  assert.match(s.html, /^<h1>Spring sale<\/h1>\n<div class="mail-images-bar" data-part="images-bar"><span class="mail-images-text">2 remote images are not shown \(senders can track when you open mail\)\.<\/span><\/div>/)
  assert.doesNotMatch(s.html, /data-action/, 'the page draws the buttons, by its copy\'s access')
  assert.match(s.html, new RegExp(`<img data-asset="${remoteAssetId(HERO)}" alt="Spring sale" title="Spring sale" class="mail-remote">`))
  assert.match(s.html, /class="mail-remote mail-minor"/, 'the logo is a minor placeholder')
  assert.doesNotMatch(s.html, /cdn\.example\.com/)
  assert.deepEqual(s.assets, [])
  // S10: Show images (this mail) for the owner and a write guest; Always show (the app-wide list) for the owner only.
  assert.deepEqual(s.images, { show: true, always: 'news@shop.example.com' })
  assert.deepEqual(kitView(o, 'c-write').state.images, { show: true, always: '' })
  assert.deepEqual(kitView(o, 'c-read').state.images, { show: false, always: '' })
  assert.equal(s.keepView, true)
  assert.equal(kitView(o, 'c-write').state.keepView, false)
  assert.deepEqual(b.n.resolved, [], 'not even a DNS lookup')
  await b.h.stop()
})

test('Show images: the pictures go to every copy, the bar goes; a later copy has them; a second open loads them at once', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.promo, OWNER, READER)
  o.send({ type: 'showImages' }, OWNER)
  await until(() => own(o, 'c-owner', 'images').length === 1)
  const ids = [remoteAssetId(HERO), remoteAssetId(SIDE), remoteAssetId('https://cdn.example.com/logo.png')]
  assert.deepEqual(own(o, 'c-owner', 'asset').map((a) => a.id), ids, 'the content first, the logo last')
  assert.match(own(o, 'c-owner', 'asset')[0].dataUrl, /^data:image\/png;base64,/)
  assert.deepEqual(own(o, 'c-owner', 'images'), [{ type: 'images', hideBar: true, status: '' }])
  assert.deepEqual(own(o, 'c-read', 'asset').map((a) => a.id), ids, 'a read guest sees what the owner showed')
  assert.deepEqual(b.n.sent, [HERO, SIDE, 'https://cdn.example.com/logo.png'])
  // A copy that connects later gets them with the mail.
  o.connect(WRITER)
  await until(() => kitView(o, 'c-write').phase === 'ready')
  const late = kitView(o, 'c-write').state
  assert.deepEqual(late.assets.map((a) => a.id), ids)
  assert.equal(late.barHidden, true)
  assert.equal(late.images, null)
  // Shown for this mail for the rest of the run: opened again, the pictures come with the mail.
  o.close()
  await new Promise((r) => setTimeout(r, 0))
  const again = await openWin(b, ID.promo, OWNER)
  assert.equal(kitView(again, 'c-owner').state.assets.length, 3)
  assert.doesNotMatch(kitView(again, 'c-owner').state.html, /mail-images-bar/)
  await b.h.stop()
})

test('Show images refused for a read guest; Always show and the switch refused for any guest', async () => {
  const appStorage = fakeStorage()
  const b = await signedIn({ appStorage })
  const o = await openWin(b, ID.promo, OWNER, WRITER, READER)
  o.send({ type: 'showImages' }, READER)
  o.send({ type: 'alwaysShow' }, READER)
  o.send({ type: 'alwaysShow' }, WRITER)
  o.send({ type: 'view', view: 'reader' }, WRITER)
  o.send({ type: 'view', view: 'reader' }, READER)
  // A missing or malformed `from` (no access, no copy, an access main never gives) refuses: no owner default.
  for (const from of [undefined, null, {}, { view: 'desktop', copy: 'c-owner' }, { view: 'desktop', access: 'admin', copy: 'c-owner' }, { view: 'desktop', access: 'owner' }, 'owner']) {
    o.send({ type: 'showImages' }, from)
    o.send({ type: 'alwaysShow' }, from)
    o.send({ type: 'view', view: 'reader' }, from)
  }
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(b.n.sent, [])
  assert.deepEqual(b.n.resolved, [])
  assert.equal(own(o, 'c-read', 'asset').length + own(o, 'c-owner', 'asset').length, 0)
  assert.equal(await appStorage.get('imageSenders'), undefined, 'no guest put a sender on the app-wide list')
  assert.equal(await appStorage.get('viewBySender'), undefined, 'no guest\'s switch was kept')
  // The owner's switch is kept for the sender; a write guest's Show images loads this mail (for this window only).
  o.send({ type: 'view', view: 'reader' }, OWNER)
  await until(() => appStorage.map.has('viewBySender'))
  assert.match(JSON.stringify(await appStorage.get('viewBySender')), /news@shop\.example\.com/)
  o.send({ type: 'showImages' }, WRITER)
  await until(() => own(o, 'c-write', 'images').length === 1)
  assert.equal(own(o, 'c-write', 'asset').length, 3)
  assert.equal(await appStorage.get('imageSenders'), undefined)
  assert.ok(!b.h.S.shownKeys.has(key(ID.promo)), 'a guest\'s press holds for this window only')
  await b.h.stop()
})

test('an unknown message, or one for a closed window, is not acted on', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.promo, OWNER)
  o.send({ type: 'delete-all' }, OWNER)
  o.send(null, OWNER)
  o.send('show-images', OWNER)
  o.close()
  await new Promise((r) => setTimeout(r, 0))
  o.send({ type: 'showImages' }, OWNER)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(b.n.sent.length, 0)
  await b.h.stop()
})

test('a private address is refused: the bar stays and the status line says why', async () => {
  const b = await signedIn()
  const o = await openWin(b, ID.other, OWNER)
  o.send({ type: 'showImages' }, OWNER)
  await until(() => own(o, 'c-owner', 'images').length === 1)
  assert.deepEqual(own(o, 'c-owner', 'asset'), [])
  assert.deepEqual(own(o, 'c-owner', 'images')[0], { type: 'images', hideBar: false, status: '1 image could not be loaded (refused: lan.example.com is a private address).' }, 'the bar stays when no picture came')
  assert.equal(b.n.sent.length, 0)
  assert.ok(b.ctx.logs.some(([, t]) => /remote image from lan\.example\.com: refused/.test(t)))
  assert.ok(!b.ctx.logs.some(([, t]) => /lan\.example\.com\/x\.png/.test(t)), 'the log has the host, not the URL')
  await b.h.stop()
})

test('Always show from <sender>: the owner\'s click puts the sender on the app-wide list, this mail loads, the next mail of theirs loads at open', async () => {
  const appStorage = fakeStorage()
  const b = await signedIn({ appStorage })
  const o = await openWin(b, ID.promo, OWNER)
  o.send({ type: 'alwaysShow' }, OWNER)
  await until(() => own(o, 'c-owner', 'images').length === 1)
  assert.deepEqual(await appStorage.get('imageSenders'), ['news@shop.example.com'])
  assert.equal(own(o, 'c-owner', 'asset').length, 3)
  // Another window's host reads the list on its next open: here, a fresh run with the same store.
  await b.h.stop()
  const c = await signedIn({ appStorage })
  const o2 = await openWin(c, ID.promo, OWNER)
  assert.equal(kitView(o2, 'c-owner').state.assets.length, 3)
  assert.doesNotMatch(kitView(o2, 'c-owner').state.html, /mail-images-bar/)
  // Ann is not on the list: her mail still asks.
  const o3 = await openWin(c, ID.other, OWNER)
  assert.deepEqual(kitView(o3, 'c-owner').state.images, { show: true, always: 'ann@example.com' })
  await c.h.stop()
})

test('Remote images "Always": every mail loads at open within the budget; a broken proxy loads none and says so', async () => {
  const b = await signedIn({ app: { remoteImages: 'always' } })
  const o = await openWin(b, ID.promo, OWNER)
  assert.equal(kitView(o, 'c-owner').state.assets.length, 3)
  await b.h.stop()
  const c = await signedIn({ app: { remoteImages: 'always', imageProxy: 'https://img.example.com/' } })
  const o2 = await openWin(c, ID.promo, OWNER)
  assert.deepEqual(kitView(o2, 'c-owner').state.assets, [])
  assert.equal(c.n.resolved.length, 0)
  assert.ok(c.ctx.lastState().problems.some((p) => /^imageProxy: /.test(p)))
  // Show images says why nothing loads.
  o2.send({ type: 'showImages' }, OWNER)
  await until(() => own(o2, 'c-owner', 'images').length === 1)
  assert.match(own(o2, 'c-owner', 'images')[0].status, /image proxy setting is not valid/)
  await c.h.stop()
})

test('the proxy: pictures are requested through it, the picture host is never resolved', async () => {
  const b = await signedIn({ app: { remoteImages: 'always', imageProxy: 'https://cdn.example.com/proxy?u={url}' } })
  const o = await openWin(b, ID.other, OWNER)
  // lan.example.com is not resolved (its DNS would learn of the open); the proxy fetches it.
  assert.deepEqual(b.n.sent, [`https://cdn.example.com/proxy?u=${encodeURIComponent(LAN)}`])
  assert.ok(!b.n.resolved.includes('lan.example.com'))
  assert.equal(kitView(o, 'c-owner').state.assets.length, 1)
  await b.h.stop()
})

test('the settings page: lists, adds and removes senders; refuses what is not an address', async () => {
  const appStorage = fakeStorage()
  await appStorage.set('imageSenders', ['ann@example.com'])
  const b = await signedIn({ appStorage })
  const page = b.ctx.openSettingsPage()
  await page.send({ type: 'ready' })
  assert.deepEqual(page.posts.pop(), { type: 'senders', list: ['ann@example.com'] })
  await page.send({ type: 'add', address: ' Bob@Example.com ' })
  assert.deepEqual(page.posts.pop(), { type: 'senders', list: ['ann@example.com', 'bob@example.com'], added: true })
  await page.send({ type: 'add', address: 'bob@example.com' })
  assert.deepEqual(page.posts.pop().list, ['ann@example.com', 'bob@example.com'], 'once')
  await page.send({ type: 'remove', address: 'ann@example.com' })
  assert.deepEqual(page.posts.pop(), { type: 'senders', list: ['bob@example.com'], added: false })
  for (const bad of ['not an address', '<x@example.com>', 42, '']) {
    await page.send({ type: 'add', address: bad })
    assert.equal(page.posts.pop().type, 'refused', String(bad))
  }
  await page.send({ type: 'frobnicate' })
  await page.send('nope')
  assert.equal(page.posts.length, 0)
  assert.deepEqual(await appStorage.get('imageSenders'), ['bob@example.com'])
  await b.h.stop()
})

test('an app without ctx.settingsPage starts all the same', async () => {
  const ctx = fakeCtx({ project: {} })
  delete ctx.settingsPage
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}, now: () => NOW })
  await h.ready
  await h.stop()
})

test('an app settings change (Remote images) is read again and starts no poll', async () => {
  const b = await signedIn()
  const before = b.gmail.calls.length
  await b.ctx.changeSettings(b.ctx.settings.project, { remoteImages: 'always' })
  assert.equal(b.h.S.app.remoteImages, 'always')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(b.gmail.calls.length, before)
  await b.h.stop()
})
