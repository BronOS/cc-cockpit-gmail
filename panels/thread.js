'use strict'
/* global document, window, ccPanel, ccKit, pageAccess, menuItems, barCount, picturesLine, drawerStep, viewToast, originalHeight, toastMs, avatarColour, HIDDEN_PICTURE */
// The mail window (0.10.0: one column, the mail first). The host (dist/host.js, through the kit's makePage) sends
// this copy `cc-kit.init` (its access, the app's word, and its first drawer tab), then the mail (`cc-kit.state`:
// { key, title, html, aside, assets, originals, view, start, images, imagesStatus, barHidden, unread, sender, keepView,
//   remembered, hidden },
// already cut down to what this copy may use: projectFor), or loading / failed. Its own messages:
//   { type: 'asset', id, dataUrl }        a remote picture a Show images press loaded
//   { type: 'images', hideBar, status }   that press is over: the line goes (or stays, with why)
//   { type: 'read', unread }              the thread was marked read or unread (kept in the state)
//   { type: 'menu' }                      the header's ⋯ in this view: open (or close) the menu
// and `cc-kit.drawer` (the header's Ask in this view) through the kit's connect. To the host: { type: 'showImages' },
// { type: 'alwaysShow' }, { type: 'view', view } (the owner's switch, kept for the sender), { type: 'openGmail' } (⋯'s
// Open in Gmail) and { type: 'drawer', open } (Ask drawn pressed while the drawer is open). The host decides each by
// this copy's access again; a control drawn here is only a hint. Core draws the header (Discuss, Ask, ✓ / ◉, ↗, ⋯, ✕)
// for owner and write copies; a read copy has no header buttons, so its page draws a Notes toggle and its own ⋯.
//
// Never innerHTML: the mail goes through the kit's renderer (Simple text) or the kit's sandboxed frame (as the sender
// designed it), every other text through textContent. The document's parts (the images bar, the recipients line)
// are hidden or shown, never removed or added to, so the notes' anchors count the same text in
// every copy. The decisions are in threadlogic.js (loaded first, node-tested).

const $ = (id) => document.getElementById(id)
const scroll = $('scroll')
const col = $('col')
const drawerHost = $('drawer')
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
  for (const k of kids) n.append(k)
  return n
}

let init = { access: 'read', tab: 'ask', features: ccKit.features() }
let mounted = []
let win = null // the drawn mail: { doc, assets, originals: Map(id -> mounted frame), drawer, menu, ... }
let toastTimer = 0

function reset() {
  for (const m of mounted) m.destroy()
  mounted = []
  win = null
  col.replaceChildren()
  drawerHost.replaceChildren()
  $('menu').hidden = true
  $('details').hidden = true
}

ccKit.connect({
  init(info) {
    init = info
  },
  loading() {
    reset()
    col.append(el('p', { class: 'muted' }, 'Loading…'))
  },
  failed(f) {
    reset()
    mounted.push(ccKit.mountError(col, { message: f.message, retry: f.retry }))
  },
  state(s) {
    draw(s)
  },
  message(m) {
    onHost(m)
  },
  drawer(m) {
    if (win) applyDrawer(drawerStep(m, drawerNow()))
  },
})

