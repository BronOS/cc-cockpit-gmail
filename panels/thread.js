'use strict'
/* global document, ccPanel, ccKit */
// The mail window (0.8.0, layout A). The host (dist/host.js, through the kit's makePage) sends this copy
// `cc-kit.init` (its access, the app's word, and its first side tab), then the mail (`cc-kit.state`:
// { key, title, html, aside, assets, originals, view, start, images, imagesStatus, barHidden, chip, keepView },
// already cut down to what this copy may use: projectFor), or loading / failed. Its own messages:
//   { type: 'asset', id, dataUrl }        a remote picture a Show images press loaded
//   { type: 'images', hideBar, status }   that press is over: the bar goes (or stays, with why)
// To the host: { type: 'showImages' }, { type: 'alwaysShow' }, { type: 'view', view } (the owner's switch, kept
// for the sender), { type: 'openIssue', key } (the linked-issue chip). The host decides each by this copy's
// access again; a button drawn here is only a hint.
//
// Never innerHTML: the mail goes through the kit's renderer (Reader) or the kit's sandboxed frame (Original),
// every other text through textContent. The images bar of the mail document is text only; its buttons are
// drawn here, outside the document, so a note's anchor never counts them.

const $ = (id) => document.getElementById(id)
const main = $('main')
const side = $('side')
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
  for (const k of kids) n.append(k)
  return n
}

let init = { access: 'read', tab: 'details', features: ccKit.features() }
let mounted = []
let win = null // the drawn mail: { doc, assets, originals: Map(id -> mounted frame), images }

function reset() {
  for (const m of mounted) m.destroy()
  mounted = []
  win = null
  main.replaceChildren()
  side.replaceChildren()
  side.hidden = true
}

ccKit.connect({
  init(info) {
    init = info
  },
  loading() {
    reset()
    main.append(el('p', { class: 'muted' }, 'Loading…'))
  },
  failed(f) {
    reset()
    mounted.push(ccKit.mountError(main, { message: f.message, retry: f.retry }))
  },
  state(s) {
    draw(s)
  },
  message(m) {
    onHost(m)
  },
})

const canWrite = () => init.access === 'owner' || init.access === 'write'

