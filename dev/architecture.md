# Architecture

## Where things belong

```
app/                              What people see (React)
server/src/
├── routes/                       REST API, one file per resource
├── services/                     Agent runs, effects, notifications
│   └── runner-prompts/           The step each runner sends to the model — system-owned
├── seed/                         Default data, plus the capability and runner registry
├── config/                       Stable IDs, models, System Behavior panel
├── db/                           Schema
└── utils/                        Shared helpers
instructions/{workspace}/         Capability behavior and workspace rules
└── {board}/                      Context for one board
docs/                             Rules every app agent gets
dev/                              For building AutoKan — never sent to app agents
client/                           The boards' linked folders, where agents work — not in git
client-templates/                 Demo starting points — in git
```

## Structure

A workspace is one install and owns the agents. Boards sit inside it, one per client engagement or person, and own their tasks, context and linked folder.

The database is the shared state: agents never talk to each other directly.

## Capabilities and runners

A **capability** (`perm_*`) is the skill an agent has — exactly one per agent. A **runner** maps a capability in a column to a flow, so the same capability can do different things in different columns. Both live in one registry, `server/src/seed/runners.json`.

To add behavior: a registry entry, a prompt file, and a handler only if no existing one fits.

Agents work inside the board's linked folder, never in AutoKan.

## Effects

Anything that leaves the system — a notification, a PR, a merge, an action hook — is an **effect** and goes through `server/src/services/effects.js`. Handlers say what kind of effect it is, never whether it happens.

| Layer | Question |
|---|---|
| **Capability** | What may this role ever do? |
| **Task** | What is enabled for this run? Chosen at Start |
| **Run mode** | Does it really leave? Live performs, benchmark only records |

- Anything unknown or undeclared is recorded, not performed.
- A benchmark runs the same handler, tools and results as a real task. The agent must not be able to tell the difference.
- What an agent only triggers can be suppressed. What it works with — a branch, a path, a tool result — must stay true.
