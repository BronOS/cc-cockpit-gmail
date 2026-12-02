'use strict'
// Mail from Jira (design "Jira mail", 0.2.0): with the bronos.jira plugin enabled in the project,
// its `jira` service says which addresses Jira's notification mails come from and what an issue's
// status is now. Without it nothing here runs and the plugin works as 0.1.0 did. The pure parts: which
// mail is Jira's and about which issue (opened from a row, a Jira mail is the Jira plugin's issue window with
// a line on what the mail was about: mailIssue; a mail window that found the key in a body offers "Issue KEY"),
// the triage hints and the lookup cache.
//
// - From Jira: a message whose sender is one of the service's senders (`jira@<site host>` unless
//   the Jira plugin's setting says otherwise). Its issue: the first issue key in the subject, else
//   the first `<site>/browse/KEY` link in the text (the snippet while polling, the bodies in the
//   thread view).
// - Hints (the old cockpit's mail rules; decisions ported, text not), only for an unread thread and
//   judged on its new messages (the unread ones of others):
//   1. every new message is Jira's and only moves the issue -> hint noise (the issue's own lane in
//      the Jira plugin ranks it by its real status);
//   2. a new Jira message about an issue that is Done now -> hint fyi (even a mention there is
//      something to read, not to do);
//   3. every new message is Jira's and only mentions the person on, or creates, an open issue
//      assigned to them -> floor action (always theirs; Jev may still say urgent). A mention on
//      someone else's issue stays with Jev.
//   The mail never carries the status, so 2 and 3 need a lookup: cached with a TTL, asked again
//   when a newer mail about the key arrived, and bounded in time (a poll never waits long for Jira;
//   a lookup that lands late re-judges the row).

const { cut, oneLine } = require('./util')

// Jira's notification texts (English; Jira Cloud's current wording and the older "issue" one).
const MOVED = /\bmoved (?:a|an|this|the) (?:work item|issue)\b/i
const MENTIONED = /\bmentioned you (?:on|in)\b/i
const CREATED = /\bcreated (?:a|an|this|the) (?:work item|issue)\b/i
const KEY = /(?<![A-Za-z0-9_-])([A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9})(?![A-Za-z0-9_-])/

const TTL_MS = 10 * 60000 // a lookup answer is used this long (unless a newer mail came)
const ERROR_MS = 60000 // a failed lookup (Jira down, busy) is tried again after a minute
const MAX_CACHED = 300
const MAX_STARTED = 10 // lookups started per triage round (bronos.jira allows 30 a minute)
const SITE_TTL_MS = 5 * 60000

/** The first issue key in a subject (`[JIRA] (ABC-12) Fix login`, `ABC-12 Fix login`), or null. */
function keyFromSubject(subject) {
  const m = KEY.exec(String(subject || ''))
  return m ? m[1] : null
}

/** The first issue a text links to on the site (`<site>/browse/ABC-12`), or null. */
function keyFromLinks(text, site) {
  if (!site || !text) return null
  const s = String(text)
  const base = `${site}/browse/`
  let at = s.indexOf(base)
  while (at >= 0) {
    const m = /^([A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9})(?![A-Za-z0-9_])/.exec(s.slice(at + base.length, at + base.length + 64))
    if (m) return m[1]
    at = s.indexOf(base, at + base.length)
  }
  return null
}

/** Whether a (compact) message is from one of Jira's senders. */
function isFromJira(m, senders) {
  return Boolean(m && m.address) && senders.includes(String(m.address).toLowerCase())
}

/** The service's site() answer as this plugin uses it: `{ site, senders }`, or null (no Jira). */
function jiraContext(s) {
  if (!s || typeof s !== 'object' || !s.ready || typeof s.site !== 'string' || !/^https:\/\/[^/\s]+$/.test(s.site)) return null
  const senders = (Array.isArray(s.senders) ? s.senders : []).filter((x) => typeof x === 'string' && x.length <= 254 && x.includes('@')).map((x) => x.toLowerCase()).slice(0, 10)
  if (!senders.length) return null
  // `openFrom`: this Jira's openIssue takes `from` (a window opened for a mail, with its banner). An older Jira
  // has openIssue and ignores `from`, so Gmail opens Jira's window for a mail only when the answer says so.
  return { site: s.site, senders, ...(s.openFrom === true ? { openFrom: true } : {}) }
}

