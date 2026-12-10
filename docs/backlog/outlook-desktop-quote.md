---
worth: soon
where: dist/lib/sanitize.js
added: 2026-12-10
---
# Outlook desktop replies are never cut or folded

Outlook desktop writes Word HTML with no `divRplyFwdMsg` or `appendonsend` id: the quoted header is a `div` with
`border-top:solid #E1E1E1` and bold From:/Sent:/To:/Subject:. `isOutlookQuoteStart` misses it, so
`htmlToText(…, { cut: true })` keeps the whole quoted chain and the mail window shows it unfolded. Found on a real
sample in team run 008 (sanitized fixture `reply-outlook.html` there). Treat that bordered div whose first text is
"From:" as an Outlook quote start (and, with `FW:` as the subject's first prefix, as a forward); this changes how such
mails render (a "Quoted text" fold) and shortens FM's text for them.
