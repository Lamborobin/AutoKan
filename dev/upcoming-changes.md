# Upcoming Changes

Planned but not built, in priority order.

## Next

- **Fix the code against the role specs** — take one file in `dev/roles/` at a time, read all of it and compare it with the code. Anything that differs is a bug to fix. Remove the file from this list when it matches.
  - `README.md` — the next agent starting by itself, and the two settings that add a person, "Review before verifying" and "Approve before done", per board and both off. Today every produced document and every passed test waits for a person. Verifiers get another model than the producer in the agent templates. The three-attempt rule for every agent, and no new try when a quota or rate limit is reached. Today the AI library also resends those calls.
  - `planner.md` — also remove the old routes that let an outside caller act as the Planner.
  - `coder.md` — Auto-complete merges the moment the PR is opened, without waiting for the customer's pipeline. Human Action says "PR ready for review" even when the PR could not be opened or the folder has no git. A merged PR is only noticed when someone opens the task, and the approve button moves the task to Verifying without checking the merge. Add to its instruction file: "Write or update tests for what you change, the way the project already does it. A bug fix gets a test that fails without the fix."
  - `code-verifier.md` — called Code Test Runner in the code today, so the role, its instruction file and the benchmark change name too. It verifies the task against its requirements as well as running the tests, and it tests the branch the code was merged into instead of the task's own branch.
  - `document-producer.md`
  - `document-verifier.md` — when the one who wrote the document can't get it back, it goes to another writer on the board today, not to Human Action.
- **A person as verifier** — a person can verify by commenting and moving the task. Give them the same two choices a verifying agent has, Approve and Send back with feedback, so the feedback reaches the one who did the work and counts as an attempt.
- **Start without a person** — a setting per board, off from the start, that starts the work when the Planner is done, with permissions set on the board.
- **Remove the Regression Test Runner** — the Coder writes the test for a bug fix and the Code Verifier runs it. Agents that have the role today need another role or are removed, decided by a person.
- **Frontend Developer and Backend Developer** — two ready-made agent templates built on the Coder, each with its own scope. The checklists are written, in `instructions/sub_default/checklists/`, but no agent reads them yet. Only the specialist that uses a checklist should get it, and a company should be able to edit it under Settings.
- **Splitting a task by specialist** — the Planner sees the board's agents and what they are responsible for, and suggests one part per specialist with its own description and criteria. It also suggests which verifiers the task needs. Today the new tasks get only a title.
- **Compare old and new agent texts in the benchmark** — the texts were shortened in December 2026 without a real run.
- **CI step for the test suite** — run `npm test` on every PR.
- **Check action names on save** — warn when an action name in an instruction doesn't exist. Typing `__` opens a search box to pick from the list of actions.
- **Scoping actions** — settings for who may use which action, for example per agent or board. Every layer can still ask for any action in text. Not designed yet.
- **A last turn with the result** — the Coder's run ends before it sees the PR the server creates, so "send the link when the PR is created" can't be followed. Not decided yet.

## Testing

- **What a test task tests** — the Code Verifier tests code: the branch the task was merged into, later also another task's code. Other testers may test something that isn't code, so their task describes what to check and where. If something in the environment is missing, such as a variable, the task goes to Human Action, and the same tests run again once it is fixed.
- **Test environment for scripted e2e tests** — the Code Verifier starts an isolated environment (Docker on the user's machine first, cloud later), runs the project's e2e scripts and shuts it down. Until then e2e scripts are skipped and reported as not run.
- **Try logging in for the agent** — a small test before anything else is built: open a browser window, let a person log in with Microsoft and MFA, and see that the server can click in it afterwards. Some companies only allow logins from their own computers.
- **Test environments per board** — the address is set under Connections and confirmed as a test environment. Each environment has a login choice: None, Person or Test account. Build None and Person first; Person works with any password manager and with MFA. Test account needs a link to the customer's vault and comes when a customer has such an account. Needed before the QA Tester. Close the `X-Agent-Id: human` shortcut first, otherwise anyone who reaches the server can change the address.
- **QA Tester** — a separate agent that uses the app itself, described in `dev/roles/qa-tester.md`. The server runs the browser and gives the agent simple tools such as open, click, type and take a screenshot, so it works with any AI provider. Start with a URL, which needs no environment of our own; the sandbox is the same test environment as above.
- **Privacy Reviewer** — a ready-made agent template built on the Document Verifier. Needs its checklist and that a task can have more than one verifier.
- **UX Lead and Security Tester** — two ready-made agent templates built on the QA Tester, once it works. The UX Lead can also suggest new points for its checklist, which a person approves. The Security Tester also needs a tool for API calls, locked to the test environment the same way as the browser.
- **Read pipeline results** — after the QA Tester works without it. First the agent reads the pipeline's page in the browser, which works for any service. Later, if it is needed often, the server reads the result directly: running, passed or failed, which version, and a link. Start with GitHub, where the checks on a PR are already read.
- **Specialised test runners** — for data after a migration.

## Later

- **Data Analyst and its verifier** — one produces figures and analyses, the other recalculates them from the source. Needs a spec first.
- **Operator and its verifier** — one makes changes in other systems, such as configuration, a migration or registering a case, and the other reads the system afterwards. The riskiest pair, so it comes last. The Cloud Configurator below is an Operator for the cloud.
- **PR Reviewer** — a role that reads the code in a PR before it is merged and judges its quality, which no tester does. It approves the PR or sends it back to the agent that wrote the code. Needs a spec first.
- **PRs in Azure DevOps** — open, merge and follow a PR there. Today only GitHub works.
- **Cloud Configurator** — a role that checks that connections, pipelines and keys exist and work, and that a test environment can be reached. The QA Tester hands it errors in the environment, and it sends the task back when they are fixed. It changes only what a person has allowed for that environment; anything else goes to Human Action with a proposal. It never sees the value of a key. Needs a spec first.
- **Cloud mode** — `CLOUD_MODE=true` hides local folders and only allows GitHub. Before any cloud deployment, review the `X-Agent-Id: human` shortcut in the auth middleware, which lets a call claim to be human without login.
- **AI provider per agent** — provider and max tokens set on the agent, with defaults from the runner registry. DeepSeek is the first to add.
- **File reading utility** — one read-only helper that turns a file into clean text, starting with PDF, Word, Excel and PowerPoint, then the formats each sector needs.
- **More sectors** — in this order: legal, architecture and construction, logistics, real estate, government, HR, education. Each needs an allow-list, starter context and a way to validate the work, designed before building.
- **Language picker** — English by default, otherwise the user's choice.
- **Copyright notice** — in the README and repo, once the owning company and terms are confirmed. All rights reserved until then.
- **Clean v1 release** — a fresh repository without development history and demo data.
