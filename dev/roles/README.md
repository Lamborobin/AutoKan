# Roles

A reference for each role: what it is for, its steps, and where the task goes.
Each rule has a test. If the code does something else, it is a bug, unless the
user has asked for the change, in which case the spec is updated first.

How a role words its work is set in its instruction file, not here.

## Benchmark
Benchmark is a layer on top of the normal flow, not a different flow.

- One run of the role. Its first outcome is scored; nothing answers, signs off or moves the task after that.
- The task is hidden from the board.
- Effects are recorded, not performed.

A role's spec only has a Benchmark section where it differs from this.
