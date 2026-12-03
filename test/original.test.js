'use strict'
// The Original | Reader view (0.6.0; the mail window's since 0.8.0): the original-mode sanitizer (sanitize.js
// sanitizeOriginal and css.js), the per-sender memory of the view (views.js), and the host: the window's
// `originals` and `view`, the owner's switch remembered for the sender, the default view setting, and the
// fallbacks to Reader (no HTML part, CSS over the cap).
const test = require('node:test')
const assert = require('node:assert/strict')
const host = require('../dist/host')
const { sanitizeOriginal, sanitizeHtml, remoteAssetId } = require('../dist/lib/sanitize')
const { sanitizeStylesheet, sanitizeStyle, MAX_CSS } = require('../dist/lib/css')
const V = require('../dist/lib/views')
const { fakeGmail, fakeOAuth, fakeCtx, fakeTriage, fakeStorage, tokens, fixture, NOW, kitView, OWNER, WRITER } = require('./fakes')

// ---- the CSS ----

test('css: keeps what draws, drops what loads, runs or escapes', () => {
  const cases = [
    // [input, output]
    ['p{color:red}', 'p{color:red}'],
    ['.old{color:#bf2600;text-decoration:line-through}', '.old{color:#bf2600;text-decoration:line-through}'],
    ['@import url(https://evil.example/x.css); p{color:red}', 'p{color:red}'],
    ['@import "https://evil.example/x.css"; p{color:red}', 'p{color:red}'],
    ['.a{background:url(https://evil.example/bg.png);color:red}', '.a{color:red}'],
    ['.a{background-image:URL( "http://evil.example/bg.png" )}', ''],
    ['.a{background:url(data:image/png;base64,iVBORw0KGgo=)}', '.a{background:url(data:image/png;base64,iVBORw0KGgo=)}'],
    ['.a{background:url(data:image/svg+xml;base64,PHN2Zz4=)}', ''],
    ['.a{background:image-set("https://evil.example/a.png" 1x)}', ''],
    ['.a{background:src("https://evil.example/a.png")}', ''],
    ['.a{width:expression(alert(1))}', ''],
    ['.a{behavior:url(x.htc)}', ''],
    ['.a{-moz-binding:url(x.xml#b)}', ''],
    ['.a{scroll-behavior:smooth}', '.a{scroll-behavior:smooth}'],
    ['.a{position:fixed;top:0}', '.a{top:0}'],
    ['.a{position:sticky}', ''],
    ['.a{position:relative}', '.a{position:relative}'],
    ['.a{background:\\75 rl(https://evil.example/x)}', ''],
    ['.a\\{x{color:red}', ''],
    ['.a{color:red}</style><script>alert(1)</script>', '.a{color:red}'],
    ['.a{content:"<"}', ''],
    ['/* a comment */ p { color : red ; }', 'p{color:red}'],
    ['p{color:u/**/rl(x)}', 'p{color:u rl(x)}'],
    ['@font-face{font-family:x;src:url(https://evil.example/f.woff)} p{color:red}', 'p{color:red}'],
    ['@media (max-width:600px){.b{width:100%!important;position:fixed}}', '@media (max-width:600px){.b{width:100%!important}}'],
    ['@media screen{@import url(x);.c{color:red}}', '@media screen{.c{color:red}}'],
    ['@keyframes spin{from{opacity:0}}', ''],
    ['.a{color:red;background:url(http://x)', '.a{color:red}'], // unclosed at the end: a browser closes it too
  ]
  for (const [input, out] of cases) assert.equal(sanitizeStylesheet(input), out, input)
  assert.equal(sanitizeStyle('color:red; background-image:url(http://evil.example/t.png); text-decoration:line-through; position:fixed'), 'color:red;text-decoration:line-through')
  assert.equal(sanitizeStyle('background-color:#e3fcef;padding:12px'), 'background-color:#e3fcef;padding:12px')
  assert.equal(sanitizeStyle('x'.repeat(8001)), '')
})

// ---- the original mode ----

