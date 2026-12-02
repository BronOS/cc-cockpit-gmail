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
 * The ⋯ menu of one copy: `[{ id, kind: 'heading' | 'radio' | 'action', label, checked? }]`. The view switch only on a
 * mail with an original (a read copy's switch stays in its own copy); the pictures' actions only while some wait, and
 * only those the copy's state offers (the host's projectFor: Show for owner and write, Always for the owner).
 * @param {{ hasOriginal: boolean, sender?: string, picturesWaiting: boolean, images?: { show?: boolean, always?: string } | null }} s
 * @param {'original' | 'reader'} view the view shown now
 */
function menuItems(s, view) {
  const out = []
  if (s && s.hasOriginal) {
    out.push({ id: 'heading', kind: 'heading', label: s.sender ? `Show mail from ${s.sender}` : 'Show this mail' })
    out.push({ id: 'original', kind: 'radio', label: 'As the sender designed it', checked: view === 'original' })
    out.push({ id: 'reader', kind: 'radio', label: 'Simple text', checked: view !== 'original' })
  }
  const im = s && s.picturesWaiting && s.images && typeof s.images === 'object' ? s.images : null
  if (im && im.show === true) out.push({ id: 'showImages', kind: 'action', label: 'Show images' })
  if (im && typeof im.always === 'string' && im.always) out.push({ id: 'alwaysShow', kind: 'action', label: `Always show from ${im.always}` })
  return out
}

/** The number the document's images bar starts with ("4 remote images are not shown …"); 0 when none. */
function barCount(text) {
  const m = /^\s*(\d+)/.exec(String(text || ''))
  return m ? Number(m[1]) : 0
}

/** The quiet line under a mail whose pictures wait: "4 pictures hidden"; '' for none. */
function picturesLine(n) {
  if (!Number.isFinite(n) || n <= 0) return ''
  return `${n} picture${n === 1 ? '' : 's'} hidden`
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
  if (kept && sender) return `Mail from ${sender} will open ${name}.`
  return `Shown ${name} in this window only.`
}

if (typeof module !== 'undefined' && module.exports) module.exports = { pageAccess, menuItems, barCount, picturesLine, drawerStep, viewToast }
