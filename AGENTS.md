# Repository guidance

Where documentation goes. `test/docs.test.js` enforces what a test can: word limits, links, the README command table, and the names in the README diagram.

- `README.md` says what the kit is and how to run it, and names each command in one line. Everything else is in `docs/`, one file per topic: [gate](docs/gate.md), [queue](docs/queue.md), [audit](docs/audit.md), [threat model](docs/threat-model.md), [migration](docs/migration.md).
- Describe a behaviour once, in the file of its topic. Any other place links to it and does not restate it.
- A new command gets one row in the README table and its description in a topic file.
- The diagram in `README.md` shows how repositories share the kit: what the kit holds, what a consumer keeps, what a run does. It names no consumer, option or reason code.
- `docs/threat-model.md` holds what the kit trusts and what it leaves open. A finding that a review recorded and did not fix goes under "Recorded from reviews" there, and nowhere else.
- The word limits in `test/docs.test.js` change only when the owner decides. A file at its limit is shortened or split.