test('sanitizeOriginal: keeps the layout and styling, drops what runs, loads or navigates', () => {
  const r = sanitizeOriginal(
    `<html><head><meta http-equiv="refresh" content="0;url=https://evil.example/"><base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/l.css">
<style>.card{border:1px solid #dfe1e6}.hero{background:url(https://evil.example/bg.png);color:#172b4d}</style><script>alert(1)</script></head>
<body bgcolor="#f4f5f7" style="margin:0" onload="alert(2)">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" align="center"><tr><td class="card" style="background-color:#e3fcef;background-image:url(https://evil.example/c.png)" onclick="alert(3)">
<b>Status</b>: <span style="text-decoration:line-through;color:#bf2600">To Do</span> <font color="#006644">In Progress</font>
<a href="javascript:alert(4)">js</a> <a href="https://jira.example.com/browse/PROJ-1" target="_top" ping="https://evil.example/p">View issue</a>
<img src="https://evil.example/t.gif" width="1" height="1"><img src="https://cdn.example.com/hero.png" alt="Hero" width="560" height="200" onerror="alert(5)" srcset="https://evil.example/2x.png 2x">
<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline"><img src="data:image/svg+xml;base64,PHN2Zz4=" alt="svg"><img src="cid:logo@x" alt="Logo">
<svg onload="alert(6)"><a href="https://evil.example/">x</a></svg><iframe src="https://evil.example/"></iframe><object data="https://evil.example/o"></object><embed src="https://evil.example/e">
<form action="https://evil.example/f"><input name="q"><button>Go</button><textarea>t</textarea><select><option>o</option></select>Search</form>
<video src="https://evil.example/v.mp4" poster="https://evil.example/p.png"></video><td background="https://evil.example/td.png">cell</td>
</td></tr></table>
<div class="footer">Unsubscribe from these emails · Privacy policy</div>
</body></html>`,
    { cid: (k) => (k === 'logo@x' ? 'c1' : null) },
  )
  const html = r.html
  assert.match(html, /^<style>\.card\{border:1px solid #dfe1e6\}\.hero\{color:#172b4d\}<\/style>\s*<div bgcolor="#f4f5f7" style="margin:0">/)
  assert.match(html, /<table role="presentation" width="600" cellpadding="0" cellspacing="0" align="center"><tr><td class="card" style="background-color:#e3fcef">/)
  assert.match(html, /<b>Status<\/b>: <span style="text-decoration:line-through;color:#bf2600">To Do<\/span> <font color="#006644">In Progress<\/font>/)
  assert.match(html, /<a>js<\/a> <a href="https:\/\/jira\.example\.com\/browse\/PROJ-1">View issue<\/a>/)
  assert.match(html, new RegExp(`<img data-asset="${remoteAssetId('https://cdn.example.com/hero.png')}" alt="Hero" width="560" height="200">`))
  assert.match(html, /<img src="data:image\/png;base64,iVBORw0KGgo=" alt="inline">/)
  assert.match(html, /<img alt="svg">/)
  assert.match(html, /<img data-asset="c1" alt="Logo">/)
  assert.match(html, /Search/)
  // The footer is the sender's own layout: not folded in the Original view.
  assert.match(html, /<div class="footer">Unsubscribe from these emails · Privacy policy<\/div>/)
  assert.doesNotMatch(html, /mail-footer|<details/)
  for (const bad of [/<script/i, /<meta/i, /<base/i, /<link/i, /<svg/i, /<iframe/i, /<object/i, /<embed/i, /<form/i, /<input/i, /<button/i, /<textarea/i, /<select/i, /<video/i, /\son[a-z]+=/i, /javascript:/i, /ping=/, /srcset=/, /background=/, /poster=/, /target=/, /evil\.example/]) {
    assert.doesNotMatch(html, bad)
  }
  assert.deepEqual(r.remote.map((x) => x.url), ['https://cdn.example.com/hero.png'])
  assert.deepEqual([...r.usedCids], ['logo@x'])
  // The Reader view of the same mail has no style at all.
  assert.doesNotMatch(sanitizeHtml('<p style="color:red">x</p><style>p{}</style>').html, /style/)
})

test('sanitizeOriginal: a logo or avatar is marked minor; CSS over the cap means no original', () => {
  const r = sanitizeOriginal('<img src="https://cdn.example.com/avatar.png" alt="Ann" width="24" height="24">')
  assert.match(r.html, /<img data-asset="r[0-9a-f]+" data-minor alt="Ann" width="24" height="24">/)
  assert.equal(sanitizeOriginal(`<style>${'p{}'.repeat(MAX_CSS / 3 + 1)}</style><p>x</p>`), null)
})

// ---- the view memory ----

test('views: a choice per sender, newest last and bounded; the setting for the rest', () => {
  assert.deepEqual(V.cleanViews([['Ann@Example.com', 'reader'], ['bad', 'reader'], ['bob@example.com', 'raw'], ['ann@example.com', 'original'], 'x']), [['ann@example.com', 'original']])
  assert.deepEqual(V.cleanViews({ __proto__: 1 }), [])
  let list = V.chooseView([], 'Jira@Example.com', 'reader')
  assert.deepEqual(list, [['jira@example.com', 'reader']])
  assert.equal(V.viewFor(list, 'jira@example.com', 'original'), 'reader')
  assert.equal(V.viewFor(list, 'other@example.com', 'original'), 'original')
  assert.equal(V.viewFor(list, 'other@example.com', 'reader'), 'reader')
  // Anything else is `auto`: by the mail (designed or not).
  assert.equal(V.viewFor(list, '', 'weird'), 'reader')
  assert.equal(V.viewFor(list, '', 'weird', true), 'original')
  assert.equal(V.viewFor(list, 'other@example.com', 'auto', true), 'original')
  assert.equal(V.viewFor(list, 'other@example.com', 'auto', false), 'reader')
  // The person's pick for the sender wins over the mail's kind.
  assert.equal(V.viewFor(list, 'jira@example.com', 'auto', true), 'reader')
  list = V.chooseView(list, 'ann@example.com', 'original')
  list = V.chooseView(list, 'jira@example.com', 'original')
  assert.deepEqual(list, [['ann@example.com', 'original'], ['jira@example.com', 'original']])
  assert.equal(V.chooseView(list, 'not an address', 'reader'), list)
  assert.equal(V.chooseView(list, 'ann@example.com', 'raw'), list)
  for (let i = 0; i < V.MAX_VIEW_SENDERS + 5; i++) list = V.chooseView(list, `s${i}@example.com`, 'reader')
  assert.equal(list.length, V.MAX_VIEW_SENDERS)
  assert.equal(list[list.length - 1][0], `s${V.MAX_VIEW_SENDERS + 4}@example.com`)
})

// ---- the host ----

const CLIENT_FILE = JSON.stringify(fixture('client_secret.json'))
const ID = { jira: '18f0a1b2c3d4e7a1', plain: '18f0a1b2c3d4e7a2', heavy: '18f0a1b2c3d4e7a3', chat: '18f0a1b2c3d4e7a4', news: '18f0a1b2c3d4e7a5', bell: '18f0a1b2c3d4e7a6', mixed: '18f0a1b2c3d4e7a7' }
// Written in a mail client (Gmail): a reply over its quote, no layout.
const CHAT_HTML = '<div dir="ltr">Sounds good, see you at noon.<div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Ann wrote:</div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">Lunch?</blockquote></div></div>'
// A newsletter: its own colours and two big remote pictures, and a logo (minor: hidden either way).
const NEWS_HTML = '<body bgcolor="#f4f1ea"><p>This week</p><img src="https://cdn.example.com/hero.png" width="600" height="150"><img src="https://cdn.example.com/two.png" width="600"><img src="https://cdn.example.com/logo.png" alt="Example Co"></body>'
const JIRA_HTML = '<html><head><style>.old{text-decoration:line-through;color:#bf2600}</style></head><body><table role="presentation" width="600"><tr><td style="background-color:#e3fcef">Status: <span class="old">To Do</span> In Progress. <a href="https://jira.example.com/browse/PROJ-1">View issue</a></td></tr></table></body></html>'

function msg(threadId, n, o) {
  const body = o.html || o.plain
  return {
    id: `${threadId.slice(0, 14)}${String(n).padStart(2, '0')}`,
    threadId,
    labelIds: ['UNREAD', 'INBOX'],
    snippet: 'snippet',
    historyId: '900',
    internalDate: String(NOW - 3600000 + n),
    payload: {
      partId: '',
      mimeType: o.html ? 'text/html' : 'text/plain',
      filename: '',
      headers: [
        { name: 'From', value: o.from },
        { name: 'To', value: 'Me <me@example.com>' },
        { name: 'Subject', value: o.subject },
      ],
      body: { size: body.length, data: Buffer.from(body).toString('base64url') },
    },
  }
}

function threads() {
  return {
    [ID.jira]: { id: ID.jira, historyId: '1100', messages: [msg(ID.jira, 1, { from: 'Jira <jira@example.com>', subject: 'PROJ-1 moved', html: JIRA_HTML })] },
    [ID.plain]: { id: ID.plain, historyId: '1100', messages: [msg(ID.plain, 2, { from: 'Ann Example <ann@example.com>', subject: 'Lunch', plain: 'Lunch at noon?' })] },
    [ID.heavy]: { id: ID.heavy, historyId: '1100', messages: [msg(ID.heavy, 3, { from: 'News <news@example.com>', subject: 'Heavy', html: `<style>${'p{}'.repeat(MAX_CSS / 3 + 1)}</style><p>Too much style.</p>` })] },
    [ID.chat]: { id: ID.chat, historyId: '1100', messages: [msg(ID.chat, 4, { from: 'Ann Example <ann@example.com>', subject: 'Re: Lunch', html: CHAT_HTML })] },
    [ID.bell]: { id: ID.bell, historyId: '1100', messages: [msg(ID.bell, 6, { from: 'Odd <odd@example.com>', subject: '\x07\x1b\x9b', plain: 'Only controls in the subject.' })] },
    [ID.mixed]: { id: ID.mixed, historyId: '1100', messages: [msg(ID.mixed, 7, { from: 'Odd <odd@example.com>', subject: 'Hi\x07there\x9b ', plain: 'Controls inside the subject.' })] },
    [ID.news]: { id: ID.news, historyId: '1100', messages: [msg(ID.news, 5, { from: 'Northwind <hello@northwind.example>', subject: 'This week', html: NEWS_HTML })] },
  }
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 5))
  }
}

