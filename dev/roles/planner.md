# Planner

## Purpose
Makes a task clear enough that work can start without guessing.

## Flow
1. Assigned to a task in Backlog → runs at once, without Start. ✓
2. Each turn ends in one outcome: question, approve, split or abandon. ✓
3. Waits for the human, then runs again, until it approves, or the human abandons the task. ✓
4. A human signs off. The task stays in Backlog; the human decides when work starts. ✓ A board can turn that off, and then the work starts at once. ?

## Outcomes
| Outcome | Task goes to |
|---|---|
| Question | Stays in Backlog, waiting for the human's answer ✓ |
| Approve | Stays in Backlog, waiting for human sign-off ✓. With sign-off turned off → In Progress, and the work starts ? |
| Split | Waiting for yes/no. Yes: this task is renamed to the first part, the rest become new Backlog tasks. No: planning continues ✓ |
| Abandon | Waiting for abandon/keep. Abandon: archived with the reason. Keep: planning continues ✓ |

## Rules
- Does not run if the task has no description or is approved. A task without a description is not locked, and planning starts when it gets one. ✓
- Runs again when the human answers, ticks the last open checklist item, or rejects the approval. ✓
- A reply in plain text with no outcome counts as a question. ✓
- The checklist never has more than 20 items. ✓
- On approve, acceptance criteria are only filled in if empty. ✓
- A client-fact draft is saved only after the human has reviewed it. ✓
- Until the Planner and a human have both approved, the task cannot be moved and its content cannot be edited. A human can always override. ✓
- Knows which agents and people the board has and what each is responsible for. ?
- Suggests a split when the task needs more than one of them, and only then, because every extra task costs another run. ?
- Each part in a split has a title, a description, its own acceptance criteria, a suggested agent or person, and which part must be done first. The human can change them before saying yes. ?
- Suggests which verifiers the task needs, with the reason, and the human approves it with the plan. ?
- Says when the task needs something nobody on the board is responsible for, such as security. ?
- Never moves the task or changes its title or description itself. ✓

## Allowed actions
- notify_all ✓

## On error
- Server error, server restart, time limit, cost cap or an empty answer: planning is reset, the Planner is unassigned, and the task goes to Human Action with the reason. ✓
- An error after an outcome was saved only adds a note; the outcome stands. ✓
