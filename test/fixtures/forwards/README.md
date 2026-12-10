# Forward fixtures

Real messages from one mailbox, rewritten so only their structure survives: names are Alice, Bob, Carol and Dave
Example, addresses `*@example.com`, links `https://example.com`, pictures `cid:img1` or `https://example.com/a.png`,
and the text is filler. Tags, classes, attributes, nesting, marker lines and header labels are kept as the client wrote
them; some long bodies, signature tables and style blocks are shortened. Each `.txt` is the matching text/plain part.

| File | Client | Subject prefix | Shape |
|---|---|---|---|
| `forward-gmail` | Gmail web | `Fwd:` | a cover note, then `gmail_quote` with "---------- Forwarded message ---------" |
| `forward-gmail-nested` | Gmail web | `Fwd: Fwd:` | a forward of a forward: two nested `gmail_quote`, each with the marker |
| `forward-apple` | Apple Mail | `Fwd:` | `blockquote type="cite"` whose first text is "Begin forwarded message:" |
| `reply-with-forward-apple` | Apple Mail (iOS) | `Re:` | a reply: "On …, Bob wrote:" in its own cite blockquote, then the quoted mail holding a forward |
| `reply-outlook` | Outlook desktop (Word HTML) | `RE:` | a reply whose header block has no id; its quoted history is not cut (known limit) |

No Outlook forward was found; the tests build one by hand (Outlook on the web's `divRplyFwdMsg`).
