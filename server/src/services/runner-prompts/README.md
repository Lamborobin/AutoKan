# Runner prompts

The steps each agent is given together with the task. They are part of the runner's mechanics, so they live with the code and can't be edited in the app.

`{name}` is filled in when the agent runs. An unknown name is left as it is, so a typo is easy to spot.

| File | Used for |
|---|---|
| `clarify-first-contact.md` | Planner, first look at the task |
| `clarify-followup.md` | Planner, after an answer |
| `clarify-final-review.md` | Planner, when every checklist item is resolved |
| `implement-in-worktree.md` | Coder |
| `verify-code.md` | Code Verifier |
| `test-in-app.md` | QA Tester |
| `test-with-retry.md` | Regression Test Runner |
| `produce-document.md` | Document Producer |
| `verify-document.md` | Document Verifier |
