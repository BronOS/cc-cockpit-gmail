'use strict'
// Which view a mail opens in, in the mail window (0.6.0): Original (the mail as
// its sender made it, in a sandboxed frame) or Reader (the clean reading layout). The person's last
// choice per sender address is kept app-wide (ctx.appStorage, VIEWS_KEY: every window and project
// sees it, as with the always-show senders), and the app setting `defaultView` covers a sender with
// no choice yet. The window's page tells the owner's switch as its message `view` (a guest's is not kept).
// Pure, so node:test checks it; the host reads and writes the store.

const VIEWS = ['original', 'reader']
const VIEWS_KEY = 'viewBySender'
const MAX_VIEW_SENDERS = 500 // the oldest choice goes first past it
const ADDRESS = /^[^\s@<>"]{1,64}@[^\s@<>"]{1,253}$/

/** The stored choices as `[[address, view]]`, oldest first: lower-case addresses, each once, known views only. */
function cleanViews(raw) {
  const out = new Map()
  for (const pair of Array.isArray(raw) ? raw : []) {
    if (!Array.isArray(pair) || pair.length !== 2) continue
    const a = typeof pair[0] === 'string' ? pair[0].trim().toLowerCase() : ''
    if (!ADDRESS.test(a) || !VIEWS.includes(pair[1])) continue
    out.delete(a)
    out.set(a, pair[1])
  }
  return [...out].slice(-MAX_VIEW_SENDERS)
}

/**
 * The view a mail from `address` opens in: the person's choice for it, else the setting's default. The default
 * `auto` (the setting's own default) goes by the mail: a designed one (designedMail) as its sender made it, a plain
 * one as simple text.
 */
function viewFor(stored, address, dflt = 'auto', designed = false) {
  const a = String(address || '').toLowerCase()
  const hit = a ? stored.find(([x]) => x === a) : null
  if (hit) return hit[1]
  if (dflt === 'reader' || dflt === 'original') return dflt
  return designed ? 'original' : 'reader'
}

// White or no background is how a mail client writes a plain mail; any other colour is a design.
const PLAIN_BACKGROUND = /^(?:transparent|none|inherit|initial|unset|white|#fff|#ffffff|rgba?\(\s*255\s*,\s*255\s*,\s*255\s*(?:,\s*[\d.]+\s*)?\))(?![\w#-])/i

/**
 * Whether a message's HTML is a designed mail (a newsletter, a receipt, a service's notice with its own layout) rather
 * than a conversation written in a mail client: layout tables (two or more, or one set to a page's width or marked as
 * presentation), a background colour or picture, or a picture of its own (not a small logo or a spacer: under 200 px
 * wide or under 100 px tall). A guess from the markup: a wrong one costs a ⋯ click, and the person's pick for the
 * sender is kept. Only the markup is read (the Original's sanitized HTML), never a remote resource.
 */
function designedMail(html) {
  const s = String(html || '')
  if (!s) return false
  if ((s.match(/<table\b/gi) || []).length >= 2) return true
  for (const t of s.match(/<table\b[^>]*>/gi) || []) {
    const w = /\bwidth\s*=\s*["']?(\d+)(%?)/i.exec(t)
    if (w && (w[2] ? Number(w[1]) >= 90 : Number(w[1]) >= 400)) return true
    if (/\brole\s*=\s*["']?presentation/i.test(t)) return true
  }
  if (/\bbgcolor\s*=/i.test(s) || /\bbackground\s*=/i.test(s)) return true
  for (const m of s.matchAll(/background(?:-color|-image)?\s*:\s*([^;"'}]*)/gi)) {
    if (!PLAIN_BACKGROUND.test(m[1].trim())) return true
  }
  for (const img of s.match(/<img\b[^>]*>/gi) || []) {
    const w = /\bwidth\s*=\s*["']?(\d+)/i.exec(img)
    const h = /\bheight\s*=\s*["']?(\d+)/i.exec(img)
    if ((!w || Number(w[1]) >= 200) && (!h || Number(h[1]) >= 100)) return true
  }
  return false
}

/** The list with `address`'s choice set (moved to the newest end), bounded; the same list for a bad input. */
function chooseView(stored, address, view) {
  const a = String(address || '').trim().toLowerCase()
  if (!ADDRESS.test(a) || !VIEWS.includes(view)) return stored
  return cleanViews([...stored.filter(([x]) => x !== a), [a, view]])
}

module.exports = { cleanViews, viewFor, designedMail, chooseView, VIEWS, VIEWS_KEY, MAX_VIEW_SENDERS }
