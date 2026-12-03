# Gmail (bronos.gmail)

Status: design agreed with the user on 2026-11-03 (answers: accounts per project, read-only,
start with the old connector's shape, triage by Jev triage). External plugin (own repo
`BronOS/cc-cockpit-gmail`, for the marketplace). The second source plugin for jev-triage, after
Jira; built the same way (`~/Projects/cc-cockpit-jira` is the model: its docs/design.md, its
panel, its tests and fakes, and until 0.8.0 its reviewer use).
0.2.0 (2026-11-03, designed with the user together with bronos.jira 0.5.0): Jira mail through the
Jira plugin's `jira` service (section "Jira mail"), and a pasted client that survives a reinstall
(section "Auth"); no app change needed (cc-cockpit 0.9.2).
0.3.0 (2026-11-03, asked for by the user): the first write, limited to the read state: Mark read /
Mark unread and markReadOnOpen (section "Read state"), with the scope gmail.modify; no app change
needed (cc-cockpit 0.9.3).
0.6.0 (2026-11-06, the mail overlay redesign the user approved from a mock-up): the reviewer's mail
layout (annotate `kind: 'mail'`), remote pictures on request through the host with an SSRF guard and
an optional proxy, the sender's footer folded, the Jira issue as a card (sections "The mail document"
and "Remote images"). It needed the reviewer of cc-cockpit 0.13.0 (features `mail`, `actions`, `update`)
for the layout and the buttons; 0.8.0 replaces the reviewer and the Jira card.
0.8.0 (2026-11-26): the mail window moves off the cc-cockpit Reviewer onto Gmail's own perView overlay
(`panels/thread.html`) on the vendored overlay kit: Reader | Original, Details · Ask, core's notes,
Discuss and Ask, every click decided by the copy's access, and Jira mail announced by its issue key for
the Jira plugin's own part (section "The mail window"). Notes, Ask and parts need cc-cockpit 0.28.0.
0.10.0 (2026-12-02, from a mock-up Oleg approved): one column with the mail first, core's header (Ask with the
note count, ✓ / ◉, ↗, ⋯ as icons), Ask and Notes in the kit's drawer, the selection menu's Ask about this, Note and
Discuss, the remembered view in a ⋯ menu (Simple text / As the sender designed it), and a Jira mail opened as its
issue in the Jira plugin with "The mail" to swap back; no more parts (section "The mail window", "Jira mail").

Prior art (port its decisions, not its user-specific text): the old cockpit's mail connector
`~/Projects/claude-config/cockpit/connectors/mail.py` and `lib/convs.py` (queries, alert
grouping, triage text, hints). It read Gmail through the `gws` CLI; this plugin talks to the
Gmail REST API itself.

Manifest: `services: { uses: { triage: 1, jira: 1 } }` (all optional at run time, as in
Jira; `jira` since 0.2.0; `reviewer` until 0.6.x), `overlays: { perView: true }` and `guests: { aware:
true }` (0.8.0); a panel (default zone right) with lanes; CLI `ccc gmail`. Needs cc-cockpit 0.9.1+
(`ctx.oauth`, `ctx.secrets`, `ctx.panels.header`, `ctx.openExternal`); on an older
app it says so in the panel instead of half working.

## Auth (per project: a personal project and a work project use different accounts)

- Google OAuth 2.0 through `ctx.oauth` (authorization code + PKCE, loopback redirect on 127.0.0.1,
  the system browser). Auth URL `https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&prompt=consent`
  (without both Google sends no refresh token), token URL `https://oauth2.googleapis.com/token`,
  scope `https://www.googleapis.com/auth/gmail.modify` only since 0.3.0 (0.1.0 and 0.2.0:
  `gmail.readonly`). gmail.modify includes reading and is "restricted" like gmail.readonly, so for
  the person's own client only the scope ticked on the Data access page changes (Internal: no
  verification; External in production: the unverified screen once). Google's consent text for it
  says "Read, compose, and send emails"; what the plugin does with it is section "Read state". An
  older sign-in keeps reading (a refresh sends no scope; the grant keeps its own) and is asked to
  sign in again before a write (section "Read state", "The scope upgrade").
- The person brings the OAuth client, always (decided 2026-11-03: no shared client, neither
  unverified nor verified: the user does not want to be linked to the plugin's users, and Gmail
  scopes are "restricted", so a shared client would need Google's verification and a paid yearly
  assessment). Settings (project scope): `clientId` (string), `clientSecret` (`"format": "secret"`).
