'use strict'
// content.js (0.9.0): a message's reading text with quoted history and the sender's footer cut, the parts'
// caps, `from` and `self`, and which pictures go with the newest message (docs/design.md "Full items for other plugins").
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../dist/lib/content')
const fs = require('node:fs')
const path = require('node:path')
const { htmlToText } = require('../dist/lib/sanitize')
const { picture } = require('./fakes')

const b64 = (s) => Buffer.from(s).toString('base64url')
const part = (mime, text, extra = {}) => ({ partId: extra.partId || '0', mimeType: mime, filename: '', headers: [{ name: 'Content-Type', value: `${mime}; charset="UTF-8"` }], body: { size: text.length, data: b64(text) } })
function message(id, o = {}) {
  const parts = []
  if (o.plain !== undefined) parts.push(part('text/plain', o.plain))
  if (o.html !== undefined) parts.push(part('text/html', o.html))
  for (const p of o.parts || []) parts.push(p)
  return {
    id,
    internalDate: String(o.at || 1000),
    snippet: o.snippet || '',
    payload: { partId: '', mimeType: 'multipart/mixed', filename: '', headers: [{ name: 'From', value: o.from || '"Ann Smith" <ann@acme.com>' }, ...(o.subject ? [{ name: 'Subject', value: o.subject }] : [])], body: { size: 0 }, parts },
  }
}
const image = (partId, mime, o = {}) => ({
  partId,
  mimeType: mime,
  filename: o.name || '',
  headers: [...(o.cid ? [{ name: 'Content-ID', value: `<${o.cid}>` }] : []), ...(o.attached ? [{ name: 'Content-Disposition', value: 'attachment' }] : [])],
  body: { size: 30, attachmentId: `att${partId}` },
})

const REPLY = '<div>Can you confirm the key rotation by Friday?</div><div class="gmail_quote">On Mon, Bob &lt;bob@acme.com&gt; wrote:<blockquote>Old question about staging credentials</blockquote></div>'
const FOOTER = '<div>The Q4 plan is attached; please review it before the meeting.</div><div>You are receiving this email because you subscribed. <a href="https://news.example.com/u">Unsubscribe</a></div>'

test('messageContent: an HTML reply without its quoted history; a footer without the sender\'s boilerplate', () => {
  assert.equal(C.messageContent(message('m1', { html: REPLY })).text, 'Can you confirm the key rotation by Friday?')
  assert.equal(C.messageContent(message('m1', { html: FOOTER })).text, 'The Q4 plan is attached; please review it before the meeting.')
  // Apple Mail's and Outlook's quotes are the same fold.
  assert.equal(C.messageContent(message('m1', { html: '<p>Yes, go ahead.</p><blockquote type="cite">old</blockquote>' })).text, 'Yes, go ahead.')
  assert.equal(C.messageContent(message('m1', { html: '<p>Done.</p><hr><div id="divRplyFwdMsg"><b>From:</b> Bob</div><div>old mail</div>' })).text, 'Done.')
})

test('messageContent: HTML wins over plain (the reading layout\'s choice); a plain body loses its trailing quote; else the snippet', () => {
  assert.equal(C.messageContent(message('m1', { plain: 'plain text', html: '<p>html text</p>' })).text, 'html text')
  const plain = 'Thanks, done.\n\nOn Mon, Bob <bob@acme.com> wrote:\n> please rotate the keys\n> & more'
  assert.equal(C.messageContent(message('m1', { plain })).text, 'Thanks, done.')
  assert.equal(C.messageContent(message('m1', { plain: 'Done.\n\n-----Original Message-----\nFrom: Bob\nold' })).text, 'Done.')
  assert.equal(C.messageContent(message('m1', { snippet: 'only a snippet' })).text, 'only a snippet')
  // An HTML part with nothing to read falls back on the plain one.
  assert.equal(C.messageContent(message('m1', { plain: 'the plain text', html: '<div style="display:none">x</div>' })).text, 'the plain text')
})

test('messageContent: a long body fetched apart (bigBodies) is read too', () => {
  const m = message('m7', {})
  assert.equal(C.messageContent(m, new Map([['m7', { html: '<p>From the long body</p>' }]])).text, 'From the long body')
})

test('messageContent: the cids are the inline pictures the kept text shows, never one in the quote', () => {
  const html = '<p>See the chart <img src="cid:Chart@acme" alt="chart"></p><div class="gmail_quote"><blockquote>old <img src="cid:old@acme"></blockquote></div>'
  assert.deepEqual([...C.messageContent(message('m1', { html })).cids], ['chart@acme'])
})

