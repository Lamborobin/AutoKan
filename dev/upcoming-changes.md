# Upcoming Changes

Planned but not built, in priority order.

## Next

- **2026-12-15 — Fix the code against the role specs.** Take one role spec at a time, read all of it and compare it with the code. Anything that differs is a bug to fix.
- **2026-12-18 — Close the `X-Agent-Id: human` shortcut.** A call can claim to be a person without logging in, and the server can be reached from other machines on the network. It must be closed before anyone else uses the app, before test environments per board, and before any cloud deployment.
- **2026-12-15 — A person as verifier.** A person can verify by commenting and moving the task. Give them the same two choices a verifying agent has, Approve and Send back with feedback, so the feedback reaches the one who did the work and counts as an attempt.
- **2026-12-15 — Start without a person.** A setting per board, off from the start, that starts the work when the Planner is done, with permissions set on the board.
- **2026-12-15 — Remove the Regression Test Runner.** The Coder writes the test for a bug fix and the Code Verifier runs it. Agents that have the role today need another role or are removed, decided by a person.
- **2026-12-15 — Frontend Developer and Backend Developer.** Two ready-made agent templates built on the Coder, each with its own scope. The checklists are written, but no agent reads them yet. Only the specialist that uses a checklist should get it, and a company should be able to edit it under Settings.
- **2026-12-15 — Splitting a task by specialist.** The Planner sees the board's agents and what they are responsible for, and suggests one part per specialist with its own description and criteria. It also suggests which verifiers the task needs. Today the new tasks get only a title.
- **2026-12-07 — Compare old and new agent texts in the benchmark.** The texts were shortened in December 2026 without a real run.
- **2026-12-07 — CI step for the test suite.** Run `npm test` on every PR.
- **2026-12-10 — Check action names on save.** Warn when an action name in an instruction doesn't exist. Typing `__` opens a search box to pick from the list of actions.
- **2026-12-10 — Scoping actions.** Settings for who may use which action, for example per agent or board. Every layer can still ask for any action in text. Waits on: a design.
- **2026-12-07 — A last turn with the result.** The Coder's run ends before it sees the PR the server creates, so "send the link when the PR is created" can't be followed. Waits on: a decision.

## Testing

- **2026-12-15 — What a test task tests.** The Code Verifier tests code: the branch the task was merged into, later also another task's code. Other testers may test something that isn't code, so their task describes what to check and where. If something in the environment is missing, such as a variable, the task goes to Human Action, and the same tests run again once it is fixed.
- **2026-12-15 — Test environment for scripted e2e tests.** The Code Verifier starts an isolated environment (Docker on the user's machine first, cloud later), runs the project's e2e scripts and shuts it down. Until then e2e scripts are skipped and reported as not run.
- **2026-12-15 — Try logging in for the agent.** A small test before anything else is built: open a browser window, let a person log in with Microsoft and MFA, and see that the server can click in it afterwards. Some companies only allow logins from their own computers.
- **2026-12-15 — Test environments per board.** The address is set under Connections and confirmed as a test environment. Each environment has a login choice: None, Person or Test account. Build None and Person first; Person works with any password manager and with MFA. Test account needs a link to the customer's vault and comes when a customer has such an account. Needed before the QA Tester. Waits on: closing the `X-Agent-Id: human` shortcut.
- **2026-12-15 — QA Tester.** A separate agent that uses the app itself, described in its role spec. The server runs the browser and gives the agent simple tools such as open, click, type and take a screenshot, so it works with any AI provider. Start with a URL, which needs no environment of our own; the sandbox is the same test environment as above.
- **2026-12-15 — Privacy Reviewer.** A ready-made agent template built on the Document Verifier. Waits on: its checklist, and a task that can have more than one verifier.
- **2026-12-15 — UX Lead and Security Tester.** Two ready-made agent templates built on the QA Tester. The UX Lead can also suggest new points for its checklist, which a person approves. The Security Tester also needs a tool for API calls, locked to the test environment the same way as the browser. Waits on: a QA Tester that works.
- **2026-12-15 — Read pipeline results.** First the agent reads the pipeline's page in the browser, which works for any service. Later, if it is needed often, the server reads the result directly: running, passed or failed, which version, and a link. Start with GitHub, where the checks on a PR are already read. Waits on: a QA Tester that works without it.

## Later

- **2026-12-15 — Data Analyst and its verifier.** One produces figures and analyses, the other recalculates them from the source. Waits on: a spec.
- **2026-12-15 — Operator and its verifier.** One makes changes in other systems, such as configuration, a migration or registering a case, and the other reads the system afterwards. The riskiest pair, so it comes last. The Cloud Configurator below is an Operator for the cloud.
- **2026-12-15 — PR Reviewer.** A role that reads the code in a PR before it is merged and judges its quality, which no tester does. It approves the PR or sends it back to the agent that wrote the code. Waits on: a spec.
- **2026-12-15 — PRs in Azure DevOps.** Open, merge and follow a PR there. Today only GitHub works.
- **2026-12-15 — Cloud Configurator.** A role that checks that connections, pipelines and keys exist and work, and that a test environment can be reached. The QA Tester hands it errors in the environment, and it sends the task back when they are fixed. It changes only what a person has allowed for that environment; anything else goes to Human Action with a proposal. It never sees the value of a key. Waits on: a spec.
- **2026-12-07 — Cloud mode.** `CLOUD_MODE=true` hides local folders and only allows GitHub. Waits on: closing the `X-Agent-Id: human` shortcut.
- **2026-12-07 — AI provider per agent.** Provider and max tokens set on the agent, with defaults from the runner registry. DeepSeek is the first to add.
- **2026-12-07 — File reading utility.** One read-only helper that turns a file into clean text, starting with PDF, Word, Excel and PowerPoint, then the formats each sector needs.
- **2026-12-07 — More sectors.** In this order: legal, architecture and construction, logistics, real estate, government, HR, education. Each needs an allow-list, starter context and a way to validate the work, designed before building.
- **2026-12-07 — Language picker.** English by default, otherwise the user's choice.
- **2026-12-07 — Copyright notice.** In the README and repo, once the owning company and terms are confirmed. All rights reserved until then.
- **2026-12-07 — Clean v1 release.** A fresh repository without development history and demo data.
