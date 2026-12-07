# Decisions

Why things are the way they are. Information only, no rules. An entry is removed once its reasoning is written down elsewhere.

**2026-12-07 — Behavior is configured in free text instead of settings.** The goal is that the AI interprets it correctly every time, on every layer; a missed instruction is a fault to fix. Code sets the limits for what is possible, which is why agents get ready-made actions to call, not internal functions or endpoints. Benchmarks show which models are good enough for it.

**2026-12-07 — Tests are split by who performs them, not by test type.** Anything a script can run belongs to the Code Test Runner, including scripted e2e. Testing that needs an AI to use the app itself belongs to a separate QA tester. A passing script run only shows that the tests pass, not that they cover the task; that judgment stays with the human.

**2026-09-28 — Runs are capped by cost, not tokens.** Cost is what people reason about. The cap is checked before each call, so a response already paid for is still used.

**2026-09-28 — Thinking is set per agent, next to the model.** The two are chosen together. Planning, coding and verifying think because judgment is the job; producing and testing don't, to save cost.

**2026-09-28 — A timeout must cancel the request, not just stop waiting for it.** The SDK retries timed-out requests, so an abandoned call could keep running and billing in the background. Aborting it is final.

**2026-08-21 — The Planner gets one extra turn for action hooks, not a loop.** It makes a single call, and models are inconsistent at sending an outcome and a hook together. The extra turn only happens when the instructions name a hook it didn't invoke, so a normal run costs the same.

**2026-08-21 — A run that ends without an outcome goes to Human Action.** It used to stop silently, leaving the task stuck. The limit of 30 iterations stayed: lowering it would only cut off legitimate work.

**2026-08-21 — Agents may work in a folder without git, with no undo.** Real projects bring their own version control, and requiring it would block the simple local case. A folder only counts as a repo if it is the repo's own root, because every linked folder sits inside AutoKan's repo.

**2026-08-19 — Starting a task is explicit for every agent except the Planner.** Assigning used to start a run before anyone had reviewed what it could do. Planning is exempt because it is a conversation the human is already in. Permissions are set per task because the same task needs different ones at different stages.

**2026-08-19 — Text an agent reads never decides whether an effect happens.** Enabling effects through acceptance criteria was rejected; they are enabled by a structured list, one effect at a time, so allowing one never unlocks another.

**2026-08-14 — The document verifier finds the board's standard by listing files.** Boards name that file differently, so a fixed name would break some of them.

**2026-08-14 — Board context may choose where documents are saved, within what the code allows.** The write limit is enforced in code, so text can never move a file outside it.