/**
 * What a thread row says about Jira: `{ key, newestAt, jiraNew, news }` for an unread thread whose
 * new messages include one of Jira's, else null.
 * @param {object} row poll.buildView's thread row
 * @param {{ site: string, senders: string[] }} j jiraContext
 * @param {string} me the person's address
 */
function jiraFacts(row, j, me) {
  if (!j || !row || row.kind !== 'thread' || !row.unread) return null
  const msgs = row.thread.messages || []
  const unread = msgs.filter((m) => m.unread && (!me || m.address !== me))
  const news = unread.length ? unread : [row.facts.lead]
  const jiraNew = news.filter((m) => isFromJira(m, j.senders))
  if (!jiraNew.length) return null
  let key = keyFromSubject(row.facts.subject)
  if (!key) for (const m of jiraNew) if ((key = keyFromSubject(m.subject) || keyFromLinks(m.snippet, j.site))) break
  const newestAt = Math.max(...jiraNew.map((m) => m.at || 0))
  return { key, newestAt, jiraNew, news }
}

/**
 * The hint or floor for a Jira mail row (rules 1-3 above), or null.
 * @param {ReturnType<typeof jiraFacts>} f
 * @param {object|null|undefined} issue the lookup's answer (jira.issue), null when it failed, undefined when not known yet
 */
function jiraHint(f, issue) {
  if (!f) return null
  const all = f.jiraNew.length === f.news.length
  if (all && f.news.every((m) => MOVED.test(m.snippet || ''))) return { hint: { priority: 'noise' }, why: 'moved' }
  if (!f.key || !issue) return null
  if (issue.done === true) return { hint: { priority: 'fyi' }, why: 'done' }
  if (all && issue.mine === true && f.news.every((m) => MENTIONED.test(m.snippet || '') || CREATED.test(m.snippet || ''))) return { floor: 'action', why: 'mine' }
  return null
}

/**
 * The lookups of issue status for the hints: per key `{ at, value }` (the answer and when it came)
 * and `failedAt` after a failure. Asked again past the TTL, after a newer mail about the key, or a
 * minute after a failure; started at most MAX_STARTED a round and waited for at most `budgetMs`. A
 * lookup that finishes after the wait calls `onLate` (once a batch). An answer past its TTL is still
 * used while the new one is on its way (a slow Jira must not make a row lose its hint and cost a
 * Jev call back and forth), but never one older than the newest mail about the key.
 *
 * @param {object} o
 * @param {(key: string, opts: object) => Promise<object>} o.issue the service's issue()
 * @param {() => number} [o.now]
 * @param {() => void} [o.onLate]
 */
