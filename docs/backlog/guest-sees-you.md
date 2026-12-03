---
worth: later
where: panels/document.js
added: 2026-12-03
---
# A guest sees the owner's messages as "You"

The mail document renders "You" for the owner's own messages once, for every copy of the window (`document.js`'s
`me`), so a guest of the project reads the owner's messages as their own. Notes already carry a per-copy person; the
document does not (review R5-7, team run 006). Render "You" per copy from `from.person`, or name the owner for guests.