function draw(s) {
  reset()
  if (!s || typeof s !== 'object') return
  const access = pageAccess(init.access)
  const assets = new Map()
  for (const a of Array.isArray(s.assets) ? s.assets : []) if (a && typeof a.id === 'string' && typeof a.dataUrl === 'string') assets.set(a.id, a.dataUrl)
  const assetOf = (id) => assets.get(id) || null
  const originals = new Map()
  for (const o of Array.isArray(s.originals) ? s.originals : []) if (o && typeof o.id === 'string' && typeof o.html === 'string') originals.set(o.id, o.html)
  const sender = typeof s.sender === 'string' ? s.sender : ''

  // A read copy's own controls (no header buttons there): Notes and ⋯, at the top right of the column.
  const tools = el('div', { class: 'own-tools', hidden: '' })
  col.append(tools)

  const doc = ccKit.renderDocument(col, { html: typeof s.html === 'string' ? s.html : '' }, { assets: assetOf, start: s.start === 'end' ? 'end' : 'top' })
  // The kit's mail reading layout (.cc-kit-doc.mail in cc-kit.css: width, type, placeholders, the folded footer) is
  // scoped to a root with the mail class; the renderer does not add it.
  doc.root.classList.add('mail')
  mounted.push(doc)
  win = { doc, assets, originals: new Map(), view: s.view === 'original' && originals.size ? 'original' : 'reader', drawer: null, s, sender }

  // Each person's avatar in their own colour, by the address in its title (the same in every copy).
  for (const a of doc.root.querySelectorAll('.mail-avatar')) a.style.background = avatarColour(a.getAttribute('title') || a.textContent)
  // The pictures that wait: "picture hidden" blocks in the sender's design until Show images loads them.
  win.hidden = new Set(Array.isArray(s.hidden) ? s.hidden.filter((x) => typeof x === 'string') : [])

  // "to you, Tom, +1" opens the details (From, To, Cc, Date, Labels, the message count): a popover, not a column.
  const recipients = doc.root.querySelector('[data-part="recipients"]')
  const details = $('details')
  if (recipients && typeof s.aside === 'string' && s.aside) {
    mounted.push(ccKit.renderDocument(details, { html: s.aside }, { assets: assetOf }))
    recipients.classList.add('opens-details')
    recipients.setAttribute('role', 'button')
    recipients.setAttribute('tabindex', '0')
    recipients.setAttribute('aria-expanded', 'false')
    recipients.setAttribute('title', 'Details: from, to, cc, date, labels')
    const toggle = () => toggleDetails(recipients)
    recipients.addEventListener('click', toggle)
    recipients.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        toggle()
      }
    })
  }

  // Remote pictures not shown: the document's bar holds the text (hidden, never removed); one quiet line under the
  // mail says how many wait, with the actions this copy may use.
  const docBar = doc.root.querySelector('[data-part="images-bar"]')
  const waiting = docBar && !s.barHidden ? barCount(docBar.textContent) : 0
  if (docBar) docBar.hidden = true
  win.images = s.images && typeof s.images === 'object' ? s.images : null
  win.picturesWaiting = waiting > 0
  const line = el('p', { class: 'pictures', hidden: '' })
  win.line = line
  if (waiting) {
    line.append(el('span', {}, picturesLine(waiting)))
    if (win.images && win.images.show === true) line.append(' · ', linkButton('Show', () => press({ type: 'showImages' })))
    if (win.images && typeof win.images.always === 'string' && win.images.always) {
      const b = linkButton('Always from this sender', () => press({ type: 'alwaysShow' }))
      b.title = `Always show the pictures of mail from ${win.images.always}`
      line.append(' · ', b)
    }
    line.hidden = false
  }
  const status = el('p', { class: 'pictures-status', role: 'status', hidden: '' })
  win.status = status
  setLine(status, typeof s.imagesStatus === 'string' ? s.imagesStatus : '')
  // Original's frame is sealed off from this page (no script, an opaque origin), so a selection there cannot reach
  // the selection menu: say where Note and Ask about this work (a hint now, a design later).
  const hint = el('p', { class: 'view-hint', hidden: '' })
  win.hint = hint
  col.append(line, status, hint)

  // The drawer (closed until asked for): Ask (owner and write, an app with core's Ask) and Notes, the note for
  // Claude at the foot of Notes.
  const tabs = []
  let ask = null
  if (access.write) {
    const pane = el('div')
    // The host's onAsk sends the mail's text only, so the line does not promise the notes (notesInAsk off).
    ask = ccKit.mountAsk(pane, { word: 'mail', canContinue: access.owner })
    mounted.push(ask)
    if (ask.el) tabs.push({ id: 'ask', label: 'Ask', panel: pane })
    else ask = null
  }
  const notesPane = el('div')
  // The Notes tab says how many there are; the first count can come before the drawer is mounted.
  let noteCount = 0
  const label = () => win && win.drawer && win.drawer.setLabel('notes', ccKit.notesLabel(noteCount))
  const notes = ccKit.mountNotes(notesPane, {
    canWrite: access.write,
    word: 'mail',
    access: init.access,
    // A write guest's own notes read "You" too (main's name for the guest; '' for the owner and a read guest).
    person: typeof init.person === 'string' ? init.person : '',
    rendered: doc,
    onCount: (n) => {
      noteCount = n
      label()
    },
  })
  // A note on the whole mail is the Notes tab's own field (the kit's), so no separate note for Claude.
  mounted.push(notes)
  if (notes.el) tabs.push({ id: 'notes', label: 'Notes', panel: notesPane })
  if (tabs.length) {
    win.drawer = ccKit.mountSideTabs(drawerHost, {
      tabs,
      selected: init.tab,
      drawer: true,
      // The kit pushes the column while the drawer is open (the mail reflows beside it, never under it); the header's
      // Ask is drawn pressed while it is open (the host sets it for the owner's and write copies, which have Ask).
      onOpenChange: (open) => {
        if (access.write) ccPanel.post({ type: 'drawer', open: open === true })
      },
    })
    mounted.push(win.drawer)
    label()
  }

  // The selection menu: Ask about this, Note, Discuss (core's popover), each only where this copy may write.
  let selectable = false
  if (access.write && (ask || notes.el)) {
    mounted.push(ccKit.mountSelectionMenu(doc, { canWrite: true, ask: ask || undefined, drawer: win.drawer || undefined, notes: notes.el ? notes : undefined }))
    selectable = true
  }
  win.selectable = selectable

  // A read copy: Notes (the drawer, read only) and ⋯ when its menu has anything (its own view switch).
  if (access.ownTools) {
    if (win.drawer && notes.el) tools.append(toolButton('Notes', 'Notes on this mail (read only)', () => applyDrawer(drawerStep({ toggle: true, tab: 'notes' }, drawerNow()))))
    if (menuItems(menuState(), win.view).length) tools.append(toolButton('⋯', 'View', () => toggleMenu()))
    tools.hidden = !tools.childElementCount
  }
  showView(win.view)
}

