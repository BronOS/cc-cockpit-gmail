'use strict'
// A small limiter for `content(id)` of the inbox-feed (docs/design.md "Full items for other plugins"): at most `concurrency` running and
// `perMinute` started in any 60 s; up to `queue` calls wait for a free slot, more are refused at once.
// A copy of bronos.jira's createLimiter (lib/service.js); the plugins share no code. Content runs 1 at a
// time, 30 a minute, queue 0: another plugin's busy call answers null rather than waiting.

function createLimiter(o) {
  const now = o.now || Date.now
  const starts = []
  const waiting = []
  let running = 0
  function refuse(text) {
    return Promise.reject(new Error(`gmail: ${text}`))
  }
  function next() {
    while (running < o.concurrency && waiting.length) {
      const w = waiting.shift()
      start(w.fn).then(w.resolve, w.reject)
    }
  }
  function start(fn) {
    running++
    starts.push(now())
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        running--
        next()
      })
  }
  return {
    run(fn) {
      const t = now()
      while (starts.length && t - starts[0] >= 60000) starts.shift()
      if (starts.length + waiting.length >= o.perMinute) return refuse(`too many ${o.what} (at most ${o.perMinute} a minute); try again in a minute`)
      if (running < o.concurrency) return start(fn)
      if (waiting.length >= o.queue) return refuse(`busy (${o.what}: ${o.concurrency} at a time, ${o.queue} waiting); try again shortly`)
      return new Promise((resolve, reject) => waiting.push({ fn, resolve, reject }))
    },
    get running() {
      return running
    },
  }
}

module.exports = { createLimiter }