test('contentParts: oldest first, from (name, else address, at most 120), time, self for the account\'s own messages', () => {
  const msgs = [
    message('m1', { html: '<p>Can you send the numbers?</p>', at: 1000 }),
    message('m2', { plain: 'Working on it.', at: 2000, from: 'Me <me@example.com>' }),
    message('m3', { plain: 'Thanks', at: 3000, from: `<${'x'.repeat(200)}@acme.com>` }),
  ]
  const r = C.contentParts(msgs, { account: 'me@example.com' })
  assert.equal(r.parts.length, 3)
  assert.deepEqual(r.parts[0], { text: 'Can you send the numbers?', from: 'Ann Smith', time: 1000 })
  assert.deepEqual(r.parts[1], { text: 'Working on it.', from: 'Me', time: 2000, self: true })
  assert.ok(r.parts[2].from.length <= 120)
  assert.deepEqual(r, structuredClone(r), 'plain data')
})

test('contentParts: a message at most 10,000; over 50,000 in all the oldest go whole, except the first; no text at all is no parts', () => {
  const big = (i) => message(`m${i}`, { plain: `${i} `.repeat(8000), at: i })
  const r = C.contentParts(Array.from({ length: 9 }, (_, i) => big(i + 1)))
  for (const p of r.parts) assert.ok(p.text.length <= 10000)
  assert.ok(r.parts.reduce((n, p) => n + p.text.length, 0) <= 50000)
  assert.deepEqual(r.parts.map((p) => p.time), [1, 6, 7, 8, 9], 'the opening kept, then the newest')
  assert.deepEqual(C.contentParts([message('m1', {}), message('m2', { html: '<p></p>' })]).parts, [])
})

test('imageParts: png, jpeg, gif, webp; an inline picture only when its cid is shown; attached ones always', () => {
  const m = message('m1', {
    parts: [image('1', 'image/png', { cid: 'shown@x' }), image('2', 'image/png', { cid: 'quoted@x' }), image('3', 'image/jpeg', { name: 'photo.jpg', attached: true }), image('4', 'image/svg+xml', { name: 'x.svg', attached: true }), image('5', 'image/jpg', { name: 'y.jpg', attached: true }), image('6', 'image/gif', { name: 'z.gif', attached: true }), image('7', 'image/webp', { name: 'w.webp', attached: true }), image('8', 'image/bmp', { name: 'v.bmp', attached: true })],
  })
  const got = C.imageParts(m, new Set(['shown@x']))
  assert.deepEqual(got.map((i) => i.partId), ['1', '3', '5', '6', '7'])
  assert.ok(got.every((i) => i.messageId === 'm1'))
})

test('htmlToText: cut leaves every <details> out and reports the pictures kept; without it nothing changes', () => {
  const html = '<p>keep <img data-asset="a1"></p><details><summary>Quoted text</summary>old <img data-asset="a2"></details>'
  const assets = new Set()
  assert.equal(htmlToText(html, { cut: true, assets }), 'keep')
  assert.deepEqual([...assets], ['a1'])
  assert.equal(htmlToText(html), 'keep\n\nQuoted text\nold')
})

test('complete: each format checked at its end; a cut-off one fails', () => {
  const png = Buffer.concat([picture('png', 40), Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])])
  assert.equal(C.complete(new Uint8Array(png), 'image/png'), true)
  assert.equal(C.complete(new Uint8Array(png.subarray(0, png.length - 1)), 'image/png'), false)
  const jpeg = Buffer.concat([picture('jpeg', 40), Buffer.from([0xff, 0xd9])])
  assert.equal(C.complete(new Uint8Array(jpeg), 'image/jpeg'), true)
  assert.equal(C.complete(new Uint8Array(jpeg.subarray(0, 30)), 'image/jpeg'), false)
  assert.equal(C.complete(new Uint8Array(Buffer.concat([picture('gif', 40), Buffer.from([0x3b])])), 'image/gif'), true)
  assert.equal(C.complete(new Uint8Array(picture('gif', 40)), 'image/gif'), false)
  const webp = picture('webp', 40)
  webp.writeUInt32LE(32, 4)
  assert.equal(C.complete(new Uint8Array(webp), 'image/webp'), true)
  assert.equal(C.complete(new Uint8Array(webp.subarray(0, 39)), 'image/webp'), false)
  assert.equal(C.complete(new Uint8Array(png), 'image/svg+xml'), false)
  // A view into a bigger buffer is read where it starts and ends.
  const pool = Buffer.concat([Buffer.alloc(5), jpeg, Buffer.alloc(5)])
  assert.equal(C.complete(new Uint8Array(pool.buffer, pool.byteOffset + 5, jpeg.length), 'image/jpeg'), true)
})

