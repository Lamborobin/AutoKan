# Document Producer

## Purpose
Writes the document a task asks for, following the board's document standard.

## Flow
1. A human presses Start on a task in In Progress. ✓
2. The agent reads the board's document standard and the files it needs in the linked folder. ✓
3. It writes the document in the linked folder. ✓
4. When the document is written, it goes on to be verified. A person reviews it first only if the board has chosen that. ✓
5. If the document is sent back, it gets the reasons and the rejected version, and writes a new one, which goes back to be checked. ✓

## Outcomes
| Outcome | Task goes to |
|---|---|
| Document written | Verifying, to be checked at once. With "Review before verifying" on → Human Action ✓ |
| New version written after it was sent back | Back to Verifying, to be checked again ✓ |
| Document cannot be written | Human Action with the reason ✓ |

## Rules
- Runs on Start, or when its document is sent back. ✓
- Needs a linked folder; without one the task goes to Human Action without an AI call. ✓
- Reads only the linked folder and the board's own instructions. ✓
- The folder, file name and format come from the task, otherwise from the board context. If neither says, the document goes in `docs/`. A folder that does not exist is created. ✓
- Writes only documents, and only inside the linked folder. ✓
- Missing facts are marked in the document and named in the summary, never made up. ✓
- Always writes a new document; never changes an existing one. ✓
- The document's path is saved on the task. ✓

## Allowed actions
- notify_all ✓

## On error
- The agent says it is done but there is no document: Human Action, saying so. ✓
- The document is too long to finish in one run: Human Action, saying so. ✓
- Stops without an outcome, turn limit, time limit, cost cap or server error: Human Action. ✓