function createLookups(o) {
  const now = o.now || Date.now
  const m = new Map()
  const pending = new Map()
  let lateQueued = false

  /** Whether a key needs no new lookup now. */
  function fresh(e, newestAt) {
    if (!e) return false
    if (e.failedAt && now() - e.failedAt < ERROR_MS) return true
    return Boolean(e.value) && now() - e.at < TTL_MS && e.at >= (newestAt || 0)
  }

  /** The answer for a key: the value, null (the lookup failed), undefined (none yet). */
  function peek(key, newestAt) {
    const e = m.get(key)
    if (!e) return undefined
    if (e.value && e.at >= (newestAt || 0)) return e.value
    return e.failedAt ? null : undefined
  }

  // A failure keeps an earlier answer only while it is still the newest news (peek's rule).
  function failed(key) {
    const e = m.get(key)
    m.delete(key)
    m.set(key, { ...(e && e.value ? { at: e.at, value: e.value } : { at: 0 }), failedAt: now() })
  }

  function start(key, newestAt) {
    if (pending.has(key)) return pending.get(key)
    // As fresh as the mail: Jira's own poll answers when it is newer than the mail, else it reads.
    const maxAgeMs = Math.max(15000, Math.min(TTL_MS, now() - (newestAt || 0)))
    const p = Promise.resolve()
      .then(() => o.issue(key, { maxAgeMs }))
      .then(
        (v) => {
          if (v && typeof v === 'object' && typeof v.key === 'string') m.set(key, { at: now(), value: { key: v.key, done: v.done === true, mine: v.mine === true, status: cut(oneLine(v.status), 100) } })
          else failed(key)
        },
        () => failed(key),
      )
      .finally(() => {
        pending.delete(key)
        while (m.size > MAX_CACHED) m.delete(m.keys().next().value)
      })
    pending.set(key, p)
    return p
  }

  /**
   * Start the lookups `wants` needs ([{ key, newestAt }]) and wait for them at most `budgetMs`.
   * Resolves `{ started, late }` (how many were still running after the wait).
   */
  async function ensure(wants, budgetMs) {
    const todo = []
    const seen = new Set()
    for (const w of wants) {
      if (!w.key || seen.has(w.key)) continue
      seen.add(w.key)
      if (!fresh(m.get(w.key), w.newestAt)) todo.push(w)
    }
    const run = todo.slice(0, MAX_STARTED).map((w) => start(w.key, w.newestAt))
    if (!run.length) return { started: 0, late: 0 }
    let timer
    const all = Promise.all(run)
    const done = await Promise.race([all.then(() => true), new Promise((r) => (timer = setTimeout(() => r(false), budgetMs)))])
    clearTimeout(timer)
    if (done) return { started: run.length, late: 0 }
    const late = pending.size
    if (!lateQueued && o.onLate) {
      lateQueued = true
      all.then(() => {
        lateQueued = false
        o.onLate()
      })
    }
    return { started: run.length, late }
  }

  return { peek, ensure, clear: () => m.clear(), get size() {
    return m.size
  } }
}

/** The service's site(), asked at most every 5 minutes (and at once again after a failure). */
function createSiteCache(o) {
  const now = o.now || Date.now
  let got = null
  return {
    async get(timeoutMs) {
      if (got && now() - got.at < SITE_TTL_MS) return got.value
      let timer
      try {
        const s = await Promise.race([o.site(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('the Jira plugin did not answer in time')), timeoutMs)))])
        got = { at: now(), value: jiraContext(s) }
        return got.value
      } catch {
        got = null
        return null
      } finally {
        clearTimeout(timer)
      }
    },
    clear() {
      got = null
    },
  }
}

// ---- a Jira mail opened from a row: the issue's window, with what the mail was about ----

