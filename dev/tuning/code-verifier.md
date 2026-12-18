# Code Verifier tuning

What looked wrong when the Code Verifier ran with a real model. Remove a point
when it is solved. The round is done when the list is empty.

Model: Sonnet 5.5. Runs 2026-12-16 on Public Website: "Sort products" four
times, $0.07–0.08 each, and "Show number of products" once, $0.05.
2026-12-17: "Almost sold out" three times, $0.05–0.07 each, sent back twice and
then approved.

## Verdict

- **Does not find everything the first time** — "Almost sold out": a sold-out card had to look as before. No test showed that in the first round either, but it was approved then and sent back in the second. The test it named only covered half of the requirement.
- **Demands proof for what does not exist** — it wanted a test that sizes are added together, though it wrote itself that the shop has no stock per size. The Coder then built support for sizes that nothing uses.
- **Is not told what was changed in a folder without git** — the text says that it is not known, though a copy from before the task is now saved.
- **The test it names is not saved** — so it cannot be seen afterwards what it trusted.
- **Accepts tests that only read the source code** — one test for the product count checks that a text is in App.jsx, not that the page shows it. Decide whether that counts as proof.
