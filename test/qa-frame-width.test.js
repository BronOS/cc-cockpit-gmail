'use strict'
// QA (mail window v2): a standard 600 px newsletter, shown "As the sender designed it", must fit the column
// without a sideways scrollbar. Seen in the built app: column 720 px, frame 610 px (608 inside), the mail's
// document 620 px wide. The column's own side padding and the kit's `.cc-kit-doc.mail` padding add up.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')

/** The left + right padding of a `padding:` shorthand in px. */
function sides(value) {
  const v = value.trim().split(/\s+/).map((x) => parseFloat(x))
  const right = v.length > 1 ? v[1] : v[0]
  const left = v.length > 3 ? v[3] : right
  return left + right
}
const rule = (css, selector) => {
  const at = css.indexOf(`${selector} {`)
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at))
}
const prop = (body, name) => {
  const m = new RegExp(`(?:^|[;{]\\s*)${name}\\s*:\\s*([^;}]+)`).exec(body)
  return m ? m[1] : null
}

test('a 600 px wide mail fits the original frame in the mail column', () => {
  const page = read('panels/thread.html')
  const kit = read('vendor/cc-kit/dist/cc-kit.css')
  const col = rule(page, '#col')
  const column = parseFloat(prop(col, 'max-width'))
  const own = prop(rule(page, '#col .cc-kit-doc.mail'), 'padding')
  const doc = own || prop(rule(kit, '.cc-kit-doc.mail'), 'padding')
  const body = /body\{margin:0;padding:([^;]+);/.exec(read('vendor/cc-kit/dist/cc-kit.js'))[1]
  // column - column padding - document padding - frame border - the frame document's body padding
  const room = column - sides(prop(col, 'padding')) - sides(doc) - 2 - sides(body)
  assert.ok(room >= 600, `a 600 px mail gets ${room} px: it scrolls sideways`)
})
