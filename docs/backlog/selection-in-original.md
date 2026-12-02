---
worth: maybe
where: panels/thread.js, the overlay kit's mountOriginal (cc-cockpit kit/src/original-frame.mjs)
added: 2026-11-26
---
# Note and Ask about this on a selection in the Original view

Oleg selected text in Original (2026-11-26, Gmail 0.8.0 on app 0.28.0) and got no Note / Ask about this menu; it
works in Reader. The Original frame is `sandbox="allow-popups"` (no `allow-same-origin`), an opaque origin, so the
page cannot read a selection inside it. 0.8.1 shows a hint ("switch to Reader"); since 0.10.0 the views are called
Simple text (Reader) and As the sender designed it (Original), and the hint says "switch to Simple text (⋯)". Oleg
chose a hint now and a design later.

A design has to settle: whether the page may read the frame (adding `allow-same-origin` without `allow-scripts`
loosens the wall around a hostile mail: a security look first, design.md "Original view"), or the kit asks the frame
for its selection another way; how a note made in Original anchors (Original's text differs from Reader's, so a
quote-anchored note may not show a mark in Reader); and the same for Calendar and Chat if they get an Original.
