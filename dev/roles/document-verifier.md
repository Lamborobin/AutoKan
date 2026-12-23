# Document Verifier

## Purpose
Checks a finished document against the board's document standard and the task's acceptance criteria.

## Flow
1. A human presses Start on a task in Verifying ✓, or the agent starts by itself when a document or a new version is finished. ✓
2. The agent gets the document saved on the task. Without one, it looks for it in the linked folder. ✓
3. It checks the document, one criterion at a time. ✓
4. It gives the verdict, with every check it made. ✓

## Outcomes
| Outcome | Task goes to |
|---|---|
| Approved | Done ✓, or the next verifier ? |
| Approved, but facts are still marked as missing | Human Action, naming what is missing ✓ |
| Not approved, first and second time | Back to In Progress with the feedback, to the agent that wrote the document, which starts at once. When a person wrote it, it goes back to that person. The new version comes back here and is checked again ✓ |
| Not approved the third time, or nobody can get it back | Human Action, with what is wrong and what was tried ✓ |
| Cannot be completed for any reason, such as a document that is missing, moved, empty or damaged, or no standard to check against | Human Action with the reason ✓ |

## Rules
- Needs a linked folder; without one the task goes to Human Action without an AI call. ✓
- Reads only the linked folder and the board's own instructions. ✓
- Never changes the document. ✓
- Judges only against the standard and the criteria, not taste. ✓
- A document with a failed check is never approved. If the agent approves it anyway, the task goes to Human Action with the failed checks. ✓
- Cannot give a verdict without saying what it checked, or approve a document that cannot be read. The agent is asked once more, then the task goes to Human Action. ✓

## Allowed actions
- notify_all ✓

## On error
- The document is too long to check in one run: Human Action, saying so. ✓
- Stops without an outcome, turn limit, time limit, cost cap or server error: Human Action. ✓
