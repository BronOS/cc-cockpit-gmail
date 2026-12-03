'use strict'
// The mail window page's decisions, kept free of the DOM so node:test can check them (test/thread.test.js requires
// this file; thread.html loads it as a classic script before thread.js, where these functions become globals).
// The host decides every click again by the copy's access; these only keep a page from offering what its copy may
// not use.

/** What the access the app gave this copy (`init.access`) lets its page draw. */
function pageAccess(access) {
  const write = access === 'owner' || access === 'write'
  // Core gives a read view no header buttons (Ask, ⋯): its page draws its own Notes toggle and ⋯ instead.
  return { write, owner: access === 'owner', ownTools: !write }
}

/**
 * The ⋯ menu of one copy: `[{ id, kind: 'heading' | 'note' | 'radio' | 'action' | 'separator', label, checked? }]`.
 * The view switch only on a mail with an original (a read copy's switch stays in its own copy), with the line that
 * says the owner's pick is kept for the sender; the pictures' actions only while some wait, and only those the copy's
 * state offers (the host's projectFor: Show for owner and write, Always for the owner); Open in Gmail for the copies
 * with the header's ↗ (owner and write).
 * @param {{ hasOriginal: boolean, sender?: string, keepView?: boolean, remembered?: boolean, picturesWaiting: boolean, images?: { show?: boolean, always?: string } | null, openGmail?: boolean }} s
 * @param {'original' | 'reader'} view the view shown now
 */
function menuItems(s, view) {
  const out = []
  if (s && s.hasOriginal) {
    out.push({ id: 'heading', kind: 'heading', label: s.sender ? `Show mail from ${s.sender}` : 'Show this mail' })
    out.push({ id: 'original', kind: 'radio', label: 'As the sender designed it', checked: view === 'original' })
    out.push({ id: 'reader', kind: 'radio', label: 'Simple text', checked: view !== 'original' })
    if (s.keepView === true && s.sender) out.push({ id: 'kept', kind: 'note', label: s.remembered === true ? 'Remembered for this sender' : 'Your pick is remembered for this sender' })
  }
  const im = s && s.picturesWaiting && s.images && typeof s.images === 'object' ? s.images : null
  const pictures = []
  if (im && im.show === true) pictures.push({ id: 'showImages', kind: 'action', label: 'Show images in this mail' })
  if (im && typeof im.always === 'string' && im.always) pictures.push({ id: 'alwaysShow', kind: 'action', label: `Always show from ${im.always}` })
  if (pictures.length) out.push({ id: 'heading', kind: 'heading', label: 'Remote images' }, ...pictures)
  if (s && s.openGmail === true) {
    if (out.length) out.push({ id: 'separator', kind: 'separator', label: '' })
    out.push({ id: 'openGmail', kind: 'action', label: '↗ Open in Gmail' })
  }
  return out
}

/** The number the document's images bar starts with ("4 remote images are not shown …"); 0 when none. */
function barCount(text) {
  const m = /^\s*(\d+)/.exec(String(text || ''))
  return m ? Number(m[1]) : 0
}

/** The quiet line under a mail whose pictures wait: "🖼 4 pictures hidden"; '' for none. */
function picturesLine(n) {
  if (!Number.isFinite(n) || n <= 0) return ''
  return `🖼 ${n} picture${n === 1 ? '' : 's'} hidden`
}

/**
 * What a drawer request does, given the drawer now (`{ isOpen, selected }`): `{ do: 'toggle' }` (the Ask button: on the
 * last tab chosen), `{ do: 'open', tab }`, `{ do: 'close' }`, or null. A toggle naming a tab (a read copy's Notes) closes
 * the drawer only when it is open on that tab, else opens it there.
 */
function drawerStep(m, now) {
  if (!m || typeof m !== 'object') return null
  const tab = typeof m.tab === 'string' && m.tab ? m.tab : null
  if (m.toggle === true) {
    if (!tab) return { do: 'toggle' }
    return now && now.isOpen && now.selected === tab ? { do: 'close' } : { do: 'open', tab }
  }
  return { do: 'open', tab }
}

/** The toast after a view switch: the owner's is remembered for the sender; anyone else's is this window only. */
function viewToast(kept, sender, view) {
  const name = view === 'original' ? 'as the sender designed it' : 'as simple text'
  if (kept && sender) return `Mail from ${sender} opens ${name} from now on`
  return `Shown ${name} in this window only.`
}

/*
 * The height of a message's "as the sender designed it" frame. The frame runs no script and has an opaque origin,
 * so the page cannot measure what is inside: an estimate from the frame's own document (the frame's padding, the
 * text in lines at about 80 characters, each block break more than a line since mail tables pad their cells, each
 * picture its height attribute or 160 px), at least ORIGINAL_MIN_PX. It errs high: a frame cut short looks broken,
 * one a little tall only shows some white.
 * The page caps it at 70vh (the frame's height before, so a long mail is as it was: it scrolls inside); a short
 * mail no longer sits in a mostly blank box. Too low only costs a scroll inside the frame.
 */
const ORIGINAL_MIN_PX = 160
const ORIGINAL_LINE_PX = 24
const ORIGINAL_BLOCK_PX = 28
const ORIGINAL_BASE_PX = 96
const ORIGINAL_CHARS_PER_LINE = 80
function originalHeight(html) {
  const s = String(html || '')
  const at = s.search(/<body\b/i)
  const body = (at >= 0 ? s.slice(at) : s).replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
  const text = body.replace(/<[^>]*>/g, ' ').replace(/&[#a-z0-9]+;/gi, 'x').replace(/\s+/g, ' ').trim()
  const breaks = (body.match(/<(?:br|p|div|tr|li|h[1-6]|hr|blockquote)\b/gi) || []).length
  let pictures = 0
  for (const m of body.match(/<img\b[^>]*>/gi) || []) {
    const h = /\bheight\s*=\s*["']?(\d{1,4})/i.exec(m)
    pictures += h ? Math.min(Number(h[1]), 2000) : 160
  }
  const lines = Math.ceil(text.length / ORIGINAL_CHARS_PER_LINE)
  return Math.max(ORIGINAL_MIN_PX, Math.round(ORIGINAL_BASE_PX + lines * ORIGINAL_LINE_PX + breaks * ORIGINAL_BLOCK_PX + pictures))
}

/**
 * An avatar's colour, the same for one person in every copy and every window: a hash of the address (or the name)
 * into a fixed palette of bright colours that dark initials read on. The initials say who it is; the colour only
 * tells people apart at a glance.
 */
const AVATAR_COLOURS = ['#7aa2f7', '#bb9af7', '#9ece6a', '#e0af68', '#7dcfff', '#f7768e', '#73daca', '#ff9e64']
function avatarColour(key) {
  const s = String(key || '').trim().toLowerCase()
  let h = 0
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) >>> 0
  return AVATAR_COLOURS[h % AVATAR_COLOURS.length]
}

/** How long a toast stays: longer texts (a refusal's reason) longer, at most 8 s. */
function toastMs(text) {
  return Math.min(8000, 2600 + String(text || '').length * 35)
}

if (typeof module !== 'undefined' && module.exports) module.exports = { pageAccess, menuItems, barCount, picturesLine, drawerStep, viewToast, originalHeight, toastMs, avatarColour, AVATAR_COLOURS, ORIGINAL_MIN_PX }