test('G6: the snippet only when no body could be read; a body that is all quote is empty, not the snippet', () => {
  assert.equal(C.messageContent(message('m1', { html: '<div class="gmail_quote"><blockquote>old quoted words</blockquote></div>', snippet: 'old quoted words' })).text, '')
  assert.equal(C.messageContent(message('m1', { snippet: 'a snippet' })).text, 'a snippet')
})

test('G7: an inline picture past the 10,000 cut is not sent', () => {
  const msgs = [message('m1', { html: `<p>${'word '.repeat(2500)}</p><p><img src="cid:late@x"></p>` })]
  const r = C.contentParts(msgs)
  assert.ok(r.parts[0].text.length <= 10000)
  assert.deepEqual([...r.cids], [])
  const short = C.contentParts([message('m1', { html: '<p>See <img src="cid:early@x"></p>' })])
  assert.deepEqual([...short.cids], ['early@x'])
})

test('contentParts: pictures go with the newest message still sent that the reader did not write', () => {
  const at = (i, o) => message(`m${i}`, { at: i, ...o })
  const mine = { from: 'Me <me@example.com>' }
  const r = C.contentParts([at(1, { plain: 'opening' }), at(2, { html: '<p>chart <img src="cid:c@x"></p>' }), ...[3, 4, 5, 6, 7, 8].map((i) => at(i, { ...mine, plain: 'x'.repeat(10000) }))], { account: 'me@example.com' })
  assert.ok(!r.parts.some((p) => p.text.startsWith('chart')), 'the cap dropped the chart message')
  assert.equal(r.pictures, 0, 'the opening, still sent')
  assert.deepEqual([...r.cids], [])
  const s = C.contentParts([at(1, { plain: 'opening' }), at(2, { html: '<p>chart <img src="cid:c@x"></p>' }), at(3, { ...mine, plain: 'thanks' })], { account: 'me@example.com' })
  assert.equal(s.pictures, 1)
  assert.deepEqual([...s.cids], ['c@x'])
  assert.equal(C.contentParts([at(1, { ...mine, plain: 'only mine' })], { account: 'me@example.com' }).pictures, -1)
  assert.equal(C.contentParts([at(1, { plain: 'text' }), at(2, {})], {}).pictures, 1, 'an image-only message has no part to drop')
})


// ---- forwards (0.11.0): a forwarded mail is its own part, `forwarded: true`, right after its message ----

const FWD = path.join(__dirname, 'fixtures', 'forwards')
/** A sanitized real sample (test/fixtures/forwards/README.md): its HTML part and its plain part. */
const sample = (name) => ({ html: fs.readFileSync(path.join(FWD, `${name}.html`), 'utf8'), plain: fs.readFileSync(path.join(FWD, `${name}.txt`), 'utf8') })
const gmailForward = (marker, fromLabel, body = 'Body text.') =>
  `<div>FYI</div><div class="gmail_quote"><div dir="ltr" class="gmail_attr">---------- ${marker} ---------<br>${fromLabel}: <strong class="gmail_sendername">Ivan Petrov</strong> <span>&lt;ivan@example.com&gt;</span><br>Date: Mon, Aug 11, 2025<br></div><br><div>${body}</div></div>`
const appleForward = (marker, fromLabel) => `<div>FYI</div><blockquote type="cite"><div>${marker}</div><div><b>${fromLabel}: </b>bob@example.com<br></div><br><div>Body text.</div></blockquote>`
const OUTLOOK_WEB = '<div>Please handle this one.</div><hr><div id="divRplyFwdMsg"><b>From:</b> Bob Example &lt;bob@example.com&gt;<br><b>Sent:</b> Monday, October 19, 2026 5:07 PM<br><b>To:</b> Alice Example<br><b>Subject:</b> Server move</div><div>The move is on Friday.</div>'

test('forwards: Gmail\'s forward follows its message as a part of its own: from its header, its message\'s time, header kept, marker gone', () => {
  const s = sample('forward-gmail')
  const r = C.contentParts([message('m1', { ...s, subject: 'Fwd: Sample subject', at: 5000 })])
  assert.equal(r.parts.length, 2)
  assert.match(r.parts[0].text, /^Sample cover note from the forwarder\./)
  assert.equal(r.parts[0].forwarded, undefined)
  const f = r.parts[1]
  assert.deepEqual({ from: f.from, time: f.time, forwarded: f.forwarded, self: f.self }, { from: 'Sample Sender', time: 5000, forwarded: true, self: undefined })
  assert.match(f.text, /^From: Sample Sender <bob@example\.com>\nDate: Mon, Aug 11, 2025 at 4:20 PM\nSubject: Sample subject\nTo: /)
  assert.match(f.text, /Sample forwarded text, line two:\n+- Sample list item one/)
  assert.doesNotMatch(f.text, /Forwarded message/)
  assert.doesNotMatch(r.parts[0].text, /Sample forwarded text/, 'the forward is not in its message\'s part')
  // A message with the plain part only gives the same two parts.
  const p = C.contentParts([message('m1', { plain: s.plain, subject: 'Fwd: Sample subject' })]).parts
  assert.equal(p.length, 2)
  assert.deepEqual([p[1].forwarded, p[1].from], [true, 'Sample Sender'])
  assert.match(p[1].text, /^From: Sample Sender <bob@example\.com>\n/)
})

