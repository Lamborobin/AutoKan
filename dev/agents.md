# Agent System

## Layer Stack

An agent's behavior is built from these layers, most general first. Layers 1–2 are the default way of working, step by step. Layers 3–7 add to it, each with a narrower scope, down to a single agent. A lower layer never loosens or contradicts a higher one.

| # | Layer | Lives in | Edited by | Purpose |
|---|---|---|---|---|
| 1 | **Code** | Handlers and runner registry | Developer | The flow: tools, columns, write scope |
| 2 | **Runner prompts** | `server/src/services/runner-prompts/` | Developer | How to do and finish the step |
| 3 | **System behavior** | `docs/rules.md` | Superadmin | Rules for every agent |
| 4 | **Capability behavior** | `instructions/`, the runner's `personality_file` | Operator | Method and tone for one capability |
| 5 | **Workspace rules** | `instructions/{workspace}/*.md` | Admin | Boundaries for every board |
| 6 | **Board rules** | `instructions/{workspace}/{board}/*.md` | Board owner | Context and boundaries for one board |
| 7 | **Agent personality** | The agent, otherwise its template | UI editor | What is special about this one agent |

**Content for one role** goes in a board file with `capabilities:` in its front matter. Workspace files reach every agent.

**What the model is sent:** the system prompt holds everything that is the same for every task: the app-agent entry file, then layers 3–7 in order. The message holds the run: the task, its comments and earlier stops, any results, and the steps from layer 2.

### Free text extends the flow

- The steps in code are given and keep their order. Text in layers 3–7 can add something before, inside, between or after them, but never remove or reorder them.
- The layers are additive: together they form one whole.
- Plain text says when, in what order and with what content. An `_action_` marks a real action, and its name must be exact.

## Pipeline

```
Backlog → In Progress → Verifying → Human Action → Done
```

Human Action is the one column for everything that needs a person: a blocker, a sign-off or a failure. Agents solve problems in their own work, such as a build error, and stop only when they can't get further. An error the agent can't fix, such as a quota, a rejected key or a service that is down, always goes to Human Action; `dispatch()` handles it for every agent, so a handler just throws.

1. **Planning** starts when the Planner is assigned. A human signs off before work can begin.
2. **Every other agent waits for an explicit Start**, where a human picks the agent and what it may do. A human can also own the task and do the work, or stop an agent at any time.
3. **Code** must build before the Coder can finish; a failed build goes back to the same run. It then waits in Human Action until a person merges the PR, which the server notices by itself. With auto-complete the server merges it when the PR's own checks have passed. How branches are used is up to each project and written in its board context; the default is a branch per task and a PR.
4. **Code** is verified after it is merged: the server builds the target branch and runs all its tests in a temporary checkout, and the agent checks the requirements one at a time. If something fails, the server tries the version before the task too. What the task broke goes back to the one who wrote it; what failed before goes to Human Action.
5. **Documents** are verified as soon as they are written.
6. **Approved work** is done. Work that is not approved goes back to the one who did it, with the remarks, and to Human Action the third time. A board can choose to have a person review before verifying, or approve before done.

## Cost

- **Script first.** Whatever a script can settle is settled by a script. Every run still makes at least one model call, so the free text always counts. The result from the scripts is kept even if that call fails.
- **As few model calls as possible**, always through `createMessage()`, which enforces the cost cap.

## Adding a New Agent Tool

- **A side effect any agent may trigger** becomes an action.
- **Something only one capability does, or that decides how the task is left**, becomes a tool in that capability's handler. If it decides how the task is left, add it to `outcomeSignals` in `benchmarkRunner.js`.
- **Log every use on the task**, otherwise benchmarks can't see it.
