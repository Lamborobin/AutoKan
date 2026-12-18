# Planner tuning

What looked wrong when the Planner ran with a real model. Remove a point when it
is solved. The round is done when the list is empty.

Model: Opus 5.5, thinking on. First run 2026-12-16: "Sort products" on Public
Website, three calls, $0.13.

## Answers

These were changed 2026-12-16, when all the Planner's texts were rewritten together. Remove each one when a run has shown that it works.

- **Remembers what soon is outdated** — told to leave out what the product has or lacks today.
- **Asks about things that may not exist** — told to say what it assumes instead. The board's client text still describes a more finished store. Second run, "Almost sold out": still asked about the product page, search results and sizes, which do not exist. The answer about sizes became a requirement, and the Coder built something for it that nothing uses.
- **Criteria nobody can check** — told to leave out what applies to all work, and to write looks only when the task is about that. The sentence "Done means that…" in the board's client text was copied into every plan. Second run: "works as before" and "on-brand" are gone, but "easy to read" in an answer became a requirement about mobile and desktop.
- **Adds requirements nobody asked for** — second run: that the list shows a new stock level the next time it is opened. It probably comes from the stock priority in the client text.
- **Puts two things in one requirement** — "does not show the text and looks exactly as it does today". The Code Verifier checked the first half and missed the second, which cost a round.
- **Says the same thing twice** — second run: nine requirements where five or six would do.

## Cost

- **The texts about splitting and abandoning are long** — they are sent on every call but seldom used.
- **The whole checklist is written again every turn** — output costs five times as much as input. Check whether it can send only what has changed.

## App

- **New notes to remember are shown as skipped** — when the notes before them were skipped in the same view.

## Not tried yet

- A task that does not belong on the board
- A task that should be split
- A task with nothing left to ask, which should be approved at once
- An answer that only covers some of the questions
- A task and answers in Swedish
- A document board
- The Planner's cases in the benchmark
- The same task with a lower thinking level, to compare quality and cost