test('forwards: a forward of a forward is one part (the outer one), the inner one inside it; no part for an empty note', () => {
  const r = C.contentParts([message('m1', { ...sample('forward-gmail-nested'), subject: 'Fwd: Fwd: Sample subject' })])
  assert.equal(r.parts.length, 1)
  const f = r.parts[0]
  assert.deepEqual([f.forwarded, f.from], [true, 'Alice Example'])
  assert.match(f.text, /^From: Alice Example <alice@example\.com>\n/)
  assert.match(f.text, /Forwarded message[\s\S]*From: Carol Example[\s\S]*Hello Alice Example/, 'the inner forward is kept inside')
})

test('forwards: Apple Mail\'s marker is the cite blockquote\'s first text; its header lines come without the blank lines between them', () => {
  const s = sample('forward-apple')
  const r = C.contentParts([message('m1', { ...s, subject: 'Fwd: Sample subject' })])
  assert.equal(r.parts.length, 1)
  assert.deepEqual([r.parts[0].forwarded, r.parts[0].from], [true, 'bob@example.com'])
  assert.match(r.parts[0].text, /^From: bob@example\.com\nSubject: Sample subject\nDate: January 14, 2025 at 12:02:25 PM EST\nTo: alice@example\.com\nReply-To: bob@example\.com\n\nDear Alice Example\n\nSample forwarded text, line one\.$/)
  // Plain only: Apple quotes the whole forward with ">" from its first line, which was never folded; it stays one ordinary part.
  const p = C.contentParts([message('m1', { plain: s.plain, subject: 'Fwd: Sample subject' })]).parts
  assert.equal(p.length, 1)
  assert.equal(p[0].forwarded, undefined)
  assert.match(p[0].text, /^> Begin forwarded message:/)
})

test('forwards: a reply quoting a forward stays cut (Apple Mail\'s reply, HTML and plain)', () => {
  const s = sample('reply-with-forward-apple')
  const want = 'Sample reply text, line one.\n\nSample reply text, line two.\n\nAlice Example'
  for (const m of [message('m1', { ...s, subject: 'Re: Sample subject' }), message('m1', { plain: s.plain, subject: 'Re: Sample subject' })]) {
    const r = C.contentParts([m])
    assert.equal(r.parts.length, 1)
    assert.equal(r.parts[0].text, want)
    assert.equal(r.parts[0].forwarded, undefined)
  }
  // Gmail's reply whose quote holds a forward: the forward is inside the quote, cut with it.
  const html = '<div>Done.</div><div class="gmail_quote"><div class="gmail_attr">On Mon, Bob wrote:</div><blockquote class="gmail_quote"><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Carol</div><div>inner</div></div></blockquote></div>'
  assert.deepEqual(C.contentParts([message('m1', { html, subject: 'Re: Fwd: x' })]).parts.map((p) => p.text), ['Done.'])
})

test('forwards: Outlook on the web is told by the Subject\'s first prefix; a reply (and RE: FW:) stays cut; Outlook desktop is unchanged', () => {
  const fw = C.contentParts([message('m1', { html: OUTLOOK_WEB, subject: 'FW: Server move' })]).parts
  assert.equal(fw.length, 2)
  assert.equal(fw[0].text, 'Please handle this one.')
  assert.deepEqual([fw[1].forwarded, fw[1].from], [true, 'Bob Example'])
  assert.match(fw[1].text, /^From: Bob Example <bob@example\.com>\nSent: [^\n]+\nTo: Alice Example\nSubject: Server move\n\nThe move is on Friday\.$/)
  for (const subject of ['RE: Server move', 'RE: FW: Server move', 'Server move', 'Re: Fwd: Server move']) {
    assert.deepEqual(C.contentParts([message('m1', { html: OUTLOOK_WEB, subject })]).parts.map((p) => p.text), ['Please handle this one.'], subject)
  }
  // Outlook desktop's reply (Word HTML, a header block with no id) is not cut, as before: a known limit.
  const r = C.contentParts([message('m1', { ...sample('reply-outlook'), subject: 'RE: Sample subject' })]).parts
  assert.equal(r.length, 1)
  assert.match(r[0].text, /^Sample reply text, line one\.[\s\S]*From: Bob Example/)
})