- Setup has to be easy for a new user, so the panel, while not signed in, is a short guide with
  numbered steps and the exact Google Cloud console links (create a project, enable the Gmail API,
  the consent screen, a Desktop client, download its JSON), opened with `ctx.openExternal`, and a
  **Paste the client file** box: the JSON Google offers to download (`{"installed": {"client_id",
  "client_secret", ...}}`, also what the gws CLI keeps in `~/.config/gws/client_secret.json`). The
  host checks it (an `installed` client, Google's auth and token URIs, an id ending in
  `.apps.googleusercontent.com`) and stores id and secret itself, then offers Sign in. 0.1.0 kept
  the secret in `ctx.secrets`; since 0.2.0 the whole client is one `ctx.storage` record (`client:
  { clientId, clientSecret }`), because an uninstall deletes every `ctx.secrets` key of the plugin
  (the app's rule, `installer.ts`) and keeps `ctx.storage`: after an uninstall and a Marketplace
  install (seen 2026-11-03) the client was gone. A Desktop app client's secret is not confidential
  in Google's terms (an installed app cannot keep one; the downloaded file is plain text), unlike
  the refresh token. Load moves a 0.1.0 keychain copy into the record and deletes the old key. `ccc gmail client <path-to-json>` does the same from a
  file. The settings fields stay for people who prefer them; a pasted client wins until removed.
  The README has the same steps with screenshots-free text, with the two cases:
  - Personal Gmail: user type External, publishing status **In production** (unverified). In
    Testing the refresh token expires after 7 days. Google shows an "unverified app" screen once.
  - Google Workspace (work): user type **Internal** inside the organisation: no verification, no
    warning, no expiry. An admin may block third-party apps; then it cannot work (say so).
- Sign in: a "Sign in with Google" button in the panel (and `ccc gmail login`, which only starts
  it: the browser does the rest) calls `ctx.oauth.authorize`. The refresh token goes to
  `ctx.secrets` under a key per project and client (`refresh:<projectKey>:<sha256(clientId) 12>`,
  since secrets are app-wide while accounts are per project; `projectKey` is a random id in this
  project's `ctx.storage`, which is per project and kept by an uninstall, so the key is the same
  after a reinstall: nothing in `ctx` is steadier, as `ctx.storage` and `ctx.dataDir` both follow the
  app's project id and `ctx.projectDir` is the folder path); the access token stays in memory
  and is refreshed by `ctx.oauth.refresh` shortly before `expiresAt`. `invalid_grant` = signed out:
  drop the token, show "Sign in again" (the 7-day Testing expiry is the usual cause: say so).
  "Sign out" deletes the secret. Changing `clientId` signs out. The refresh token cannot outlive an
  uninstall (the app deletes it); a `ctx.storage` marker `signedIn: { client: <sha256(clientId) 12> }`,
  set with the refresh token and deleted with it, lets the panel say "the stored sign-in is gone
  (uninstalled): sign in again" instead of looking like a first setup.
- The account: `GET users/me/profile` (emailAddress, historyId) after sign in; shown in the title
  bar (`ctx.panels.header` meta, like Jira: last poll · address) with a ↻ action.
- Tokens are sent only to `https://gmail.googleapis.com` and the OAuth endpoints; never logged,
  never in a panel message, never in the CLI output.

## Fetching (Gmail API v1)

Three lists, as the old connector (settings in brackets, project scope, with these defaults):
- Unread mail: `is:unread -in:spam -in:trash newer_than:<unreadDays 14>d` minus the alert senders,
  the newest `<maxUnread 15>` threads (it showed 15; the "Issues per lane" style Show all applies
  in the panel, this is the fetch cap: allow up to 100).
- Alerts: the same query restricted to `from:` the alert senders, up to 100 threads (listed apart,
  so an alert storm never pushes real mail out).
- Read: `-is:unread in:inbox newer_than:<readDays 2>d`, the newest `<maxRead 10>` that are not
  alerts (ask for twice as many).
- `alertSenders` (list of addresses, default empty = no Alerts lane). No regex settings (the app
  refuses regexes in schemas): matching is by address in code.
- Gmail's copies of Google Chat messages (`chat-noreply@google.com`) are left out (a future chat
  plugin has them).
- Each listed thread: `threads.get format=metadata metadataHeaders=From,To,Cc,Subject,Date,List-Id`
  (sender, subject, snippet, labels, internalDate per message), read again only when its
  `historyId` changed (cache per project in the data dir, bounded). Concurrency 4.
- Polling every `<pollMinutes 2>` minutes while the window is open: `users.history.list
  startHistoryId=<last>` first (cheap; no change = no list calls); on a change or every 10th poll,
  the three list queries. A `404` on history (too old) = full refresh.
- Quotas are far above one person's use; a 429/5xx backs off (poll interval doubled, capped at 30
  min) and shows a notice.

## Alerts (Grafana, as the old connector)

An alert message: from an alert sender, subject `[FIRING…]` / `[RESOLVED…]`. Name from the body
(`alertname=X grafana_folder=`) else the subject minus the trailing `(labels)`; node from
`nodename=`. One row per alert name (all its unread threads), with a count badge and its nodes;
a name whose newest message is RESOLVED shows as resolved. A sender's mail that does not match the
Grafana shape is a plain row in the Alerts lane. Opening an alert row shows its newest 10 threads.

## Lanes

Unread, Alerts (only with `alertSenders`), Read (last `readDays`). Settings `lanes` (booleans, as
Jira) to hide any; "Issues per lane" style `rowsPerLane` with Show all / Hide (Jira 0.3.0, same
muted link style as the Sessions panel). Order inside a lane: triage priority, then newest.

Unread is Gmail's own UNREAD label. Since 0.3.0 the plugin changes it (and only it) on Mark read /
Mark unread and when a thread is opened with markReadOnOpen on (section "Read state"). No plugin
seen state is needed.

## Triage (jev-triage `triage` v1, source `gmail`)

- item: `{ id: threadId | "alert:<name>", text, hint?, floor?, fields: { from, to, lane, list, jira? } }`
  (`jira`: the issue key of a Jira mail, 0.2.0).
- text (`triageText: full`): who it is from and to, the subject, earlier messages of the thread as
  context (sender + snippet), then the newest message's snippet marked as new. `summary`: only
  from + subject (for an employer that objects to mail text leaving).
- hints: every alert -> noise; Jira mail (0.2.0) per section "Jira mail": moves only = hint noise,
  about a Done issue = hint fyi, only mentions me on / creates my open issue = floor action.
- Classify only what is shown and changed (hash of the item); listen to triage `change`; without
  triage the panel works unsorted and says triage is off (as Jira).

## Panel

