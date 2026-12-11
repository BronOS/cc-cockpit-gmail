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
// - Forwards (0.11.0, the feed's `forwarded` feature): a mail forwarded inside a message (the fold sanitize.js marks
//   `mail-forward`: Gmail's and Apple Mail's forward headers, Outlook on the web by the Subject's first prefix) is
//   not cut with the quotes: it is its own part right after its message, `forwarded: true`, `from` its header's
//   sender (display name, else address), `time` its message's, never `self` (the forwarded words are not the
//   account's even when the person forwarded them). Its header lines stay in its text (the original date and
//   subject), the marker line goes. Its pictures are not sent (the newest message's own only, as before).
//   That `from` is a claim: anyone can type a forward header into a mail, and nothing here checks it against
//   a real message. It stays a plain name (the contract's `from` is a display name, ≤ 120, and a reader that
//   does not know `forwarded` shows it as one); `forwarded: true` is the label that says so, and a reader that
//   presents senders as known (a model's trusted facts) must say "as the forward claims" for such a part.
// - Caps: a part 10,000 characters, cut at its end; then the oldest messages go whole, each with its forward (one
//   unit: a forward kept without its message, or the reverse, would say something the thread did not), until the
//   total is at most 50,000, except the first (the thread's opening, which is often "FYI, see below"), which stays.
// - `from`: the display name, else the address, at most 120; `self` marks the account's own
//   messages, so a summary can tell "he replied" from "they ask".
// - Pictures: the newest message's only, an inline one only when the kept text shows it (a reply
//   carries the quoted mail's inline pictures as parts of its own), attached ones always; each checked at
//   both ends (`complete`), since a cut-off picture made the model describe what was not there (a
//   truncated PNG read as "a black screen").
// - No text at all (an empty mail) is `parts: []`, not null: null means "not now, ask again", and an
//   empty mail would be asked about forever. The caller makes its line from the title and preview.

const { sanitizeHtml, htmlToText, textToHtml, isForwardSubject, isForwardMarker, isAttribution } = require('./sanitize')
const { walkMessage } = require('./mime')
const { compactMessage, parseAddress, displayName } = require('./model')
const { RASTER } = require('./images')
const { cut } = require('./util')

const PART_MAX = 10000
const TOTAL_MAX = 50000
const FROM_MAX = 120
const NAME_MAX = 200
const MAX_IMAGES = 4

/**
 * One message's reading text with quotes and the footer cut, the cid keys of the inline pictures that
 * text shows, and the mail it forwards (null for none).
 * @param {object} raw a format=full message
 * @param {Map<string, { html?: string, plain?: string }>} [bodies] the long bodies fetched apart (host bigBodies)
 * @returns {{ text: string, cids: Set<string>, forward: { text: string, from?: string } | null }}
 */
function messageContent(raw, bodies) {
  const w = walkMessage(raw)
  const extra = bodies && bodies.get(String(raw.id))
  const html = w.html || (extra && extra.html) || ''
  const plain = w.plain || (extra && extra.plain) || ''
  const forward = isForwardSubject(compactMessage(raw).subject)
  const cids = new Set()
  const forwards = []
  let text = ''
  if (html.trim()) {
    // Each inline picture gets an asset id, so the kept text can say which of them it shows.
    const idOf = new Map() // cid key -> asset id
    const r = sanitizeHtml(html, {
      cid: (k) => {
        if (!idOf.has(k)) idOf.set(k, `c${idOf.size}`)
        return idOf.get(k)
      },
      forward,
    })
    const shown = new Set()
    text = htmlToText(r.html, { cut: true, assets: shown, forwards })
    for (const [k, id] of idOf) if (shown.has(id)) cids.add(k)
  }
  // The plain part when the HTML gave nothing at all (a forward is something: "Fwd:" with no note of its own).
  if (!text.trim() && !forwards.length && plain.trim()) text = htmlToText(textToHtml(plain, { forward }), { cut: true, forwards })
  // The snippet only when no body could be read at all: it is the body's start, quotes included, so for a
  // body that is all quote (the cut left nothing) it would bring back what the cut removed.
  if (!html.trim() && !plain.trim()) text = compactMessage(raw).snippet
  return { text: String(text).trim(), cids, forward: forwardOf(forwards) }
}