test('forwards: markers in English, Russian and German (Gmail, Apple Mail, the Subject prefix); another language stays cut', () => {
  for (const [marker, label] of [['Forwarded message', 'From'], ['Пересылаемое сообщение', 'От'], ['Weitergeleitete Nachricht', 'Von']]) {
    const p = C.contentParts([message('m1', { html: gmailForward(marker, label), subject: 'x' })]).parts
    assert.deepEqual(p.map((x) => [x.text.split('\n')[0], x.forwarded, x.from]), [['FYI', undefined, 'Ann Smith'], [`${label}: Ivan Petrov <ivan@example.com>`, true, 'Ivan Petrov']], marker)
  }
  for (const [marker, label] of [['Begin forwarded message:', 'From'], ['Начало переадресованного сообщения:', 'От'], ['Anfang der weitergeleiteten Nachricht:', 'Von']]) {
    const p = C.contentParts([message('m1', { html: appleForward(marker, label), subject: 'x' })]).parts
    assert.deepEqual(p.map((x) => [x.forwarded, x.from]), [[undefined, 'Ann Smith'], [true, 'bob@example.com']], marker)
  }
  for (const subject of ['Fwd: Server move', 'FW: Server move', 'WG: Server move', 'Пересл: Server move', 'fw : Server move']) {
    assert.equal(C.contentParts([message('m1', { html: OUTLOOK_WEB, subject })]).parts.length, 2, subject)
  }
  // French: not a known marker, so a quote like any other, cut.
  assert.deepEqual(C.contentParts([message('m1', { html: gmailForward('Message transféré', 'De'), subject: 'Fwd: x' })]).parts.map((p) => p.text), ['FYI'])
  assert.deepEqual(C.contentParts([message('m1', { html: appleForward('Début du message réexpédié :', 'De'), subject: 'Fwd: x' })]).parts.map((p) => p.text), ['FYI'])
})

test('forwards: never self (the person\'s own forward), and the pictures inside a forward are not sent', () => {
  const own = C.contentParts([message('m1', { html: gmailForward('Forwarded message', 'From'), from: 'Me <me@example.com>' })], { account: 'me@example.com' }).parts
  assert.deepEqual(own.map((p) => [p.self, p.forwarded]), [[true, undefined], [undefined, true]])
  const html = '<div>See the chart: <img src="cid:mine@x"></div><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From: Bob</div><div>Theirs: <img src="cid:theirs@x"></div></div>'
  const c = C.messageContent(message('m1', { html, parts: [image('2', 'image/png', { cid: 'mine@x' }), image('3', 'image/png', { cid: 'theirs@x' })] }))
  assert.deepEqual([...c.cids], ['mine@x'])
  assert.equal(c.forward.from, 'Bob')
})

