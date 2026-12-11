---
worth: later
where: dist/lib/content.js forwardBody (~152)
added: 2026-12-11
---
# Forward header stripping can eat body lines

The header strip crosses blank lines and drops body lines that start with a label such as `Subject:`. Those lines skip the size bound and the news rule of the same-thread check, so text there can vanish from a dropped forward. Stop the strip at the first blank line. Outside review, run 008.
