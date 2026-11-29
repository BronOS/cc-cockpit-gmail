'use strict'
// `content(id)` of the inbox-feed (0.9.0; Inbox's design-v2 "content", docs/design.md "Full items for other plugins"):
// a thread's messages as the text the mail window's reading layout shows, for another plugin (bronos.fm
// writes a one-line summary of it). Pure: the host fetches the thread and the pictures.
//
// - The text: the HTML part when the message has one (the reading layout's choice, document.js),
//   sanitized as the window does and read back by htmlToText with `cut`, which skips every <details>:
//   that is where sanitizeHtml folds quoted history (Gmail, Apple Mail, Outlook, Yahoo) and the sender's
//   footer, and where textToHtml folds a plain body's trailing quote. A plain-only message goes through
//   textToHtml for the same fold. Known limits (README): a personal signature is not cut, nor a footer
//   above a quote (foldFooter folds nothing then), and a sender's own <details> goes too.
// - Caps: a message 10,000 characters, cut at its end; then the oldest messages go whole until the
//   total is at most 50,000, except the first (the thread's opening), which stays.
// - `from`: the display name, else the address, at most 120; `self` marks the account's own
//   messages, so a summary can tell "he replied" from "they ask".
// - Pictures: the newest message's only, an inline one only when the kept text shows it (a reply
//   carries the quoted mail's inline pictures as parts of its own), attached ones always; each checked at
//   both ends (`complete`), since a cut-off picture made the model describe what was not there (a
//   truncated PNG read as "a black screen").
// - No text at all (an empty mail) is `parts: []`, not null: null means "not now, ask again", and an
//   empty mail would be asked about forever. The caller makes its line from the title and preview.

const { sanitizeHtml, htmlToText, textToHtml } = require('./sanitize')
const { walkMessage } = require('./mime')
const { compactMessage } = require('./model')
const { RASTER } = require('./images')
const { cut } = require('./util')

const PART_MAX = 10000
const TOTAL_MAX = 50000
const FROM_MAX = 120
const NAME_MAX = 200
const MAX_IMAGES = 4

/**
 * One message's reading text with quotes and the footer cut, and the cid keys of the inline pictures
 * that text shows.
 * @param {object} raw a format=full message
 * @param {Map<string, { html?: string, plain?: string }>} [bodies] the long bodies fetched apart (host bigBodies)
 * @returns {{ text: string, cids: Set<string> }}
 */
function messageContent(raw, bodies) {
  const w = walkMessage(raw)
  const extra = bodies && bodies.get(String(raw.id))
  const html = w.html || (extra && extra.html) || ''
  const plain = w.plain || (extra && extra.plain) || ''
  const cids = new Set()
  let text = ''
  if (html.trim()) {
    // Each inline picture gets an asset id, so the kept text can say which of them it shows.
    const idOf = new Map() // cid key -> asset id
    const r = sanitizeHtml(html, {
      cid: (k) => {
        if (!idOf.has(k)) idOf.set(k, `c${idOf.size}`)
        return idOf.get(k)
      },
    })
    const shown = new Set()
    text = htmlToText(r.html, { cut: true, assets: shown })
    for (const [k, id] of idOf) if (shown.has(id)) cids.add(k)
  }
  if (!text.trim() && plain.trim()) text = htmlToText(textToHtml(plain), { cut: true })
  // The snippet only when no body could be read at all: it is the body's start, quotes included, so for a
  // body that is all quote (the cut left nothing) it would bring back what the cut removed.
  if (!html.trim() && !plain.trim()) text = compactMessage(raw).snippet
  return { text: String(text).trim(), cids }
}

/**
 * The parts of FeedContent, oldest first, within the caps; none when no message has any text. Then the
 * message whose pictures go along: the newest one still sent (after the total cap: a message the cap
 * dropped sends nothing, pictures included) that the person did not write (their own replies go in the
 * text only). A message with no text has no part to drop and stays eligible (an image-only mail).
 * @param {object[]} messages format=full messages, oldest first
 * @param {{ account?: string, bodies?: Map }} o `account`: the signed-in address (lower case)
 * @returns {{ parts: { from?: string, time?: number, self?: true, text: string }[], pictures: number, cids: Set<string> }}
 *   `pictures`: that message's index in `messages`, -1 for none; `cids`: those its sent text shows, none when
 *   its text was cut, since the cut may have removed where a picture stood (a picture's place is not kept)
 */
function contentParts(messages, o = {}) {
  let kept = [] // { i, part, cids, whole }
  const mine = new Set()
  const textless = []
  messages.forEach((raw, i) => {
    const m = compactMessage(raw)
    const c = messageContent(raw, o.bodies)
    if (o.account && m.address === o.account) mine.add(i)
    if (!c.text) return void textless.push({ i, cids: c.cids, whole: true })
    const p = { text: cut(c.text, PART_MAX) }
    const from = cut(m.from || m.address, FROM_MAX)
    if (from) p.from = from
    if (m.at > 0) p.time = m.at
    if (mine.has(i)) p.self = true
    kept.push({ i, part: p, cids: c.cids, whole: c.text.length <= PART_MAX })
  })
  let total = kept.reduce((n, k) => n + k.part.text.length, 0)
  // The opening stays: what the thread is about. Each part is at most PART_MAX, so two always fit.
  while (total > TOTAL_MAX && kept.length > 2) {
    total -= kept[1].part.text.length
    kept = [kept[0], ...kept.slice(2)]
  }
  const pick = [...kept, ...textless].filter((k) => !mine.has(k.i)).sort((a, b) => b.i - a.i)[0]
  return { parts: kept.map((k) => k.part), pictures: pick ? pick.i : -1, cids: pick && pick.whole ? pick.cids : new Set() }
}

/**
 * The picture parts of a message content may carry, for images.selectImages: png, jpeg, gif and webp
 * only (the bytes are checked again once fetched), an inline one only when its cid is in `cids`.
 * @param {object} raw the newest message
 * @param {Set<string>} cids from contentParts
 */
function imageParts(raw, cids) {
  const at = Number(raw.internalDate) || 0
  return walkMessage(raw)
    .images.filter((i) => RASTER.has(i.mime) && (!i.inline || cids.has(i.cid)))
    .map((i) => ({ ...i, name: cut(i.name, NAME_MAX), messageId: String(raw.id), at }))
}

const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]) // the IEND chunk's type and CRC

/**
 * Whether a picture's bytes end the way its format ends (its start is images.sniff's): PNG with the IEND
 * chunk, JPEG with FF D9, GIF with 3B, WebP with a RIFF size of the whole file. Only here: the mail window
 * keeps drawing what the browser can draw of a cut-off picture.
 * @param {Uint8Array} bytes
 * @param {string} mime the sniffed type
 */
function complete(bytes, mime) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const n = b.length
  if (mime === 'image/png') return n >= 8 && b.subarray(n - 8).equals(PNG_END)
  if (mime === 'image/jpeg') return n >= 2 && b[n - 2] === 0xff && b[n - 1] === 0xd9
  if (mime === 'image/gif') return n >= 1 && b[n - 1] === 0x3b
  if (mime === 'image/webp') return n >= 12 && b.readUInt32LE(4) === n - 8
  return false
}

module.exports = { messageContent, contentParts, imageParts, complete, PART_MAX, TOTAL_MAX, FROM_MAX, MAX_IMAGES }