const COMMENTED = /\bcommented\b/i
// The verb of "what the mail was about", by the snippet's wording; the first that matches wins (a mention
// is said in a comment, so it goes before "commented").
const WHY_VERBS = [
  [MENTIONED, 'mentioned you'],
  [COMMENTED, 'commented'],
  [CREATED, 'created'],
  [MOVED, 'moved'],
]
const WHY_MAX = 120 // the Jira plugin refuses a longer `why` (it cuts nothing)
// Jira Cloud sends as "Ann Smith (Jira)"; the plain "Jira" or "Acme Jira" sender names no person.
const JIRA_SUFFIX = /\s*\((?:jira|jira cloud|atlassian)\)\s*$/i
const NO_PERSON = /^(?:[\w .-]*\s)?jira$/i
// What the Jira plugin refuses in `why`, which costs the whole `from` (a plain issue window: no banner, no ✓, no way
// back to the mail): controls and line or paragraph separators become a space; zero-width characters, direction
// marks, embeddings and isolates, the Arabic letter mark and the byte-order mark go (an emoji's joiner included).
const NOT_PLAIN_SPACE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
const NOT_PLAIN_GONE = /[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g
const plain = (s) => oneLine(String(s || '').replace(NOT_PLAIN_SPACE, ' ').replace(NOT_PLAIN_GONE, ''))
// A time Jira takes: a positive number (it refuses 0 or less, and with it the whole `from`).
const when = (...ts) => ts.find((t) => Number.isFinite(t) && t > 0) || null

/**
 * One line of plain text saying what a Jira message was about ("Ann Smith commented"): the sender's name
 * without " (Jira)" and a verb from the snippet; else the subject; else "Mail about KEY". At most 120 chars.
 * @param {{ from?: string, snippet?: string }} m a compact message from Jira
 * @param {string} subject the thread's subject
 * @param {string} key the issue key
 */
function mailWhy(m, subject, key) {
  const name = plain(String((m && m.from) || '').replace(JIRA_SUFFIX, ''))
  const snippet = String((m && m.snippet) || '')
  const verb = WHY_VERBS.find(([re]) => re.test(snippet))
  let why = ''
  if (name && !NO_PERSON.test(name) && verb) why = `${name} ${verb[1]}`
  if (!why) why = plain(subject)
  if (!why) why = `Mail about ${key}`
  // A cut never leaves half of a surrogate pair (an emoji) before its ellipsis.
  return plain(cut(why, WHY_MAX).replace(/[\ud800-\udbff](?=…$)/, ''))
}

/**
 * The issue a thread row is about, decided from the row alone (before any window, read or unread, triage on
 * or off; jiraFacts is triage's and looks at unread mail only): `{ key, why, at }` when one of its messages is
 * from Jira and the row's subject, else the newest Jira message's subject, else that message's snippet's site
 * link names a key; else null (a key only in a body: Gmail's own window). `why` and `at` come from that message
 * (`at` the row's time when that message has none; null when neither has one: Gmail's own window then).
 * @param {object} row poll.buildView's thread row
 * @param {{ site: string, senders: string[] }} j jiraContext
 */
function mailIssue(row, j) {
  if (!j || !row || row.kind !== 'thread' || !row.thread) return null
  const msgs = Array.isArray(row.thread.messages) ? row.thread.messages : []
  const fromJira = msgs.filter((m) => isFromJira(m, j.senders)).sort((a, b) => (b.at || 0) - (a.at || 0))
  if (!fromJira.length) return null
  const subject = (row.facts && row.facts.subject) || ''
  const newest = fromJira[0]
  const key = keyFromSubject(subject) || keyFromSubject(newest.subject) || keyFromLinks(newest.snippet, j.site)
  if (!key) return null
  return { key, why: mailWhy(newest, subject, key), at: when(newest.at, row.at, row.facts && row.facts.at) }
}

/**
 * What `mailIssue` says, for a thread read in full (the mail window's "Issue KEY" of a mail whose key was in its
 * body): `{ why, at }` from the newest Jira message of the compact messages, for the key the window found; `at` the
 * newest message's time when no Jira message has one, null when none has.
 */
function mailFrom(facts, j, subject, key) {
  const fromJira = (facts || []).filter((m) => isFromJira(m, j.senders)).sort((a, b) => (b.at || 0) - (a.at || 0))
  const newest = fromJira[0] || null
  const times = (facts || []).map((m) => m && m.at).filter((t) => Number.isFinite(t)).sort((a, b) => b - a)
  return { why: mailWhy(newest, subject, key), at: when(newest && newest.at, ...times) }
}

// ---- the mail window ----

/**
 * The issue of a thread opened in full: `{ key }` when a message is from Jira, else null. Subject
 * first, then the site links in the Jira messages' bodies.
 * @param {{ title: string, facts: object[], texts: string[] }} t compact messages and the body texts of Jira's messages
 */
function threadIssue(t, j) {
  if (!j) return null
  const jiraMsgs = t.facts.filter((m) => isFromJira(m, j.senders))
  if (!jiraMsgs.length) return null
  let key = keyFromSubject(t.title)
  if (!key) for (const m of jiraMsgs) if ((key = keyFromSubject(m.subject))) break
  if (!key) for (const text of t.texts) if ((key = keyFromLinks(text, j.site))) break
  return key ? { key } : null
}

module.exports = {
  keyFromSubject,
  keyFromLinks,
  isFromJira,
  jiraContext,
  jiraFacts,
  jiraHint,
  createLookups,
  createSiteCache,
  threadIssue,
  mailIssue,
  mailFrom,
  mailWhy,
  WHY_MAX,
  MOVED,
  MENTIONED,
  CREATED,
  TTL_MS,
  ERROR_MS,
  MAX_STARTED,
}
