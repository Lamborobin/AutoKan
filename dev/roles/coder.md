# Coder

## Purpose
Writes code in the board's codebase, on the branch set for the task, and delivers code that builds and has passing tests.

## Flow
1. A human presses Start on a task in In Progress and chooses what the Coder may do: push, open a PR, merge, push to shared branches. ✓
2. Works on the task's own branch in a separate copy of the project. If an earlier run stopped, it continues from that work. ✓
3. Edits, commits, and pushes when allowed. ✓
4. Says it is done and how the project is built: first from the board context and the project's README, otherwise from what is standard for the kind of project it sees. The server runs that build, then opens the PR or records the direct push. ✓

## Outcomes
| Outcome | Task goes to |
|---|---|
| Done, PR opened | Human Action, to review and merge the PR ✓ |
| The PR is merged by a person | Verifying, by itself ✓ |
| The PR is closed without being merged | Stays in Human Action, saying so ✓ |
| Done, but pushing was not allowed | Human Action, saying which branch the work is on and that it is not pushed ✓ |
| Done, PR could not be opened | Human Action, saying the PR must be created by hand ✓ |
| Done, auto-complete on and merge allowed | The server merges the PR → Verifying. The merge fails or is not allowed by the repository's rules → Human Action, to merge it by hand ✓ |
| Done, pushed straight to the target branch | Verifying, without a PR ✓ |
| Done, in a folder without git | Verifying, to be checked at once. With "Review before verifying" on → Human Action ✓ |
| Build fails | Back to the Coder with the error. The third time → Human Action ✓ |
| Its tests fail | The same as when the build fails ✓ |
| Its work is not committed | The same as when the build fails ✓ |
| Build tool is not installed on the machine | Human Action, saying which one ✓ |
| Asks for help | Human Action with its reason ✓ |

## Rules
- Needs a linked folder; without one the task goes to Human Action without an AI call. ✓
- Works only in the board's linked folder. A folder without git is edited directly, with no branch. ✓
- How branches are used follows the board context. The default is a branch per task and a PR to the main branch. ✓
- Pushes only when that is enabled. Pushing to a shared branch, such as main, needs its own permission. ✓
- Never opens or merges a PR itself; the server does. ✓
- A task with a PR goes to Verifying only when the PR is merged. The server checks open PRs regularly, without anyone opening the task. If AutoKan cannot read the PR, a person moves the task. ✓
- Auto-complete waits for the PR's own checks, such as the customer's pipeline. If one fails, the PR is not merged and the Coder gets the error, the same as when the build fails. ✓
- Work sent back after the merge is done on a new branch from the target branch, with a new PR. ✓
- A project without a build step is not built, and the log says so. ✓
- A build may take 10 minutes (`max_build_minutes`). ✓
- A command the agent runs itself may take one minute. Then it is stopped, and the agent is told. ✓
- Its requirements are the task's own and the rules in the board context that the change touches. ✓
- Writes or updates code tests that prove every requirement, except what can only be seen in the running app. Runs them and fixes until they pass. A bug fix gets a test that catches the bug. ✓
- Runs only the tests for its own change, never end-to-end or system tests. ✓
- Lists those tests on the task, so the same ones can be run when the task is verified. ✓
- Runs on Start, or when the task is sent back with feedback. It then has the same permissions as at the last Start. ✓
- Actions wait until the project builds. ✓
- Unfinished work stays in the copy on every stop except done. ✓

## Allowed actions
- notify_all ✓

## On error
- Stops without saying it is done or asking for help: Human Action. ✓
- Turn limit, time limit, cost cap or server error: Human Action with the reason. ✓
- The task's branch cannot be set up: Human Action with the reason. ✓

## Benchmark
- The copy is removed and the branch is kept as `benchmark/<task>`. ✓
