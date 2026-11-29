'use strict'
// content.js (0.9.0): a message's reading text with quoted history and the sender's footer cut, the parts'
// caps, `from` and `self`, and which pictures go with the newest message (docs/design.md "Full items for other plugins").
const test = require('node:test')
const assert = require('node:assert/strict')
const C = require('../dist/lib/content')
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
    payload: { partId: '', mimeType: 'multipart/mixed', filename: '', headers: [{ name: 'From', value: o.from || '"Ann Smith" <ann@acme.com>' }], body: { size: 0 }, parts },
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