// A header line of a forward ("Subject: …", "Date: …"): a short label and a colon.
const HEADER_LINE = /^[^\s:][^:]{0,29}:\s/u

/** The forward's opening header lines without the blank lines Apple Mail's layout leaves between them. */
function tightHeader(lines) {
  let end = 0
  while (end < lines.length && (HEADER_LINE.test(lines[end]) || (!lines[end].trim() && end + 1 < lines.length && HEADER_LINE.test(lines[end + 1])))) end++
  return [...lines.slice(0, end).filter((l) => l.trim()), ...lines.slice(end)]
}

// The forward header's sender line, in the languages sanitize.js knows the markers in. Matched on a line cut to
// FROM_LINE_MAX first, with nothing after the colon that overlaps (the value is trimmed after): the forward is an
// outsider's text, uncut until the part cap, and the old `\s*:\s*(.+)$` backtracked quadratically on a "From:" and
// a long run of whitespace tidyText does not fold (U+3000) ended by a CR, 3 s for 40,000 characters in the
// window's one plugin host, where no timeout can interrupt it.
const FROM_LINE = /^\s*(?:from|от|von)\s*:(.*)$/iu
const FROM_LINE_MAX = 300
// The header is the first lines of the forward; a "From:" further down is the forwarded mail's own text.
const HEADER_LINES = 8

/**
 * The forwarded part's text and sender from the forward folds' texts (more than one in a message: one part,
 * in order). The marker line ("---------- Forwarded message ---------") is dropped; the header stays.
 */
function forwardOf(texts) {
  if (!texts.length) return null
  let lines = texts.join('\n\n').split('\n')
  if (lines.length && isForwardMarker(lines[0])) lines.shift()
  lines = tightHeader(lines)
  const text = lines.join('\n').trim()
  if (!text) return null
  const out = { text }
  for (const l of lines.slice(0, HEADER_LINES)) {
    const m = FROM_LINE.exec(l.slice(0, FROM_LINE_MAX))
    if (!m) continue
    const from = cut(displayName(parseAddress(m[1].trim())), FROM_MAX)
    if (from) out.from = from
    break
  }
  return out
}

// A message's own text shorter than this never counts as forwarded again ("ok" is in many forwards).
const SAME_MIN = 40
// What a repeat may hold besides the thread's texts: an attribution line, a signature's sign-off, punctuation. Any
// other words are news, however short ("No. Cancelled."), and the forward is sent whole.
const SIGNATURE_STARTS = ['-- ', '—', 'sent from my ', 'get outlook for ', 'отправлено с ', 'отправлено из ', 'von meinem ', 'gesendet von ']
const SIGNATURE_MAX = 120
const hasLetter = (s) => /\p{L}/u.test(s)
/** A piece of a forward left once the thread's texts are taken out that adds nothing (see SIGNATURE_STARTS). */
function noNews(piece) {
  const p = piece.trim()
  if (!hasLetter(p)) return true
  if (isAttribution(p)) return true
  const l = p.toLowerCase()
  return p.length <= SIGNATURE_MAX && SIGNATURE_STARTS.some((s) => l.startsWith(s))
}
// The forward header's labels (the header lines are not the forwarded text): English, Russian, German.
const HEADER_LABELS = new Set(['from', 'date', 'sent', 'subject', 'to', 'cc', 'от', 'дата', 'отправлено', 'тема', 'кому', 'копия', 'von', 'datum', 'gesendet', 'betreff', 'an'])

/** The forward's text below its header lines. */
function forwardBody(text) {
  const lines = text.split('\n')
  let i = 0
  for (; i < lines.length; i++) {
    const l = lines[i]
    if (!l.trim()) continue
    const c = l.indexOf(':')
    if (c <= 0 || c > 20 || !HEADER_LABELS.has(l.slice(0, c).trim().toLowerCase())) break
  }
  return lines.slice(i).join('\n')
}