async function signedIn({ app = {}, appStorage = fakeStorage() }) {
  const reg = tokens()
  const gmail = fakeGmail({ tokens: reg, threads: threads(), lists: { unread: [ID.jira, ID.plain, ID.heavy, ID.chat, ID.news, ID.bell, ID.mixed], alerts: [], read: [] } })
  const ctx = fakeCtx({ project: {}, app, oauth: fakeOAuth(reg), triage: fakeTriage(), appStorage })
  const h = host._start(ctx, { setInterval: () => 0, clearInterval: () => {}, fetch: gmail.fetch, now: () => NOW, setTimeout: () => 0, clearTimeout: () => {}, imageWaitMs: 50, remoteWaitMs: 2000, resolve: async () => [], send: async () => ({ status: 404 }), overlaySettleMs: 10 })
  await h.ready
  await ctx.sendPanel({ type: 'client', text: CLIENT_FILE })
  await ctx.sendPanel({ type: 'signIn' })
  await until(() => h.S.cache && h.S.cache.lastPoll)
  await h.S.polling
  await h.S.classifying
  return { ctx, h, appStorage }
}

/** Open a row's window from the panel, connect the owner's copy, and wait until it has the mail. */
async function openWin(b, id) {
  const n = b.ctx.overlays.length
  await b.ctx.sendPanel({ type: 'open', id })
  const o = b.ctx.overlays[n]
  o.connect(OWNER)
  await until(() => kitView(o, 'c-owner').phase === 'ready')
  return { o, s: kitView(o, 'c-owner').state }
}

