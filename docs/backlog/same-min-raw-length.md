---
worth: later
where: dist/lib/content.js (~188)
added: 2026-12-11
---
# SAME_MIN measures raw length, not normalized

An earlier message counts as evidence for dropping a forward when its raw size reaches SAME_MIN, so whitespace can lift a short reply over it. Measure the normalized text. Outside review, run 008.