test('forwards: a hostile header line does not stall the host (a "From:" then 40,000 U+3000 and a CR took 3 s)', () => {
  const wide = String.fromCharCode(0x3000).repeat(40000)
  for (const end of ['&#13;', '']) {
    const html = `<div>FYI</div><div class="gmail_quote"><div class="gmail_attr">---------- Forwarded message ---------<br>From:${wide}${end}<br>Date: x<br></div><div>Body</div></div>`
    const t0 = Date.now()
    const c = C.messageContent(message('m1', { html, subject: 'Fwd: x' }))
    // Linear is a few ms; the quadratic match was 3 s here. The margin keeps a loaded machine from failing it.
    assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`)
    assert.ok(c.forward, 'the forward is still its own part')
    assert.equal(c.forward.from, undefined, 'a sender of only whitespace is no sender')
  }
  // A real sender line still gives its name.
  assert.equal(C.messageContent(message('m1', { html: gmailForward('Forwarded message', 'From'), subject: 'Fwd: x' })).forward.from, 'Ivan Petrov')
})

test('forwards: over 50,000 in all, a message and its forward go as one unit; the opening keeps its forward', () => {
  const body = (tag) => `${tag} ${'x'.repeat(8990)}`
  const opening = message('m0', { html: gmailForward('Forwarded message', 'From', body('F0')), at: 1000 })
  const middle = [1, 2, 3, 4, 5].map((i) => message(`m${i}`, { html: i === 2 ? gmailForward('Forwarded message', 'From', body('F2')).replace('<div>FYI</div>', `<div>${body('M2')}</div>`) : `<p>${body(`M${i}`)}</p>`, at: 1000 + i }))
  const last = message('m6', { html: `<p>${body('M6')}</p>`, at: 2000 })
  const r = C.contentParts([opening, ...middle, last])
  const tags = r.parts.map((p) => (p.forwarded ? 'F' : 'M') + (/(?:^|\n)([MF]\d) /.exec(p.text) || [, 'FYI'])[1])
  // 9,1xx (the opening and its forward) + 5 x 9,000 + 9,000 (M2's forward) + 9,000 = over 72,000: M1 goes, then M2 with F2.
  assert.deepEqual(tags, ['MFYI', 'FF0', 'MM3', 'MM4', 'MM5', 'MM6'])
  assert.ok(r.parts.reduce((n, p) => n + p.text.length, 0) <= C.TOTAL_MAX)
})

test('forwards: a forward of a message the thread already has (the person\'s "Fwd: X" threaded with X) is not sent again', () => {
  const s = sample('forward-gmail')
  // X: the forwarded mail itself, earlier in the same thread, from its sender.
  const xHtml = s.html.slice(s.html.indexOf('<p>Hi Alice,</p>'))
  const x = message('m0', { html: '<div>' + xHtml, from: 'Sample Sender <bob@example.com>', subject: 'Sample subject', at: 1000 })
  const fwd = message('m1', { ...s, from: 'Alice Example <alice@example.com>', subject: 'Fwd: Sample subject', at: 5000 })
  const r = C.contentParts([x, fwd])
  assert.deepEqual(r.parts.map((p) => [p.from, p.forwarded === true]), [['Sample Sender', false], ['Alice Example', false]], JSON.stringify(r.parts))
  assert.match(r.parts[0].text, /Sample forwarded text, line two/)
  assert.match(r.parts[1].text, /^Sample cover note from the forwarder\./)
  assert.equal(JSON.stringify(r.parts).split('Sample forwarded text, line two').length - 1, 1, 'its text once')
  // Another sender's mail with the same text, or a short earlier text, does not count: the forward goes as before.
  const other = message('m0', { html: '<div>' + xHtml, from: 'Someone Else <se@example.com>', at: 1000 })
  assert.equal(C.contentParts([other, fwd]).parts.filter((p) => p.forwarded).length, 1)
  const short = message('m0', { html: '<div>Hi Alice,</div>', from: 'Sample Sender <bob@example.com>', at: 1000 })
  assert.equal(C.contentParts([short, fwd]).parts.filter((p) => p.forwarded).length, 1)
  // Bob's later mail Y, forwarded into the thread, repeats X under new text of its own: Y is news, sent whole.
  const yBody = '<p>Update: the move is now on Monday, not Friday, because the vendor slipped a week. Please tell the team before the standup.</p><p>My earlier mail, for reference:</p>' + xHtml
  const yFwd = message('m2', { html: s.html.replace(xHtml, yBody), from: 'Alice Example <alice@example.com>', subject: 'Fwd: Sample subject', at: 9000 })
  // It does hold X whole (what the old check dropped it for).
  const xFlat = C.contentParts([x]).parts[0].text.replace(/\s+/g, ' ').trim()
  assert.ok(C.contentParts([yFwd]).parts.find((p) => p.forwarded).text.replace(/\s+/g, ' ').includes(xFlat), 'Y repeats X whole')
  const ry = C.contentParts([x, yFwd])
  const fy = ry.parts.filter((p) => p.forwarded)
  assert.equal(fy.length, 1, 'the forward of Y is kept')
  assert.match(fy[0].text, /the move is now on Monday/)
  // Short news under the repeat is still news: kept, whatever its length.
  for (const news of ['No. Cancelled.', 'CORRECTION: it moved to Tuesday, ignore Friday.']) {
    const body = '<p>' + news + '</p>' + xHtml
    const nf = message('m3', { html: s.html.replace(xHtml, body), from: 'Alice Example <alice@example.com>', subject: 'Fwd: Sample subject', at: 9000 })
    const kept = C.contentParts([x, nf]).parts.filter((p) => p.forwarded)
    assert.equal(kept.length, 1, news)
    assert.ok(kept[0].text.includes(news), news)
  }
  // Text after X inside the forward's fold (the fixture's quote closes with its last two divs).
  const end = xHtml.lastIndexOf('</div></div>')
  const afterX = (extra) => xHtml.slice(0, end) + extra + xHtml.slice(end)
  // News beside an attribution or after a sign-off: judged line by line, kept.
  for (const [label, body] of [
    ['news above an attribution', '<p>CORRECTION: it moved to Tuesday.</p><p>On Mon, Bob B wrote:</p>' + xHtml],
    ['a short reply above the same attribution', '<p>No. Cancelled.</p><p>On Mon, Bob B wrote:</p>' + xHtml],
    ['a P.S. after the sign-off', afterX('<p>Sent from my iPhone</p><p>P.S. Actually it moved to Tuesday.</p>')],
    ['a P.S. on the sign-off\'s line', afterX('<p>Sent from my iPhone P.S. Actually it moved to Tuesday.</p>')],
    ['news with an attribution on its line', '<p>CORRECTION: it moved to Tuesday. On Mon, Bob B wrote:</p>' + xHtml],
  ]) {
    const nf = message('m3', { html: s.html.replace(xHtml, body), from: 'Alice Example <alice@example.com>', subject: 'Fwd: Sample subject', at: 9000 })
    const kept = C.contentParts([x, nf]).parts.filter((p) => p.forwarded)
    assert.equal(kept.length, 1, label)
    assert.match(kept[0].text, /Tuesday|Cancelled/, label)
  }
  // Only an attribution, a sign-off and punctuation besides the repeat: nothing new, dropped.
  for (const extra of ['<p>On Mon, Aug 11, 2025 at 4:20 PM Sample Sender &lt;bob@example.com&gt; wrote:</p>', '<p>--</p><p>Sent from my iPhone</p>', '<p>---</p>']) {
    const nf = message('m3', { html: s.html.replace(xHtml, afterX(extra)), from: 'Alice Example <alice@example.com>', subject: 'Fwd: Sample subject', at: 9000 })
    assert.ok(C.contentParts([nf]).parts.find((p) => p.forwarded).text.includes(extra.includes('iPhone') ? 'iPhone' : extra.includes('wrote') ? 'wrote:' : '---'), 'the extra is in the forward: ' + extra)
    assert.equal(C.contentParts([x, nf]).parts.filter((p) => p.forwarded).length, 0, extra)
  }
  // A forward first, its original after it (not this case): both go.
  assert.equal(C.contentParts([fwd, x]).parts.filter((p) => p.forwarded).length, 1)
})

test('forwards, plain text: the Russian and German Gmail markers make a forwarded part as the English one does', () => {
  for (const [marker, label] of [['Пересылаемое сообщение', 'От'], ['Weitergeleitete Nachricht', 'Von'], ['Forwarded message', 'From']]) {
    const plain = `See below.\n\n---------- ${marker} ---------\n${label}: Ivan Petrov <ivan@example.com>\nDate: Mon, Aug 11, 2025\n\nThe server moves on Friday.\n`
    const r = C.contentParts([message('m1', { plain, subject: 'Fwd: move' })])
    assert.deepEqual(r.parts.map((p) => [p.forwarded === true, p.from]), [[false, 'Ann Smith'], [true, 'Ivan Petrov']], marker)
    assert.match(r.parts[1].text, /The server moves on Friday\./)
    assert.doesNotMatch(r.parts[0].text, /server moves/)
  }
})

test('forwards, plain text: a reply quoting a forward stays cut, its attribution in Russian too', () => {
  for (const attribution of ['11.08.2025 16:20, Иван Петров пишет:', '11.08.2025, 16:20, Иван Петров написал(а):', 'On Mon, Aug 11, 2025 Ivan Petrov <ivan@example.com> wrote:', 'Am 11.08.2025 schrieb Ivan Petrov:', 'Am Mo., 11. Aug. 2025 um 16:20 Uhr schrieb Ivan Petrov <ivan@example.com>:', 'пн, 11 авг. 2025 г. в 16:20, Иван Петров <ivan@example.com>:']) {
    const plain = `Thanks, done.\n\n${attribution}\n> ---------- Пересылаемое сообщение ---------\n> От: Bob <bob@example.com>\n>\n> The server moves on Friday.\n`
    const r = C.contentParts([message('m1', { plain, subject: 'Re: move' })])
    assert.deepEqual(r.parts.map((p) => p.forwarded === true), [false], attribution)
    assert.doesNotMatch(r.parts[0].text, /server moves/, attribution)
  }
})

test('forwards, plain text: a long hostile line does not stall the marker or attribution checks', () => {
  const sp = String.fromCharCode(0x3000)
  const plain = 'x\n\n' + '-'.repeat(20) + sp.repeat(40000) + '\n' + ' '.repeat(40000) + 'wrote' + sp.repeat(40000) + '\n> quoted\n'
  const t0 = Date.now()
  C.contentParts([message('m1', { plain })])
  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`)
})

