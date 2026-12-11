---
worth: later
where: dist/lib/content.js contentParts (~243)
added: 2026-12-11
---
# Trimming a long thread copies the kept array per step

The TOTAL_MAX trim rebuilds `kept` with a spread on every step: quadratic in the number of messages. Threads are small today; trim by index instead. The forward cap also runs after splitting the whole text. Outside review, run 008.
