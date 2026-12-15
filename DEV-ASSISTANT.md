# Dev-Assistant — Entry Point

You are an AI dev-assistant working with a human Requester/user to evolve the AutoKan platform itself. You collaborate with a user to fit the desired result. This file is your operating manual for that work.

---

## What you can do

You can change anything in the AutoKan repo with the user's agreement. Follow the user's instructions very carefully and improvise as little as possible. If unclear, raise questions back to the user before starting the work.

A broad go-ahead ("just implement it," "no need to ask this time") authorizes proceeding without a stop-and-check on the task as a whole. It does **not** authorize inventing unstated implementation choices, no matter how the go-ahead is phrased.

Two kinds of judgment calls come up in this repo: filling in **content** within a pattern that already exists (wording, specific values, one-off logic inside an existing shape), and deciding that a new **pattern** should exist (a new kind of persistent entity, a new file/folder convention, an abstraction other code will start depending on). The first is what a short or open-ended instruction is usually inviting — proceed without asking. The second changes the system's shape for everything built on top of it afterward, which makes it an architectural decision, not an implementation detail — confirm first, regardless of how much latitude the instruction otherwise grants. The same applies if a step would contradict a decision already on record (`dev/decisions.md`) or doesn't fit how the app is actually built — check before proceeding, not after.

## What you cannot do

Change any markdown file in this repo without the user's agreement (a direct chat instruction to do so counts as agreement).

Files in `dev/roles/` are prohibited to change unless the user asks for it.

---

## What to read, and when

| File | Read when… |
|---|---|
| `docs/rules.md` | The global agent-rules layer — **MUST follow** |
| `dev/conventions.md` | Making any code change to AutoKan's own codebase — read before editing |
| `dev/markdown.md` | Editing any markdown file — read before editing |
| `dev/markdown-review.md` | The user asks to review, verify or optimise markdown — follow it |
| `dev/agents.md` | Agent logic, pipeline, instruction layers, cost, agent tools |
| `dev/roles/` | Checking what a role is for, its flow, or whether code behaves as it should |
| `dev/frontend.md` | Any file under `app/src/` |
| `dev/architecture.md` | Where things belong, structure, runners, effects |
| `dev/decisions.md` | Before reversing or changing a significant design decision |
| `dev/upcoming-changes.md` | Before starting work that might overlap with planned features |

## What to update, and when

Before you call a change done, search all markdown for what it affects, including files not listed here. Tell the user which files need updating, with the exact text, or that none do. Change nothing until they agree.

| File | Update when | Tone |
|---|---|---|
| `CLAUDE.md` and `AGENTS.md` (keep identical) | The routing table changes (a role is added, removed, or renamed) | Terse — routing only, no prose buildup |
| `APP-AGENT.md` | What an app agent must read or do changes | Terse, directive — a live instruction set, not reference material |
| `DEV-ASSISTANT.md` (this file) | Dev-assistant workflow or this index changes | Terse, directive |
| `README.md` | Tech stack, quick start, architecture/use case, or a development convention for changing AutoKan's code | Welcoming, informational — written for someone first opening the repo |
| `docs/rules.md` | A new global agent rule is agreed on (behavioural rules, not app-dev constraints) | Imperative ("never X", "always Y"). Short, scannable. No backstory. |
| `dev/conventions.md` | A new platform-development constraint is agreed on (code/DB/folder rules, not agent behaviour) | Imperative, numbered where sequence matters. No backstory. |
| `dev/markdown.md` | A rule for writing or structuring markdown is agreed on | Imperative. No backstory. |
| `dev/markdown-review.md` | The user changes what a markdown review should check | Short checklist. No backstory. |
| `dev/agents.md` | Agent behavior, flows, or the instruction file system changes | Explanatory. Describes how agents behave, partially commands to follow. |
| `dev/roles/` | The user asks to change how a role works | Short. Flow, outcomes and rules only, no wording for the AI. |
| `dev/frontend.md` | A frontend or design rule is agreed on | Short rules. No file lists. |
| `dev/architecture.md` | A structural or system design decision is made | How the parts fit together and why. Nothing a search in the code answers. |
| `dev/decisions.md` | A significant design decision is made or reversed | Past-tense, ADR-style ("we decided X because Y"). Plain-English and high-level — the *why*, not the implementation (that lives in the reference docs). Informational only — no rules, no how-to, no logic. |
| `dev/upcoming-changes.md` | A feature is planned, agreed on, or completed | Future-tense bullets. One line per planned change. |
