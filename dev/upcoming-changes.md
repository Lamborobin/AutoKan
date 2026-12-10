# Upcoming Changes

Planned but not built, in priority order.

## Next

- **Fix the code against the role specs** — every line marked ? in `dev/roles/` is a bug, fixed once all specs are written. Also remove the old routes that let an outside caller act as the Planner.
- **Compare old and new agent texts in the benchmark** — the texts were shortened in December 2026 without a real run.
- **CI step for the test suite** — run `npm test` on every PR.
- **Rename hooks to actions** — one name, "action", in the code, the UI and the docs.
- **Check action names on save** — warn when an action name in an instruction doesn't exist. Typing `__` opens a search box to pick from the list of actions.
- **Scoping actions** — settings for who may use which action, for example per agent or board. Every layer can still ask for any action in text. Not designed yet.
- **A last turn with the result** — the Coder's run ends before it sees the PR the server creates, so "send the link when the PR is created" can't be followed. Not decided yet.

## Testing

- **What a test task tests** — the Code Test Runner tests code: the task's own branch today, later also another task's code. Other testers may test something that isn't code, so their task describes what to check and where. If something in the environment is missing, such as a variable, the task goes to Human Action, and the same tests run again once it is fixed.
- **Test environment for scripted e2e tests** — the Code Test Runner starts an isolated environment (Docker on the user's machine first, cloud later), runs the project's e2e scripts and shuts it down. Until then e2e scripts are skipped and reported as not run.
- **QA tester** — a separate agent that uses the app itself in the test environment, for what a script can't cover. It first judges whether the task is testable, and hands it to Human Action with what's missing if not. Must not depend on tools specific to one AI provider.
- **Feedback loop for missing tests** — missing unit or integration tests are only reported today. How that goes back to the developer is not designed yet.
- **Auto-run between agents** — a setting per board or install that lets a failed test go straight back to the Coder. Today a person decides.
- **Specialised test runners** — for data after a migration, and for environment and config health.

## Later

- **Cloud mode** — `CLOUD_MODE=true` hides local folders and only allows GitHub. Before any cloud deployment, review the `X-Agent-Id: human` shortcut in the auth middleware, which lets a call claim to be human without login.
- **AI provider per agent** — provider and max tokens set on the agent, with defaults from the runner registry. DeepSeek is the first to add.
- **File reading utility** — one read-only helper that turns a file into clean text, starting with PDF, Word, Excel and PowerPoint, then the formats each sector needs.
- **More sectors** — in this order: legal, architecture and construction, logistics, real estate, government, HR, education. Each needs an allow-list, starter context and a way to validate the work, designed before building.
- **Language picker** — English by default, otherwise the user's choice.
- **Copyright notice** — in the README and repo, once the owning company and terms are confirmed. All rights reserved until then.
- **Clean v1 release** — a fresh repository without development history and demo data.