Rows as Jira's: a triage dot, sender, subject (bold when unread), snippet on a second line, age.
Click / Enter opens the thread; hover buttons ↗ (the thread in Gmail: `https://mail.google.com/mail/?authuser=&lt;address&gt;#all/<threadId>`; `u/&lt;address&gt;/` gives a 404 in a browser not signed in to that account
via `ctx.openExternal`), Mark read / Mark unread (0.3.0, section "Read state"), the triage verdict button ("action ▾", as Jira 0.4.0), Discuss, New.
Header: title bar meta (last poll · address) and ↻. Not signed in: the panel shows what is missing
(client id / secret) or the Sign in button, with a link to the README section.

## The mail window (0.10.0: one column, the mail first)

Until 0.6.x a thread went to the cc-cockpit Reviewer; since 0.8.0 it opens in Gmail's own html overlay,
`panels/thread.html`, built on the vendored overlay kit (`vendor/cc-kit`, pinned by `test/kit-pin.test.js` and
`SHA256SUMS`). 0.10.0 redraws it after Oleg's verdict on 0.9.0 ("not possible to use"): four layers of chrome
around a narrow strip of mail became core's header and one column of mail. Code: the host's mail window section
(`openThread`, `openAsIssue`, `showWindow`, `startWindow`, `loadWindow`, `projectFor`, `overlayButtons`),
`panels/threadlogic.js` (the page's decisions, node-tested), `panels/thread.js`, the kit's `host/shared-page.js`
(`makePage`, `page.drawer`, `page.toView`) and `dist/cc-kit.js`. Manifest: `overlays: { perView: true }`,
`guests: { aware: true }`.

- **One window per thread, one copy per view.** `ctx.overlay.start({ kind: 'html', file: 'panels/thread.html',
  title, size: 'large', type, notes: { key }, buttons })`: one copy of the page in every view of the project (the
  owner's desktop and browsers, the guests Gmail is shown to). Its key is `gmail:<thread>` (`gmail:alert:<hash>`
  for an alert group); a second open of the same row focuses it. It opens before the thread is read and shows
  Loading…; its title names the source ("✉ Gmail", "▲ Gmail · alert group", `titleStyle: 'source'`), since the subject is the page's
  heading; its `about` is the row's subject on one line, at most 200 characters, so core's Discuss line still names the
  mail ("About: Re: Q4 budget"; an app before the field reads "About: ✉ Gmail"); main's refusal (3 open, 10 a minute) is a
  panel notice. `type` is `inbox-item` (Inbox's and the item buttons' key). A Jira mail opens as its issue instead
  (section "Jira mail").
- **The header is core's.** Left to right: the title, a Jira mail's switch (two adjoining `slot: 'start'` buttons,
  "◆ Issue KEY" and "✉ The mail", both with a boolean `pressed`, this side pressed; an app that draws an adjoining pair as one control does, and
  the pressed half does nothing), Discuss with Claude ▾ (core's), **✦ Ask** (its label counts the notes: "✦ Ask · 2
  notes", kept current from `ctx.notes(key).onChange`; drawn `pressed` while the drawer is open: the page reports
  `{ type: 'drawer', open }`, and since the header is one for every view, it follows the writing view that changed
  its drawer last), the other plugins' labelled type buttons (Inbox's Done), a divider, then the icons
  ✓ Mark read / ◉ Mark unread (our type buttons, `slot: 'icon'`), ↗ Open in Gmail (not on a Jira mail's window: the app takes at most 4 opener buttons, and ⋯ has it) and ⋯ (our opener buttons,
  `slot: 'icon'`), ✕. `check` and `open-external` are core icon names; `icons/mark-unread.svg` and
  `icons/more.svg` are ours (an older app refuses an unknown core name, and then the whole `start`). An older app
  ignores `slot` and shows the labels in its own order. Ask toggles the clicking view's drawer
  (`page.drawer(from, { toggle: true })`, on the last tab chosen); ⋯ posts `{ type: 'menu' }` to that view's
  copies (`page.toView`). Core gives a read view no header buttons at all.