test('host: a mail with HTML opens with its original and the Original view; the owner\'s switch is remembered for the sender', async () => {
  const b = await signedIn({})
  const { o, s } = await openWin(b, ID.jira)
  assert.equal(s.view, 'original')
  assert.equal(s.originals.length, 1)
  assert.equal(s.originals[0].id, 'm1')
  assert.match(s.originals[0].html, /^<style>\.old\{text-decoration:line-through;color:#bf2600\}<\/style><div><table role="presentation" width="600"><tr><td style="background-color:#e3fcef">/)
  // The markers: the Reader body of the message and the place of its frame.
  assert.match(s.html, /<div class="mail-body" data-reader="m1">.*View issue.*<\/div><div data-original="m1"><\/div>/s)
  // Reader chosen on the owner's page: kept for jira@example.com, and the next open of their mail is in Reader.
  o.send({ type: 'view', view: 'reader' }, OWNER)
  await until(() => b.appStorage.map.has(V.VIEWS_KEY))
  assert.deepEqual(await b.appStorage.get(V.VIEWS_KEY), [['jira@example.com', 'reader']])
  // A guest's switch, or a view that is not one: nothing changes.
  o.send({ type: 'view', view: 'original' }, { view: 'web:3', access: 'write', copy: 'c-owner' })
  o.send({ type: 'view', view: 'raw' }, OWNER)
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(await b.appStorage.get(V.VIEWS_KEY), [['jira@example.com', 'reader']])
  o.close()
  await new Promise((r) => setTimeout(r, 0))
  const again = await openWin(b, ID.jira)
  assert.equal(again.s.view, 'reader')
  assert.equal(again.s.originals.length, 1, 'the original still goes: the switch is on the page')
  await b.h.stop()
})

test('host: the default view setting; Reader alone for a mail with no HTML or CSS over the cap', async () => {
  const b = await signedIn({ app: { defaultView: 'reader' } })
  assert.equal((await openWin(b, ID.jira)).s.view, 'reader')
  const plain = (await openWin(b, ID.plain)).s
  assert.deepEqual(plain.originals, [])
  assert.equal(plain.view, 'reader')
  assert.doesNotMatch(plain.html, /data-original|data-reader/)
  const heavy = (await openWin(b, ID.heavy)).s
  assert.deepEqual(heavy.originals, [])
  assert.doesNotMatch(heavy.html, /data-original|data-reader|<!--original-->/)
  await b.h.stop()
})


test('designedMail: a designed mail (layout tables, its own colours, its own pictures) against one written in a mail client', () => {
  // Written in a mail client: Gmail's reply, Outlook's (its style block has no colours), a signature's small logo, a
  // white background, one plain table, nothing.
  for (const html of [
    CHAT_HTML,
    '<html><head><style>p.MsoNormal{margin:0cm;font-size:11pt;font-family:Calibri}</style></head><body lang="EN-US"><div class="WordSection1"><p class="MsoNormal">Hi Ann,</p></div></body></html>',
    '<p>Thanks</p><img data-asset="a1" width="120" height="40">',
    '<div style="background-color: #ffffff">white</div><div style="background:rgb(255, 255, 255)">white</div>',
    '<table><tr><td>a small table</td></tr></table>',
    '',
  ]) assert.equal(V.designedMail(html), false, html)
  for (const html of [
    JIRA_HTML,
    NEWS_HTML,
    '<table><tr><td><table><tr><td>nested</td></tr></table></td></tr></table>',
    '<table width="100%"><tr><td>x</td></tr></table>',
    '<div style="background:#1f4d3a;color:#fff">Hero</div>',
    '<td style="background-image:url(data:image/png;base64,AA==)">x</td>',
    '<p>x</p><img data-asset="r1" width="600">',
    '<p>x</p><img data-asset="r1">',
  ]) assert.equal(V.designedMail(html), true, html)
})

test('host: by default a mail opens by its kind (designed: as the sender made it; written in a mail client: simple text); the sender\'s pick and the setting win', async () => {
  const b = await signedIn({})
  assert.equal((await openWin(b, ID.jira)).s.view, 'original', 'a layout table')
  const chat = await openWin(b, ID.chat)
  assert.equal(chat.s.view, 'reader')
  assert.equal(chat.s.originals.length, 1, 'its original is there for the switch')
  assert.equal(chat.s.remembered, false)
  // The owner's pick for the sender is kept and wins; the menu then says it is kept, to the owner only.
  chat.o.send({ type: 'view', view: 'original' }, OWNER)
  await until(() => b.appStorage.map.has(V.VIEWS_KEY))
  chat.o.close()
  await new Promise((r) => setTimeout(r, 0))
  const again = await openWin(b, ID.chat)
  assert.equal(again.s.view, 'original')
  assert.equal(again.s.remembered, true)
  again.o.connect(WRITER)
  await until(() => kitView(again.o, 'c-write').phase === 'ready')
  assert.equal(kitView(again.o, 'c-write').state.remembered, false)
  await b.h.stop()
  // The setting set to one view: every mail of a sender with no pick opens in it.
  const c = await signedIn({ app: { defaultView: 'original' } })
  assert.equal((await openWin(c, ID.chat)).s.view, 'original')
  await c.h.stop()
})

test('host: the pictures that wait go to the page by id (its "picture hidden" blocks in the sender\'s design), a logo not among them', async () => {
  const b = await signedIn({})
  const { s } = await openWin(b, ID.news)
  assert.equal(s.view, 'original')
  assert.equal(s.hidden.length, 2)
  for (const id of s.hidden) assert.ok(s.originals[0].html.includes(`<img data-asset="${id}"`), id)
  assert.match(s.originals[0].html, /<img data-asset="(r[0-9a-f]+)" data-minor alt="Example Co">/)
  const logo = /<img data-asset="(r[0-9a-f]+)" data-minor/.exec(s.originals[0].html)[1]
  assert.ok(!s.hidden.includes(logo))
  await b.h.stop()
})

test('host: the window\'s about drops control characters, and a subject of nothing else sends no about (the app would refuse the window)', async () => {
  const b = await signedIn({})
  const bell = await openWin(b, ID.bell)
  assert.equal('about' in bell.o.spec, false)
  assert.equal(bell.s.view, 'reader', 'the window opened and has the mail')
  const mixed = await openWin(b, ID.mixed)
  assert.equal(mixed.o.spec.about, 'Hi there')
  await b.h.stop()
})