test('plain text: a body line ending in an address and a colon is not an attribution unless a quote block follows it', () => {
  for (const line of ['Please write to bob@example.com:', 'Please write to Bob <bob@example.com>:']) {
    const plain = `Hi,\n\n${line}\n- the date\n- the room\n\nThanks\n`
    const r = C.contentParts([message('m1', { plain })])
    assert.equal(r.parts.length, 1, line)
    assert.match(r.parts[0].text, /- the date/, line)
    assert.match(r.parts[0].text, /Thanks/, line)
  }
  // Only right before the trailing quote block does it count, and then only that line joins the quote.
  const quoted = 'Hi,\n\nPlease write to Bob <bob@example.com>:\n- the date\n\nBob <bob@example.com>:\n> earlier text\n'
  const t = C.contentParts([message('m1', { plain: quoted })]).parts[0].text
  assert.match(t, /- the date/)
  assert.doesNotMatch(t, /earlier text/)
})

test('forwards, plain text: the person\'s note ending like an attribution does not make a quoted forward a quote', () => {
  const notes = ['Вот что Боб написал:', 'Forwarding the mail from Bob <bob@example.com>:', 'Am Montag schrieb mir Bob Folgendes:', 'Here is what Bob wrote:']
  for (const note of notes) {
    for (const marker of ['Begin forwarded message:', '---------- Forwarded message ---------']) {
      const plain = `${note}\n\n> ${marker}\n>\n> From: Bob Example <bob@example.com>\n> Subject: move\n>\n> The server moves on Friday.\n`
      const r = C.contentParts([message('m1', { plain, subject: 'Fwd: move' })])
      const f = r.parts.find((p) => p.forwarded)
      assert.ok(f, `${note} / ${marker}: ${JSON.stringify(r.parts)}`)
      assert.match(f.text, /The server moves on Friday\./)
      assert.match(r.parts[0].text, new RegExp(note.slice(0, 8)), 'the note stays the message\'s own text')
    }
  }
  // A dated attribution (a mail client's) before the same block: a reply quoting a forward, cut as before.
  for (const a of ['On Mon, Aug 11, 2025 at 4:20 PM Bob <bob@example.com> wrote:', '11.08.2025 16:20, Иван пишет:', 'Am Mo., 11. Aug. 2025 um 16:20 Uhr schrieb Bob <bob@example.com>:']) {
    const plain = `Done.\n\n${a}\n> Begin forwarded message:\n>\n> From: Carol <c@example.com>\n> old news\n`
    assert.deepEqual(C.contentParts([message('m1', { plain })]).parts.map((p) => p.forwarded === true), [false], a)
  }
})