- **`makePage`** greets each copy with the access main gave it (`from.access`: `owner`, `write`, `read`; never the
  page's word) and its first drawer tab, then sends the mail as `projectFor(state, from)` makes it for that copy
  (in chunks past the page message cap), replays it to a copy that connects later, opens a link click only when it
  is an http(s) URL of the mail or its details (in the clicking view's browser), and runs Try again for the owner.
- **Holder mode**: an app before overlays in every view names no copy and no access, so the kit's holder mode is
  one page with read access (fail closed): no Show images, no Try again, never marked read on open.
- **The page** (`thread.js`, never `innerHTML`): one column, at most 720 px, centred; its side padding is the mail's
  margin (the kit document adds none), so a 600 px newsletter fits the sender's-design frame without a sideways
  scroll. That frame has an opaque origin and runs none of the mail's scripts; the kit's own measuring script
  (`vendor/cc-kit/dist/cc-kit-frame.js`, the frame's only allowed script, `allow-scripts` but never
  `allow-same-origin`) posts its document's height, so the frame takes the mail's full height (capped at 20,000 px)
  and only the window scrolls. Until the first height comes (or with no script), the kit estimates it from the
  frame's document (text, block breaks, pictures' heights, erring high), at most 70vh. The subject is the page's
  heading (the newest message's own subject, "Re:" kept); the newest message is in full under its sender line
  (initials on a colour per person, name, address, the time as a person says it: "Today 10:42", "Yesterday 09:12",
  "Mon 16:05", then "Nov 25, 16:05"; no Unread chip, ✓ / ◉ say the read state); its "to you, Tom, +1 cc" line opens
  the details as a popover, a compact list of the shown message: From with its address, To, Cc, Date, Labels (not
  Unread, Sent or Draft), Thread (the message count). The account is "you" among the recipients and "You" as a
  sender. Earlier messages are one bordered box, a row each (avatar, name in a column, the start of the text, time)
  that opens in place to its text (`<details>` in the document). Quoted history folds under "··· quoted text", the
  sender's footer under its own pill; attachments are 📎 chips with their size. Pictures that wait are one quiet
  line right under the mail ("🖼 4 pictures hidden · Show · Always from this sender"), the same rules as "Remote
  images"; in the sender's design each waiting picture is a "picture hidden" block (a PNG the page hands the frame
  for its id, `state.hidden`) until Show images loads it. An alert group shows its newest mail alone (not
  the earlier alerts Gmail threaded with it), under its own subject; Discuss and Ask still get every thread read.
- **The ⋯ menu** (left-aligned, the chosen view an accent ✓): "Show mail from &lt;address&gt;": As the sender designed it /
  Simple text, then for the owner "Your pick is remembered for this sender" ("Remembered for this sender" once
  kept; a toast says "Mail from … opens … from now on", or that a guest's switch is this window only); "Remote
  images": Show images in this mail, Always show from &lt;address&gt;; then ↗ Open in Gmail (`{ type: 'openGmail' }`,
  opened in the clicking view, owner and write copies). Each only as the copy may and only where it applies (no
  view items on a mail with no original, no picture items when none wait). Simple
  text is the reading layout below; As the sender designed it is section "Original view".
- **The drawer** (the kit's side tabs in drawer mode: closed at open, 380 px at the right edge; the kit gives the
  column the rest of the width while it is open, so the mail reflows beside it and is never under it; under 700 px
  the drawer is the whole width): **Ask** (core's chat about the mail; owner and write guests) and **Notes** (core's, under the overlay's
  `notes: { key }`, every view; the kit's field at its foot adds a note on the whole mail; no separate note for
  Claude). Ask's line says Claude gets the whole mail, not the notes: `onAsk` sends the mail's text only. Its open state is per window, never remembered.
- **Selection** (Simple text only; the sender's design is a sealed frame, so the page shows "To add a note or ask
  about a selection, switch to Simple text (⋯)."): the kit's menu offers **Ask about this** (the drawer on Ask with
  the quote; Claude gets the whole mail and the quote), **Note** (a box at the selection; the noted text is
  highlighted) and **Discuss** (adds the selection as a note unless one already covers it, then core's Discuss
  popover on New session), for owner and write guests.
- **A read guest's copy** has no header buttons, so its page draws a **Notes** toggle (the drawer on Notes, read
  only) and its own ⋯ when that has anything for it (its own view switch, not kept). It never gets Show images,
  Always show, the remembered view or Mark read.
- **Who may do what**, decided on the host by the copy's `from.access`, never by what the page drew: Show images
  (this mail) for the owner and write guests; Always show from the sender and the remembered view for the owner
  only; Ask and ⋯ act for owner and write copies. A missing or malformed `from` refuses. `projectFor` leaves out of
  a copy's state what it may not use (`images.show`, `images.always`, `keepView`).
- **Discuss with Claude**: core's header; `handle.onDiscuss` answers `discussPrompt` (subject, sender, the readable
  text) once the thread is read, before that the feed's subject, sender and snippet. **Ask**: `handle.onAsk(from)`
  answers the mail's readable text for the owner and write guests only.
- **A failed read**: the window shows the error with **Try again** (the owner's; a guest sees "This mail could not
  be loaded."); the panel's notice says why.
- **markReadOnOpen** applies once an owner's copy has the mail (`seenOnOpen`, once a window), never because a
  guest looked; for a Jira mail opened as its issue, once Jira's window is up.
- **Item buttons** (on an app with `ctx.overlay.buttons`): Mark read / Mark unread for an `inbox-item` overlay of
  one of our own threads still in the feed, when its opener (the app's `opener`, never the overlay's data) is this
  plugin, or the project's picked `jira` provider for an id we handed it this run (section "Jira mail"). Mark read
  closes the window unless Inbox asked to keep it (the window's `closeOnAction: false`; for a Jira window, the
  kept flag of the hand-over).

### The mail document

- `threads.get format=full` fresh on open. Each message: sender, to/cc, date, then the
  body: `text/html` part sanitized by our own builder into the kit renderer's allow-list (as Jira's
  `adfhtml`: parse, keep only allowed tags, escape every text, links http(s)/mailto only, no style
  attributes, no remote images: an `<img>` with an http(s) src becomes a placeholder, since remote
  images are tracking pixels; a link until 0.6.0, which let one click load it outside the rules
  below), else `text/plain` as paragraphs. Quoted history (`gmail_quote`, `blockquote type=cite`)
  folded into `<details>`. The kit's renderer sanitizes again (a second wall).
- The mail layout (0.6.0, `document.js` `messageCard` with `o.mail`; the window always uses it, folded since 0.10.0:
  `o.fold`, the earlier messages as `<details class="mail-msg">` lines, the newest one's "to …" as the part
  `recipients` the page opens the details from; the text never changes, so notes keep their anchors): `<h1>`
  subject, the images bar (hidden by the page, which draws its one line), then per message a `mail-head` (initials
  avatar titled with the address, name and address, "to you, Tom, +1 cc", the time) and the `mail-body`, with the `mail-*` classes the kit's
  renderer keeps. A lone call-to-action link ("View …", "Open …") gets `mail-cta`. A thread of
  several mails opens at its newest one, a single mail at its top. Gmail draws no Jira issue (0.8.0:
  section "Jira mail").