/**
 * Whether a forward repeats what the thread already has: its body, with every earlier message's own text it holds
 * taken out (spaces collapsed, each at least SAME_MIN characters), leaves at most SAME_SLACK characters, and one of
 * those texts is from the sender its header names (or either sender is unknown).
 */
function sameAsEarlier(forward, earlier, flat) {
  // The thread's texts are cut out on a line break of their own, so what is left splits into the pieces between.
  let rest = flat(forwardBody(forward.text))
  let sender = false
  for (const e of earlier) {
    if (e.flat.length < SAME_MIN || !rest.includes(e.flat)) continue
    rest = rest.split(e.flat).join('\n')
    if (!forward.from || !e.from || forward.from === e.from) sender = true
  }
  return sender && rest.split('\n').every(noNews)
}

/**
 * The parts of FeedContent, oldest first, within the caps; none when no message has any text. Then the
 * message whose pictures go along: the newest one still sent (after the total cap: a message the cap
 * dropped sends nothing, pictures included) that the person did not write (their own replies go in the
 * text only). A message with no text has no part to drop and stays eligible (an image-only mail).
 * @param {object[]} messages format=full messages, oldest first
 * @param {{ account?: string, bodies?: Map }} o `account`: the signed-in address (lower case)
 * @returns {{ parts: { from?: string, time?: number, self?: true, forwarded?: true, text: string }[], pictures: number, cids: Set<string> }}
 *   `pictures`: that message's index in `messages`, -1 for none; `cids`: those its sent text shows, none when
 *   its text was cut, since the cut may have removed where a picture stood (a picture's place is not kept)
 */
function contentParts(messages, o = {}) {
  let kept = [] // { i, parts, size, cids, whole }: a message's part and its forward's, one unit
  const mine = new Set()
  const textless = []
  const earlier = [] // { from, flat }: each message's own text so far, for a forward of one of them
  const flat = (s) => s.replace(/\s+/g, ' ').trim()
  messages.forEach((raw, i) => {
    const m = compactMessage(raw)
    const c = messageContent(raw, o.bodies)
    if (o.account && m.address === o.account) mine.add(i)
    const parts = []
    if (c.text) {
      const p = { text: cut(c.text, PART_MAX) }
      const from = cut(m.from || m.address, FROM_MAX)
      if (from) p.from = from
      if (m.at > 0) p.time = m.at
      if (mine.has(i)) p.self = true
      parts.push(p)
    }
    // A forward of a message this thread already has (the person's "Fwd: X" threaded with X): X is a part already, so
    // the forward would send its text twice. Before forwards were parts it was cut as a quote; it still is.
    const again = c.forward && sameAsEarlier(c.forward, earlier, flat)
    if (c.text) earlier.push({ from: cut(m.from || m.address, FROM_MAX), flat: flat(c.text) })
    if (c.forward && !again) {
      const f = { text: cut(c.forward.text, PART_MAX) }
      if (c.forward.from) f.from = c.forward.from
      if (m.at > 0) f.time = m.at
      f.forwarded = true
      parts.push(f)
    }
    if (!parts.length) return void textless.push({ i, cids: c.cids, whole: true })
    kept.push({ i, parts, size: parts.reduce((n, p) => n + p.text.length, 0), cids: c.cids, whole: c.text.length <= PART_MAX })
  })
  let total = kept.reduce((n, k) => n + k.size, 0)
  // The opening stays: what the thread is about. A unit is at most two parts of PART_MAX, so two units always fit.
  while (total > TOTAL_MAX && kept.length > 2) {
    total -= kept[1].size
    kept = [kept[0], ...kept.slice(2)]
  }
  const pick = [...kept, ...textless].filter((k) => !mine.has(k.i)).sort((a, b) => b.i - a.i)[0]
  return { parts: kept.flatMap((k) => k.parts), pictures: pick ? pick.i : -1, cids: pick && pick.whole ? pick.cids : new Set() }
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
