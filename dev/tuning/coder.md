# Coder tuning

What looked wrong when the Coder ran with a real model. Remove a point when it
is solved. The round is done when the list is empty.

Model: Sonnet 5.5, thinking on. First run 2026-12-16: "Sort products" on Public
Website, 15 calls, $0.16. The code did what was asked.

## Cost

- **Does not know which shell it has** — about half the calls were commands for another system than Windows, or fixes after them. Suggestion: name the shell in the description of the command tool, the way the Code Verifier's tools do.
- **Looks for files it could have been given** — three calls went to finding and listing the project. The Code Verifier gets the file list and the README from the start.
- **Edits files through shell commands** — it can only write a whole file, so it wrote scripts to change a few lines, and several failed. Consider a tool that replaces a piece of text.

## Result

- **Is not told that every requirement needs a test** — the Code Verifier sends the task back for that. It was behind both extra rounds of "Almost sold out" (2026-12-17), which added $0.25 of $0.53 and three of five and a half minutes. What the customer sees was finished after the first round.
- **Leaves files behind** — one failed command created an empty file in the project folder.
- **No test for what it knows matters** — the sort that stays when the category changes has no test, so it could not be proven.
- **Starts from the beginning when a task is sent back** — nine and eight calls to add a few tests. It is not told which files it changed the last time.

## App

- **Progress in percent is never reported** — it is told to log it at about 25, 50 and 75 %, but did not. The app now shows the current step instead. Decide whether the percentage is removed.