- The sender's footer (`sanitize.js` `foldFooter`, every view): folded into `<details
  class="mail-footer">` "Sender's footer" only at the end of a body, from the first short block
  with a footer signal (unsubscribe, privacy policy, "this email was sent to", manage preferences,
  app-store badges, opt out, a phrase only bulk mail uses: "you get this because", "because you
  subscribed", "you are subscribed to") when every later block is a signal or short boilerplate, some block of
  it has a link or such a bulk phrase (some senders write Unsubscribe as text; a bare "unsubscribe" with no link
  stays, a personal mail may ask for it), 40+ characters of text come before it, no quote follows, and the cut does not
  pass through a link, list, `pre` or data table. A false fold hides real text, so each doubt keeps
  the mail as written.
- Attribute entities: an alt or title decoded once more when a character reference remains (Jira
  sends `alt="&amp;#x2192;"` for its status arrow, shown as the literal `&#x2192;` before 0.6.0).
- Inline images (`cid:` parts) and image attachments: downloaded through
  `users.messages.attachments.get` (raster types only, checked by magic number, the same budgets
  as Jira's images.js: at most 15, 700 KiB each, 7.5 MiB in all) as the window's assets (data: URLs in
  its state, drawn by the kit's renderer and Original frame). The window holds at most 30 pictures
  and 7.5 MiB of data URLs in all, the mail's own and its remote ones together (the host's
  `MAX_ASSETS`, `images.js` `MAX_TOTAL_CHARS`): the kit has no cap of its own, and the state goes to
  every copy.
- Size: at most 2,000,000 bytes of html (the oldest messages give way, with a line saying how many)
  and 90,000 characters of details column, the 0.6.0 caps kept for the same reason.
- Other attachments listed (name, size) with no download in v1.
- The details (`aside`, the popover of the "to …" line): from, to, cc, date, labels, the thread's message
  count, the Gmail link.
- Discuss / New session (the panel's row buttons) send a prompt `About the mail "<subject>" from
  <sender>` + readable text; so does the window's Discuss with Claude.

## Original view (0.6.0; since 0.8.0 in the mail window)

The mail as its sender designed it, beside the Reader layout above, in the overlay kit's frame
(`mountOriginal`). Code: `sanitize.js` `sanitizeOriginal`, `css.js`, `views.js`, `document.js`
(`messageCard`'s `original`, `threadDocument`'s markers), the host's `keepView` and `loadViews`,
`thread.js` `showView`. Decisions:

- **Walls**: our original-mode sanitizer; then the kit's own rewrite (`originalDocument`: its allow-list
  of tags and attributes, `<` in style text escaped, at most 512 KiB of CSS and a 16 MiB document, else
  no frame); then the kit's frame (`sandbox="allow-popups"`: no script, no same-origin, no forms, no
  top navigation; links get `target=_blank` and `rel="noopener noreferrer"`; no referrer; its own CSP
  `default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none';
  base-uri 'none'`). The frame alone holds; the sanitizers exist so a hole in one is not a hole.
- **Sanitizer, original mode**: drops script, iframe, object, embed, form controls, meta, link,
  base, every `on*` attribute, `javascript:`/`data:` URLs (but data images); keeps layout tables,
  presentational attributes, `style` attributes and `<style>` blocks (collected by `parse(html,
  {styles:true})`). CSS (`css.js`): only `@media`/`@supports` at-rules, no `url()` or other
  URL-taking function but a data image, no `@import`, `expression`, `behavior`, `-moz-binding`,
  `position: fixed|sticky`, no backslash or `<` anywhere; checked again on the text written out.
  Past 200,000 characters of `<style>` text, `sanitizeOriginal` returns null and the mail is Reader
  only. No footer, quote or hidden-text folding: the original is the original.
- **Pictures**: the same 0.6.0 loader; `cid:` and remote pictures become the window's assets (the
  frame gets them as data: URLs and is rebuilt when one arrives), a remote one still only as "Remote
  images" allows.
- **Transport**: the window's state carries `originals: [{id: 'm1'…, html}]` and `view`. A card
  carries `data-reader`/`data-original` only when its original fits (at most 50, 2,000,000 bytes in
  all, oldest first to go), so a message over the budget stays Reader with no switch.
- **Memory**: the owner's switch is the page's message `{ type: 'view', view }` (sent only when its
  state has `keepView`, and kept by the host only for an owner's `from`); it stores the choice for
  the thread's latest sender in appStorage `viewBySender`, `[[address, view]]` pairs, the newest
  last, at most 500. A guest's switch stays in its own copy. The app setting `defaultView` covers a sender with no
  choice: `auto` (the default, "By the mail") opens a designed mail as its sender made it and one written in a mail
  client as Simple text (`views.js` `designedMail`, on the newest message's Original: two or more tables, a table
  at a page's width or `role="presentation"`, a background colour or picture that is not white, a picture of its own
  of at least 200 x 100 px; a wrong guess costs a ⋯ click and the pick is kept), `original` or `reader` every mail.
  The menu says whether the owner's pick is kept already (`state.remembered`, the owner's copy only).
- **Fallback**: Reader when the mail has no HTML part, its CSS is over the cap, the budget is spent,
  or the kit refuses to build the frame (its own caps above).

## Remote images (0.6.0)

Code: `lib/remote.js` (fetch, address rules, loader, policy), `sanitize.js` (placeholders), the
host's `startRemote`, `showImages` and `showPictures`, `thread.js` (the buttons). Decisions:

- **Who fetches**: the host (Node), never the page: the window's page draws only the pictures it is
  handed (the kit's renderer takes `data-asset` images from data: URLs; the Original frame's CSP has
  `img-src data:`), and a page fetch would carry the app's cookies and headers. The bytes go to the
  window as assets (`r` + 20 hex of the URL's sha256, so one URL is one asset).
- **When**: `showRemote`: Remote images "Always", the message's sender on the always-show list
  (`ctx.appStorage` `imageSenders`, read again on each open since another window may change it), or
  Show images pressed by the owner on that window key this run (`S.shownKeys`; a write guest's press
  shows them in that window only). Else placeholders: `<img data-asset class="mail-remote">` whose
  asset the window was not given, drawn by the kit's renderer as a placeholder box until it comes; the
  minor ones (logos, avatars, both sides at most 48 px or one at most 24, by name, alt or title)
  carry `mail-minor` (hidden until loaded in the kit's mail styles). The bar counts the others.
- **Buttons**: the document's bar is text only (`images: { actions: false }`); the page hides it
  (never removes it, so the notes' anchors are the same in every copy) and draws its text with the
  buttons its copy may use, outside the document: Show images (`images.show`) and Always show from
  &lt;address&gt; (`images.always`, the newest sender whose pictures wait). A click posts `showImages` or
  `alwaysShow`; the host acts only for a writer's or the owner's `from` (section "The mail window")
  on an open window, which holds the URLs not loaded and the room left (`win.remote`). Always show
  puts the sender on the list first. The pictures go to every copy, one `{ type: 'asset', id, dataUrl
  }` message each (each under the page message cap), then `{ type: 'images', hideBar, status }`; the
  window's state keeps them, so a copy that connects later has them. A second press while the first
  loads joins it. The bar stays, with the reason as the status, when none could be loaded.
- **SSRF**: `dns.lookup({ all: true })`, every address checked (`blockedAddress`: loopback,
  private, link-local, CGNAT, this-network, multicast, reserved and documentation ranges, IPv6
  unique-local, link-local, site-local, multicast, Teredo; IPv4-mapped, IPv4-compatible, NAT64 and
  6to4 read as their IPv4 address), then the connection pinned to the first checked address (a
  `lookup` passed to `http(s).request`, `agent: false`): no rebinding between check and connect.
  http(s) only, no credentials, at most 3 redirects each checked again.
- **Type and size**: Content-Type png/jpeg/gif/webp and the magic bytes (`images.sniff`); SVG never.
  700 KiB a picture (Content-Length and while streaming), 5.5 MiB, 30 pictures and the room the
  mail's `cid:` pictures leave of the window's 30 pictures / 7.5 MiB; 10 s a picture, 15 s all; 4 at
  a time; content before minor ones.
- **Proxy** (`imageProxy`, `{url}` URL-encoded; none built in): the template's scheme+host+port is
  exempt from the address check (the person chose it; a proxy on the LAN is common). The target URL
  is checked statically, never resolved (resolving it would tell the sender's DNS of the open):
  scheme, credentials, an IP literal by the table, `localhost`/`.local`/`.internal`/single-label
  names refused. Redirects from the proxy are checked normally (exempt only back on its host). A bad
  template is a panel problem and loads nothing, rather than fetching directly behind the person's back.

## Jira mail (0.2.0, the bronos.jira `jira` service v1)

`uses: { jira: 1 }`, optional: with `ctx.services.available('jira')` false (no Jira plugin, off,
or another major) nothing below runs and the items are exactly 0.1.0's. Code: `lib/jira.js` (pure),
the host's `jiraHints` / `jiraIssueOf`. Prior art: the old connector's `Hints` and `show` (decisions
ported, its text and the user's site and name not).

- `site()` (asked at most every 5 min, raced against 2 s) gives `{ ready, site, senders }`; not
  ready, not https or no senders = no Jira. A message is from Jira when its sender address is one of
  `senders` (exact, lower case). Its key: the first issue key in the subject (`[A-Z][A-Z0-9_]*-N`,
  not inside a word), else the first `<site>/browse/KEY` in the snippet (polling) or in the Jira
  messages' bodies (the mail window).
- Hints, only for an unread thread, on its new messages (the unread ones not from the person; the
  lead message when none): (1) every new message is Jira's and its snippet says it "moved a work
  item" (or "issue") -> hint noise, no lookup; (2) a new Jira message's issue is Done now -> hint fyi;
  (3) every new message is Jira's and each "mentioned you on" or "created a work item", and the issue
  is open and `mine` -> floor action. Else no hint (Jev). The order is the old connector's.
- Lookups (`createLookups`): `issue(key, { maxAgeMs })` with `maxAgeMs` = the age of the newest Jira
  mail about the key (15 s .. 10 min), so Jira's poll answers when it is newer than the mail. Cached
  per key: asked again after 10 min, after a newer mail, or a minute after a failure; an answer
  past its TTL is still used while the new one comes (no hint flapping, no extra Jev calls); never
  one older than the newest mail. At most 10 started a round (Jira allows 30 a minute), at most 300
  kept. A round waits at most 4 s; a lookup that lands later triggers one more classify, where only
  the changed items go to triage.
- Opening a Jira mail (0.10.0): a Jira mail you open from a row (the panel or Inbox) is a pointer to the issue, so
  it opens the Jira plugin's issue window, not the mail window. Decided from the row alone, read or unread, triage
  on or off (`mailIssue`; `jiraFacts` is triage's and looks at unread mail only): a message from Jira, and a key in
  the row's subject, else in the newest Jira message's subject, else in its snippet's site link. A key only in a
  body opens the mail window. Gmail calls `openIssue(key, { from: { source: 'bronos.gmail', id, why, at } })` only
  when `site()` says `openFrom: true` (a Jira that shows the banner; an older Jira's openIssue ignores `from`).
  `why` is one line made from the newest Jira message: the sender's name without " (Jira)" and a verb from its
  snippet ("commented", "mentioned you", "created", "moved"), else the subject, else "Mail about KEY", at most 120
  characters (Jira refuses more), with what Jira refuses as not plain taken out (controls, line and paragraph
  separators, zero-width characters, direction marks and isolates, the Arabic letter mark, the byte-order mark:
  Jira drops a `from` that has any). `at` is that message's time, else the row's; with neither (Jira refuses 0 or
  less) the mail window opens; "Issue KEY" pressed before the thread is read takes them from the row too. An older Jira, a refusal or no answer in 5 s opens the mail window, with "Issue KEY"
  in the header (a late Jira window after the timeout is accepted). A hand-over counts only when Jira's answer says
  `from: true`: without it Jira opened a plain issue window (no banner, no ✓, no way back), so Gmail forgets the id
  and opens the mail window as well, and never marks the mail read for it.
- The hand-over: Gmail keeps the ids it handed to `openIssue` this run (`handed`: id -> `{ keep, key, why, at }`,
  at most 500, `keep` being Inbox's keep-open: each open hands its own, except when Jira answers `focused: true`
  (it only brought its open window of that mail to the front, which still behaves as the open that made it asked);
  Gmail cannot see Jira's window close, so only that answer tells the two apart. While an open waits for Jira the
  entry keeps the earlier `keep`, and a refused open or swap, or one Jira kept no `from` for, leaves the entry as
  it was before it (none: the id is forgotten); a timeout keeps the waiting entry, as a late window is accepted). On an `inbox-item` overlay its item buttons appear only when the app's `opener` is
  the project's picked `jira` provider (`ctx.services.provider('jira')`, asked on every call) and the id is in
  `handed`, never on the overlay's data alone, and each press checks that again with the overlay's info the app
  gives then (the list may be older than a change of the pick or of `handed`). There: ✓ / ◉ as on the mail window,
  and **The mail** (`slot: 'start'`), which opens the mail window (never through `openIssue`), then returns
  `{ close: true }`.
- The mail window of a Jira mail has **Issue KEY** (`slot: 'start'`): `openIssue` with the same `from`, then this
  window closes once Jira answered `from: true`; a refused open, or no hand-over, keeps it (a refusal says why in a
  toast in the clicking view and in the panel's notice). A Jira without `openIssue`: the issue's page in the clicking view's browser, and the window stays.
- The swaps are the owner's only. The app refuses an overlay opened under a guest's view, and its origin view
  follows a button handler's work only while the handler's returned promise is pending, so both handlers return
  theirs; a guest's swap could only fail, or with the view lost, act as the owner. A write guest's "Issue KEY" gets
  a toast in that view ("Only the owner can switch between the issue and the mail."); "The mail" is a type button,
  answered per overlay, so a write guest may see it, and its press throws that text (the app logs it). A read view
  has no header buttons. Gmail never draws the issue (no `document()`, no `addSources`) and announces nothing.
- `ccc gmail status` has a `jira` line (on / off).

## Read state (0.3.0: mark read / mark unread)

Asked for by the user on 2026-11-03: writes, limited to the read state. Code: `lib/http.js`
(`setThreadUnread`), `lib/client.js` (`setUnread`), `lib/readstate.js` (the bound, the overlay), the
host's `writeReadState` / `markRow`.

- **One write, one label.** `POST users/me/threads/<id>/modify` with `{ removeLabelIds: ['UNREAD'] }`
  (read) or `{ addLabelIds: ['UNREAD'] }` (unread), built in `http.readStateBody` from a boolean, so
  no caller can pass a label list: the plugin never archives (INBOX), labels, stars, trashes or sends.
  It is the only request that is not a GET; `test/manifest.test.js` checks the sources for any other
  method, write endpoint or label list. threads.modify changes every message of the thread (Mark
  unread makes all of them unread); the same call both ways keeps it one function.
- **Where**: a hover button on every row: Mark read (an unread thread in Unread or Alerts; an alert
  group: all of its unread threads), Mark unread (a read thread in Read); the same two in the
  `inbox-item` overlay's toolbar, where Mark read closes the overlay once it worked unless the
  overlay's data has `closeOnAction: false` (Inbox's "Close the item after Mark read or Done" off,
  passed as `act(id, 'open', { closeOnAction })`; only a literal `false` counts, so an older Inbox
  or an open from this panel closes; Mark unread never closes, and ◉ shows "Marked unread" in the view that pressed it: the
  mail window's page toast, or on Jira's window of a mail the run's `{ notice }`, which the app shows). `ccc gmail read <id>`
  (`alert:<name>` too) and `ccc gmail unread <threadId>`. Opening a thread from the panel marks it
  read when the project setting `markReadOnOpen` (boolean, default false since 0.4.0; it was true) is on: the threads the open
  read fresh that have an UNREAD message (an alert row: the up to 10 it shows); in the background,
  after the read and once an owner's copy of the window has the mail (0.8.0; never because a guest
  looked), never for Discuss, New session or `ccc gmail show`.
- **Optimistic**: the host keeps an override per thread (`S.marks`: unread or not) over the cached
  lists (`readstate.overlayCache`): read leaves Unread and Alerts for Read (an alert sender's thread
  does not show in Read, as in the poll), unread leaves Read for Unread, the messages take the new
  state. The panel gets the moved row before the call. A failed call takes the override back (to an
  earlier one of the same thread still waiting for a poll) and the panel says why ("… could not be
  marked read in Gmail: …. It is back where it was."; for a group "1 of 2 threads of …"). A call that
  succeeded keeps its override until a full poll that started after it (that poll read Gmail again);
  a "no change" history answer does not clear it. A new account or client clears them all.
- **Bound**: `readstate.createGate`: at most 4 calls at once and 120 started in any 60 s
  (threads.modify is 10 quota units; an alert group is at most 100 threads, one minute's worth); past
  that a call waits for the window, and past 300 waiting it is refused. One thread's calls go in
  order (a quick read then unread lands as pressed). Deactivate stops the gate: what waits is
  refused, every call checks `S.stopped` (and the generation) again when its turn comes, the request
  carries the host's abort signal, and nothing is posted after stop: no call on a disposed ctx.
  `ccc gmail read|unread` waits at most 25 s (the CLI deadline), then says it is still waiting.
- **The scope upgrade.** A sign-in from 0.1.0 / 0.2.0 holds gmail.readonly. cc-cockpit's
  `ctx.oauth` does not pass the token response's `scope` (as of 0.9.3; FRICTION.md), so the plugin
  tells it apart without a request: the `signedIn` storage marker gets a `scope` (`modify` /
  `readonly`) from 0.3.0 on, and a marker without one is a 0.2.0 sign-in, read-only. A 0.3.0 sign-in
  asked for gmail.modify and is taken as granted unless the token response's `scope` says otherwise
  (read when an app passes it) or the first write gets 403 insufficientPermissions (the Gmail box
  unticked on Google's granular consent page); then the marker says `readonly`, the row goes back,
  and no error notice: the prompt says it. Read-only sign-ins keep polling and opening as before;
  writes are not tried (markReadOnOpen skips them silently), and the panel shows an info prompt
  "Sign in again to allow marking mail read" with **Sign in again** and **Not now** (hidden for the
  run; the next Mark read press shows it again); `ccc gmail status` has a `write` line, `ccc gmail
  read` fails with the same text. Signing in again with the same Google account keeps the lanes and
  the verdicts (the account is read with `profile` after the sign-in; another account starts over as
  before), so nothing is judged by Jev again.

## Full items for other plugins (0.9.0: the inbox-feed's `content`)

Inbox's `docs/design-v2.md` defines the optional `content(id)` of `inbox-feed` 2 (features `'content'`), read by
an annotator such as bronos.fm, which summarises an item on the Mac. Here (`lib/content.js`, host `feedContent`):

- **Setting** `shareFullItems` (project, default true, "Let other plugins read full items"). Off: `'content'` is
  left out of `features()` and `content` answers null; a change sends a `sync` (nothing else tells a caller that
  `features()` changed). Not a boundary: the plugins of a window share one host process; it is the person's choice.
- **Which rev**: the item as last told (`told.sent`), never one built now. The thread is read with `threads.get
  format=full` (`loadThread`; long bodies through `bigBodies`, of the messages sent only) and cut at that rev's
  message: what others wrote after it is the next rev's (the poll has not seen it yet); the person's own later
  replies stay, marked `self`. The rev's message gone from the thread: null. An alert group reads only the thread
  that holds its rev's message (opening it reads ten).
- **Text**: per message the reading layout's choice (HTML, else plain; the snippet only when the message has no
  body at all, since it would bring back a quote the cut removed), sanitized as the window
  does (`sanitizeHtml`, `textToHtml`) and read back by `htmlToText` with `cut`, which leaves out every
  `<details>`: the quoted-history and footer folds. So the cut is exactly the window's folds, with their limits
  (no personal signatures; no footer above quoted history; a mail's own `<details>` goes too). A message at most
  10,000 characters, 50,000 in all, the oldest dropped first but the thread's first message kept. `from` the
  display name else the address (120), `time`, `self` for the account's own messages. No text at all (an
  empty mail) is `parts: []`, never null: null means "not now" and is asked again.
- **Pictures**: the newest message still sent (after the 50,000 cap: a dropped message sends no pictures) that
  the person did not write (their own replies go in the text only),
  an inline one only when the kept text shows its cid (a reply carries the quoted mail's pictures as its own
  parts) and that message's text was not cut at 10,000 (the cut may have removed where a picture stood), at most 4 through `selectImages` / `gatherImages` (700 KiB, the magic
  bytes decide the type), each also checked at its end (`complete`: PNG's IEND, JPEG's FF D9, GIF's 3B, WebP's
  RIFF size; a cut-off picture made the model describe what was not there; the mail window does not check this), each a fresh `Uint8Array` (a pooled Buffer's backing store would carry other memory
  through `structuredClone`). The mail window's image cache is read, never written (a first run would push
  its pictures out). Remote pictures never.
- **Bounds**: 1 at a time, 30 started a minute, nothing waits (`lib/limit.js`, bronos.jira's limiter); 20 s for
  the whole call, raced as a whole (a token refresh has no signal of its own); pictures get what is left less a
  reserve, late ones are left out and the text answers; at the end the call's signal is aborted, so no download
  outlives it. Null while the polls back off. A 429 on any content read (the thread, a long body, a picture) holds
  content reads for its Retry-After (else 60 s) and never touches the poll's backoff, `S.error` or the feed's
  state; on a long body the call answers null (its text would be incomplete), on a picture no further picture is
  asked for and the text answers. Sharing turned off, a sign-out, another account or the host stopping while a
  read is out: null (checked after each wait). Every refusal is a null: the caller tries again later. A failure
  logs a category and the HTTP status only: no id (an alert group's carries the alert's name) and no text from
  Gmail.

## CLI

`ccc gmail status | refresh | list [lane] | show <threadId> | read <threadId> | unread <threadId> |
login | logout | client <file> | help`. No stdin.

## Left out of v1

Other writes (archive, labels, trash, replies: they would need a new review of what the scope's
consent text allows and the plugin does), attachment download for non-images, push notifications
(needs a public endpoint), several accounts in one project.