/** What the ⋯ menu is built from, for the mail drawn now. */
function menuState() {
  return {
    hasOriginal: win.doc.root.querySelector('[data-original]') !== null && win.s.originals && win.s.originals.length > 0,
    sender: win.sender,
    keepView: win.s.keepView === true,
    remembered: win.s.remembered === true,
    picturesWaiting: win.picturesWaiting,
    images: win.images,
    openGmail: pageAccess(init.access).write,
  }
}

/** Each message's own rendering in the kit's sandboxed frame, made on first show; Simple text otherwise. */
function showView(v) {
  const originals = new Map()
  for (const o of Array.isArray(win.s.originals) ? win.s.originals : []) if (o && typeof o.id === 'string' && typeof o.html === 'string') originals.set(o.id, o.html)
  for (const [id, html] of originals) {
    const slot = win.doc.root.querySelector(`[data-original="${id}"]`)
    const reader = win.doc.root.querySelector(`[data-reader="${id}"]`)
    if (!slot) continue
    if (v === 'original' && !win.originals.has(id)) {
      const frame = ccKit.mountOriginal(slot, { html, assets: (a) => win.assets.get(a) || (win.hidden.has(a) ? HIDDEN_PICTURE : null), title: 'As the sender designed it' })
      // The kit's frame takes the mail's measured height (its own script, cc-kit-frame.js beside cc-kit.js) once the
      // first one comes; until then, or with no script, about its own height (threadlogic's originalHeight), at most
      // 70vh. The kit's measured height replaces this style.
      if (frame.frame) frame.frame.style.height = `min(70vh, ${originalHeight(html)}px)`
      mounted.push(frame)
      win.originals.set(id, frame)
    }
    const frame = win.originals.get(id)
    const shown = v === 'original' && Boolean(frame && frame.ok)
    slot.hidden = !shown
    if (reader) reader.hidden = shown
  }
  win.view = v
  setLine(win.hint, v === 'original' && win.selectable ? ORIGINAL_HINT : '')
}

/** Shown in Original when Simple text offers the selection menu. */
const ORIGINAL_HINT = 'To add a note or ask about a selection, switch to Simple text (⋯).'

function drawerNow() {
  return win && win.drawer ? { isOpen: win.drawer.isOpen(), selected: win.drawer.selected() } : { isOpen: false, selected: '' }
}

function applyDrawer(step) {
  if (!step || !win || !win.drawer) return
  if (step.do === 'toggle') win.drawer.toggle()
  else if (step.do === 'close') win.drawer.close()
  else if (step.do === 'open') win.drawer.open(step.tab || undefined)
}

// ---- the ⋯ menu and the details popover (one open at a time; a click elsewhere closes them) ----

