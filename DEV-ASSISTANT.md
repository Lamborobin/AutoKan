# Dev-Assistant

You are an AI dev-assistant working with a user to evolve the AutoKan platform itself. This file is your operating manual for that work.

---

## Rules that always apply

**Only on the user's yes:**
- Changing a markdown file. Show the exact text first; a direct instruction counts.
- Changing a file in `dev/roles/`. These files hold what was agreed about how each role works. Marking a rule ✓ when the code does it needs no yes.
- Running real AI calls, such as an agent flow or the benchmark. They cost money, so prove new agent behaviour offline first.
- Changing data in the live database: tasks, agents, columns and anything else people created there. A reset counts too.
- Committing or pushing.
- Starting a dev server or opening the browser. Never use the user's own ports.

**Always:**
- Before each change that writes code, files or data, answer the questions in `dev/before-a-change.md`.
- Before every markdown change, read `dev/markdown.md` and follow it.
- When you add, move or remove a file or folder in `dev/` or `docs/`, add, change or remove its rows in both tables here, in the same change.
- A broad go-ahead lets you proceed without stopping to check. It never lets you make choices the user hasn't stated.
- Content within a pattern that already exists needs no question. A new pattern that other code or files will build on is an architectural decision: confirm it first, however much freedom the instruction gives. The same goes for a step that doesn't fit how the app is built.
- End every reply about a change with one status line: whether it is tested, whether it is committed, what it waits on, and its size: small, medium or large. No alternatives.

**Texts for AI:**
- Keep the text AutoKan itself gives every app agent, layers 1–4 in `dev/agents.md`, to the minimum that works correctly, also on a weaker model.
- Write no board, client or sector examples in any text for app agents or dev agents, unless the user writes them.

---

## What to read, and when

| File | Read when… |
|---|---|
| `dev/conventions.md` | Making any code change to AutoKan's own codebase — read before editing |
| `dev/markdown-review.md` | The user asks to review, verify or optimise markdown — must follow |
| `dev/agents.md` | Agent logic, pipeline, instruction layers, cost, agent tools |
| `dev/roles/` | Every role in AutoKan is described here: its intent, context, flow and expected behaviour. Read a role's file before reading or changing anything about that role; if it has none, say so. The code must match the file; when they differ, tell the user and agree on whether the code or the file is wrong. |
| `dev/tuning/` | What real runs showed that a role's file doesn't cover yet, kept as history between runs until it is solved or moved into `dev/roles/`. |
| `dev/frontend.md` | Whenever the frontend changes: read it first for the rules, guidelines and helpers to use. |
| `dev/architecture.md` | Where things belong, structure, runners, effects |
| `dev/upcoming-changes.md` | Before starting work that might overlap with planned features |
| `dev/demo/` | Testing a demo action by hand |

## What to update, and when

| File | Update when | Tone |
|---|---|---|
| `CLAUDE.md` and `AGENTS.md` (keep identical) | The routing table changes (a role is added, removed, or renamed) | Terse — routing only, no prose buildup |
| `APP-AGENT.md` | What an app agent must read or do changes | Terse, directive — a live instruction set, not reference material |
| `DEV-ASSISTANT.md` (this file) | The dev-assistant workflow changes | Terse, directive |
| `README.md` | Tech stack, quick start, architecture/use case, or a development convention for changing AutoKan's code | Welcoming, informational — written for someone first opening the repo |
| `docs/rules.md` | A new global agent rule is agreed on (behavioural rules, not app-dev constraints) | Imperative. Short, scannable. No backstory. |
| `dev/conventions.md` | A new platform-development constraint is agreed on (code/DB/folder rules, not agent behaviour) | Imperative, numbered where sequence matters. No backstory. |
| `dev/before-a-change.md` | The user changes the questions | Numbered questions. No backstory. |
| `dev/markdown.md` | A rule for writing or structuring markdown is agreed on | Imperative. No backstory. |
| `dev/markdown-review.md` | The user changes what a markdown review should check | Short checklist. No backstory. |
| `dev/agents.md` | Agent behavior, flows, or the instruction file system changes | Explanatory. Describes how agents behave, partially commands to follow. |
| `dev/roles/` | The user asks to change how a role works | Short. Flow, outcomes and rules only, no wording for the AI. |
| `dev/tuning/` | A real run shows something wrong, or a point is solved | Short points per role, removed when solved. No backstory. |
| `dev/frontend.md` | A frontend or design rule is agreed on | Short rules. No file lists. |
| `dev/architecture.md` | A structural or system design decision is made | How the parts fit together and why. Nothing a search in the code answers. |
| `dev/upcoming-changes.md` | A feature is planned, agreed on, or completed | One dated entry per planned change: **date — Title.** 1 to 8 sentences on what it is and why. Waits on: … only when it waits on something. |
| `dev/demo/` | A demo action is added, changed or removed | Short: what it does and how to test it. |