test('plain text: a Russian or German Gmail attribution wrapped at the address is cut whole, not half left in the body', () => {
  for (const [l1, l2] of [['пн, 11 авг. 2025 г. в 16:20, Иван Петров <', 'ivan@example.com>:'], ['Am Mo., 11. Aug. 2025 um 16:20 Uhr schrieb Ivan Petrov <', 'ivan@example.com>:']]) {
    const plain = `Thanks, done.\n\n${l1}\n${l2}\n> earlier text\n`
    const t = C.contentParts([message('m1', { plain })]).parts[0].text
    assert.doesNotMatch(t, /16:20/, l1)
    assert.doesNotMatch(t, /earlier text/)
  }
})

test('forwards: the same-thread check stays bounded on near-miss texts from one outsider (a slow search held the host for seconds)', () => {
  const words = (n, seed) => Array.from({ length: n }, (_, j) => 'w' + ((j * 7 + seed) % 97)).join(' ')
  // Texts that differ only by a number before a long shared run: alerts, the slow case for a substring search.
  const textOf = (i, n) => 'x'.repeat(300) + i + ' ' + words(n, 3)
  const out = 'Alert Bot <alerts@outsider.example>'
  for (const [k, n, misses] of [[31, 1500, 150], [20, 40, 20]]) {
    const thread = Array.from({ length: k }, (_, i) => message('m' + i, { plain: textOf(i, n), from: out, at: 1000 + i }))
    const body = [...Array.from({ length: misses }, (_, j) => textOf(1000 + j, n)), ...Array.from({ length: k }, (_, i) => textOf(i, n))].join('\n\n')
    const fwd = message('f', { plain: 'FYI\n\n---------- Forwarded message ---------\nFrom: ' + out + '\n\n' + body, from: out, subject: 'Fwd: alerts', at: 9000 })
    const t0 = Date.now()
    const r = C.contentParts([...thread, fwd])
    const ms = Date.now() - t0
    assert.ok(ms < 1500, `k=${k}, ${body.length} characters: took ${ms} ms`)
    // The near-misses are news: the forward is kept either way.
    assert.ok(r.parts.some((p) => p.forwarded), `k=${k}`)
  }
})