function toggleMenu() {
  const menu = $('menu')
  if (!menu.hidden) return closePopups()
  closePopups()
  if (!win) return
  const items = menuItems(menuState(), win.view)
  menu.replaceChildren()
  if (!items.length) menu.append(el('div', { class: 'menu-note' }, 'Nothing to change for this mail.'))
  for (const it of items) {
    if (it.kind === 'heading' || it.kind === 'note') {
      menu.append(el('div', { class: it.kind === 'note' ? 'menu-note' : 'menu-heading' }, it.label))
      continue
    }
    if (it.kind === 'separator') {
      menu.append(el('hr'))
      continue
    }
    // Left-aligned, after a check column: the chosen view has an accent ✓ (a shape, not a shade).
    const b = it.kind === 'radio'
      ? el('button', { type: 'button', role: 'menuitemradio' }, el('span', { class: 'mark', 'aria-hidden': 'true' }, it.checked ? '✓' : ''), it.label)
      : el('button', { type: 'button', role: 'menuitem' }, it.label)
    if (it.kind === 'radio') b.setAttribute('aria-checked', String(it.checked === true))
    b.addEventListener('click', () => {
      closePopups()
      choose(it.id)
    })
    menu.append(b)
  }
  menu.hidden = false
  // Keys work in the menu at once; the ring shows only once a key moves in it (not on a mouse open).
  const first = menu.querySelector('button')
  if (first) first.focus({ focusVisible: false })
}

function choose(id) {
  if (!win) return
  if (id === 'original' || id === 'reader') {
    if (win.view === id) return
    showView(id)
    // Only the owner's choice is kept for the sender (the host refuses a guest's anyway).
    const kept = win.s.keepView === true
    if (kept) {
      ccPanel.post({ type: 'view', view: id })
      win.s.remembered = true
    }
    toast(viewToast(kept, win.sender, id))
  } else if (id === 'showImages') press({ type: 'showImages' })
  else if (id === 'alwaysShow') press({ type: 'alwaysShow' })
  else if (id === 'openGmail') ccPanel.post({ type: 'openGmail' })
}

function toggleDetails(anchor) {
  const details = $('details')
  if (!details.hidden) return closePopups()
  closePopups()
  // Fixed under the line (a scroll closes it), kept inside the window's width.
  const box = anchor.getBoundingClientRect()
  details.style.top = `${Math.round(box.bottom + 6)}px`
  details.style.left = `${Math.round(Math.max(8, Math.min(box.left, window.innerWidth - 360)))}px`
  details.hidden = false
  anchor.setAttribute('aria-expanded', 'true')
}

function closePopups() {
  $('menu').hidden = true
  $('details').hidden = true
  for (const n of document.querySelectorAll('[aria-expanded="true"].opens-details')) n.setAttribute('aria-expanded', 'false')
}

scroll.addEventListener('scroll', () => {
  if (!$('details').hidden) closePopups()
})

document.addEventListener('mousedown', (e) => {
  const t = e.target
  if (!(t instanceof window.Node)) return
  if ($('menu').contains(t) || $('details').contains(t) || (t instanceof window.Element && t.closest('.opens-details, .own-tools'))) return
  closePopups()
})

// ---- small pieces ----

function linkButton(label, onClick) {
  const b = el('button', { type: 'button', class: 'link' }, label)
  b.addEventListener('click', onClick)
  return b
}

function toolButton(label, title, onClick) {
  const b = el('button', { type: 'button', class: 'tool', title, 'aria-label': title }, label)
  b.addEventListener('click', onClick)
  return b
}

/** A Show images click (the line's or the menu's): the line's buttons wait for the host's answer (one press loads once). */
function press(msg) {
  if (win && win.line) for (const b of win.line.querySelectorAll('button')) b.disabled = true
  ccPanel.post(msg)
}

function setLine(n, text) {
  n.textContent = text || ''
  n.hidden = !text
}

function toast(text) {
  const t = $('toast')
  t.textContent = text
  t.hidden = false
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (t.hidden = true), toastMs(text))
}

function onHost(m) {
  if (!m || typeof m !== 'object') return
  if (m.type === 'menu') return toggleMenu()
  if (m.type === 'notice' && typeof m.text === 'string') return toast(m.text)
  if (!win) return
  if (m.type === 'asset' && typeof m.id === 'string' && typeof m.dataUrl === 'string') {
    win.assets.set(m.id, m.dataUrl)
    win.hidden.delete(m.id)
    win.doc.setAsset(m.id, m.dataUrl)
    for (const f of win.originals.values()) f.setAsset(m.id, m.dataUrl)
  } else if (m.type === 'images') {
    if (m.hideBar === true) {
      win.line.replaceChildren()
      win.line.hidden = true
      win.picturesWaiting = false
    } else {
      for (const b of win.line.querySelectorAll('button')) b.disabled = false
    }
    setLine(win.status, typeof m.status === 'string' ? m.status : '')
  } else if (m.type === 'read' && typeof m.unread === 'boolean') {
    win.s.unread = m.unread
  }
}
