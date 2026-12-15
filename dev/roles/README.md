# Roles

A reference for each role: what it is for, its steps, and where the task goes.
Each rule gets a test when its code is fixed. If the code does something else, it
is a bug, unless the user has asked for the change, in which case the spec is
updated first.

In each role's spec, ✓ means the code does it and ? means it does not yet.

How a role words its work is set in its instruction file, not here.

Each role has one responsibility, the way a job has. A role never does another
role's work; it hands the task on.

## People and agents
AutoKan follows the way a business already works and puts AI into the steps where
it helps. It does not invent a new process.

- Everything an agent can do, a person can do too. A board works with no agents at all.
- Each business chooses, step by step, what is done by AI and what by people, and can change its mind at any time.
- A task can be given to a person as well as to an agent, and it moves the same way for both.
- A task has one owner, a person or an agent. A person can have it in any column.
- An agent only has tasks in the columns it works in. When a task moves to another one, the agent is unassigned. It stays on the task in Human Action and Done, so it can continue and it shows who did the work.
- The server remembers who worked on the task in each column. When it goes back, by a person or an agent, it goes to the one who did the work there, with the same permissions. If they are no longer on the board or can't work in that column, nobody gets it, and work sent back by an agent goes to Human Action instead.
- An agent never stops a person from moving or changing a task, except while it is working on it. Then the person stops it first.
- A person can stop any agent at any time, in any column. The AI call and any running command end at once. The task stays where it is with the agent still on it, the work done so far is kept, and it can be started again. A stopped Planner is taken off the task, so the task can be edited.

## Standard flow
1. A person creates a task.
2. Plan: the task is made clear enough to start.
3. Produce: an agent or a person makes what is asked for, such as code or a document.
4. Verify: someone else looks at it with fresh eyes. An agent is by default on
   another model than the one that made it. Is this exactly what the task asked
   for, and does it work?
5. Approved → Done by itself, or on to the next verifier if the task has more than one.

Once the work has started it runs by itself. When one has made it and another has
approved it, it is good enough, and nobody has to confirm it. Human Action is for
when a person has to do something: an agent is stuck, has failed or needs an
answer, or the board has chosen to have a person in a step.

A person approves the plan and presses Start, because a misunderstanding there
follows the task all the way. A board can turn that off: the work then starts when
the Planner is done, with the permissions the board has set.

After that a board can add a person in two places, per kind of work. Both are off
from the start:

| Setting | When on |
|---|---|
| Review before verifying | What was produced waits in Human Action before it is verified |
| Approve before done | What was verified waits in Human Action until a person approves it |

Where a role's spec says Done, "Approve before done" applies.

With both off, the next agent starts at once. A board without a verifying agent
sends the task to Human Action instead. A person can always step in, whatever the
settings are: stop a run, comment, change the task or move it.

Code with a PR does not use "Review before verifying", because the merge is that
step. The task goes to Verifying only when the PR is merged, by a person or by
auto-complete, and what is tested is the code that was merged.

## Producers and verifiers
Every kind of work has one role that produces it and one that verifies it. What
is produced decides the role, never the sector or the customer; those differences
belong in the instructions.

| What is produced | Produces | Verifies |
|---|---|---|
| Documents, also slides and spreadsheets | Document Producer | Document Verifier |
| Code | Coder | Code Verifier, and the QA Tester in the running app |
| Figures and analyses | Data Analyst (not built) | Recalculates from the source (not built) |
| Changes in other systems | Operator (not built) | Reads the system afterwards (not built) |

A role is added to the app when it is built, not before.

## Specialists
A role decides what an agent can do: its steps, tools and limits, set in code. A
specialist decides what an agent is responsible for. It is a ready-made agent
template on top of a role, with its own scope and checklist. The tools come from
the role, so a specialist that needs a new tool waits until the role has it.

| Specialist | Built on | Suggested for | Responsible for |
|---|---|---|---|
| Frontend Developer | Coder | Software | What the user sees, built to the UX checklist |
| Backend Developer | Coder | Software | API, data and logic, built to the security checklist |
| UX Lead | QA Tester | Software | That the app is easy to use, checked against the UX checklist. Never looks at code. Looks after the checklist |
| Security Tester | QA Tester, with a tool for API calls | Software | That the app withstands attacks, checked against the security checklist. Only in a test environment |
| Privacy Reviewer | Document Verifier | All sectors | That a document does not reveal personal or confidential information, checked against the privacy checklist |

- The one who builds and the one who checks share the same checklist. The one who builds follows the points its change touches; the one who checks goes through them all and says which did not apply.
- Each company has its own copy of the checklists in `instructions/{workspace}/checklists/` and can change it. A board can add rules of its own, but not remove any.
- When the UX Lead sees the same fault again and again, it suggests a new point for the checklist. A person approves it before it is added.
- A specialist follows the flow, outcomes and limits of its role.
- It does only what is in its scope. If the task needs something outside it, it says so on the task instead of doing it.
- The sector only decides what a new board is suggested. Each board picks the specialists it needs. People do the rest, and a board can add its own.

## When something is verified
A check is only worth its cost when it can find something, so not every verifier
runs on every task.

| Verifier | Runs when |
|---|---|
| Document Verifier | Always, for documents |
| Code Verifier | Always, for code |
| QA Tester | A criterion can only be checked in the running app, and the board has a test environment |
| UX Lead | Something the user sees has changed |
| Security Tester | The change touches login, permissions, API or data |
| Privacy Reviewer | The document is about people, or will be read outside the organisation |

A board only uses the verifiers it has. The Planner suggests which ones the task needs, and a person approves it with the
plan. Without a plan only the ones marked Always run. If a task needs more than
one, they run one at a time in the order above, and the task is Done when the last
one has approved it. After a fix it goes through them from the first one again,
because the fix may have broken something already approved.

The ones that use the running app, the QA Tester, the UX Lead and the Security
Tester, wait until a person presses Start, when the right version is in the test
environment.

A verifier that almost never finds anything on a board can be turned off there.

## Attempts
Agents may send work back to each other with feedback and try again, but never
without an end. It goes back to the one who did the work, not to another one on
the board with the same role. Each verifier has its own count. After three attempts
at the same thing the task goes to Human Action, with what was tried and why it
did not get further. A person decides what happens next; if they start it again,
the count starts over. The server counts, never the AI.

Only work that can get better is tried again. A used-up quota, a cost or rate
limit, or an error from the AI service goes straight to Human Action with the
reason. No other agent is started, and it does not count as an attempt. The one
exception is a short break in the service or the network: the same call may be
sent again, at most twice, before the task goes to Human Action.

## Benchmark
Benchmark is a layer on top of the normal flow, not a different flow.

- One run of the role. Its first outcome is scored; nothing answers, signs off or moves the task after that.
- The task is hidden from the board.
- Effects are recorded, not performed.

A role's spec only has a Benchmark section where it differs from this.