function draw(s) {
  reset()
  if (!s || typeof s !== 'object') return
  const assets = new Map()
  for (const a of Array.isArray(s.assets) ? s.assets : []) if (a && typeof a.id === 'string' && typeof a.dataUrl === 'string') assets.set(a.id, a.dataUrl)
  const assetOf = (id) => assets.get(id) || null
  const originals = new Map()
  for (const o of Array.isArray(s.originals) ? s.originals : []) if (o && typeof o.id === 'string' && typeof o.html === 'string') originals.set(o.id, o.html)

  // The toolbar: Reader | Original (a mail with an original), the linked issue, Discuss with Claude.
  const toolbar = el('div', { class: 'toolbar' })
  main.append(toolbar)
  let view = s.view === 'original' && originals.size ? 'original' : 'reader'
  const switches = []
  if (originals.size) {
    const box = el('div', { class: 'switch', role: 'group', 'aria-label': 'View' })
    for (const [id, label] of [['reader', 'Reader'], ['original', 'Original']]) {
      const b = el('button', { type: 'button', 'aria-pressed': String(view === id), title: id === 'reader' ? 'The mail cleaned up, in the cockpit theme' : 'The mail as its sender made it (no script, nothing loaded from the web)' }, label)
      b.addEventListener('click', () => {
        if (view === id) return
        view = id
        for (const [v, n] of switches) n.setAttribute('aria-pressed', String(v === view))
        showView(view)
        // Only the owner's choice is kept for the sender (the host refuses a guest's anyway).
        if (s.keepView === true) ccPanel.post({ type: 'view', view })
      })
      switches.push([id, b])
      box.append(b)
    }
    toolbar.append(box)
  }
  const chip = s.chip && typeof s.chip === 'object' && typeof s.chip.key === 'string' ? s.chip : null
  if (chip) {
    const label = [el('span', {}, 'Linked issue'), el('strong', {}, chip.key)]
    if (chip.canOpen === true) {
      const b = el('button', { type: 'button', class: 'chip', title: `Open ${chip.key}` }, ...label)
      b.addEventListener('click', () => ccPanel.post({ type: 'openIssue', key: chip.key }))
      toolbar.append(b)
    } else {
      toolbar.append(el('span', { class: 'chip' }, ...label))
    }
  }
  toolbar.append(el('span', { class: 'grow' }))
  mounted.push(ccKit.mountDiscussButton(toolbar))

  // Remote pictures not shown: the document's bar holds the text; the buttons this copy may use go here.
  const images = el('div', { class: 'images', hidden: '' })
  const status = el('p', { class: 'images-status', role: 'status', hidden: '' })
  // Original's frame is sealed off from this page (no script, an opaque origin), so a selection there cannot reach
  // the selection menu: say where Note and Ask about this work (Oleg, 2026-11-26: a hint now, a design later).
  const hint = el('p', { class: 'view-hint', hidden: '' })
  let selectable = false
  main.append(images, status, hint)

  const doc = ccKit.renderDocument(main, { html: typeof s.html === 'string' ? s.html : '' }, { assets: assetOf, start: s.start === 'end' ? 'end' : 'top' })
  // The kit's mail reading layout (.cc-kit-doc.mail in cc-kit.css: width, type, placeholders, the folded footer) is
  // scoped to a root with the mail class; the renderer does not add it.
  doc.root.classList.add('mail')
  mounted.push(doc)
  win = { doc, assets, originals: new Map(), images, status }

  const docBar = doc.root.querySelector('[data-part="images-bar"]')
  if (docBar) {
    // Hidden, never removed: the document's text (the notes' anchors) stays the same in every copy.
    docBar.hidden = true
    const im = s.images && typeof s.images === 'object' ? s.images : null
    if (!s.barHidden) {
      images.append(el('span', {}, docBar.textContent.trim()))
      if (im && im.show === true) images.append(button('Show images', () => press(images, { type: 'showImages' })))
      if (im && typeof im.always === 'string' && im.always) images.append(button(`Always show from ${im.always}`, () => press(images, { type: 'alwaysShow' })))
      images.hidden = false
    }
  }
  line(status, typeof s.imagesStatus === 'string' ? s.imagesStatus : '')

  // Original: each message's own rendering in the kit's sandboxed frame, made on first show.
  function showView(v) {
    for (const [id, html] of originals) {
      const slot = doc.root.querySelector(`[data-original="${id}"]`)
      const reader = doc.root.querySelector(`[data-reader="${id}"]`)
      if (!slot) continue
      if (v === 'original' && !win.originals.has(id)) {
        const frame = ccKit.mountOriginal(slot, { html, assets: assetOf, title: 'Original' })
        mounted.push(frame)
        win.originals.set(id, frame)
      }
      const frame = win.originals.get(id)
      const shown = v === 'original' && Boolean(frame && frame.ok)
      slot.hidden = !shown
      if (reader) reader.hidden = shown
    }
    line(hint, v === 'original' && selectable ? ORIGINAL_HINT : '')
  }
  showView(view)

  // Notes (core's, on an app that has them): the note for Claude and the notes on the mail, after it.
  const global = ccKit.mountGlobalNote(main, { canWrite: canWrite() })
  const notes = ccKit.mountNotes(main, { canWrite: canWrite(), rendered: doc })
  mounted.push(global, notes)

  // The side column: Details (every copy) and Ask (owner and write guests, an app with core's Ask).
  const list = []
  if (typeof s.aside === 'string' && s.aside) {
    const pane = el('div')
    mounted.push(ccKit.renderDocument(pane, { html: s.aside }, { assets: assetOf }))
    list.push({ id: 'details', label: 'Details', panel: pane })
  }
  let ask = null
  if (canWrite()) {
    const pane = el('div')
    ask = ccKit.mountAsk(pane, { about: `About: ${typeof s.title === 'string' && s.title ? s.title : 'this mail'}`, canContinue: init.access === 'owner' })
    mounted.push(ask)
    if (ask.el) list.push({ id: 'ask', label: 'Ask', panel: pane })
  }
  let tabs = null
  if (list.length) {
    side.hidden = false
    tabs = ccKit.mountSideTabs(side, { tabs: list, selected: init.tab })
    mounted.push(tabs)
  }

  const actions = []
  if (canWrite() && notes.el) actions.push({ id: 'note', label: 'Note', run: (sel) => notes.compose(sel) })
  if (ask && ask.el) {
    actions.push({
      id: 'ask',
      label: 'Ask about this',
      run: (sel) => {
        if (tabs) tabs.select('ask')
        ask.setQuote(sel.text)
        ask.focus()
      },
    })
  }
  if (actions.length) mounted.push(ccKit.mountSelectionMenu(doc, { actions }))
  selectable = actions.length > 0
  showView(view)
}

function button(label, onClick) {
  const b = el('button', { type: 'button' }, label)
  b.addEventListener('click', onClick)
  return b
}

/** A Show images click: the bar's buttons wait for the host's answer (one press loads once). */
function press(bar, msg) {
  for (const b of bar.querySelectorAll('button')) b.disabled = true
  ccPanel.post(msg)
}

/** Shown in Original when Reader offers the selection menu (exported for the page test through the source). */
const ORIGINAL_HINT = 'To add a note or ask about a selection, switch to Reader.'

function line(n, text) {
  n.textContent = text || ''
  n.hidden = !text
}

function onHost(m) {
  if (!m || typeof m !== 'object' || !win) return
  if (m.type === 'asset' && typeof m.id === 'string' && typeof m.dataUrl === 'string') {
    win.assets.set(m.id, m.dataUrl)
    win.doc.setAsset(m.id, m.dataUrl)
    for (const f of win.originals.values()) f.setAsset(m.id, m.dataUrl)
  } else if (m.type === 'images') {
    if (m.hideBar === true) {
      win.images.replaceChildren()
      win.images.hidden = true
    } else {
      for (const b of win.images.querySelectorAll('button')) b.disabled = false
    }
    line(win.status, typeof m.status === 'string' ? m.status : '')
  }
}
