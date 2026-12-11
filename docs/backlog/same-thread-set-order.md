---
worth: later
where: dist/lib/content.js sameAsEarlier
added: 2026-12-11
---
# The same-thread check ignores line order and repeats

Lines are compared through a Set (the R3-M1 fix, run 008), so a forward that only reorders an earlier message's lines or repeats one of them is dropped as a repeat. Little is lost (the lines are in the thread), but an ordered match with counts would be exact. Outside review of 1b2a2de.
