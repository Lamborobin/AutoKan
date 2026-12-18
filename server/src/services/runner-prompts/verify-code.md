## Steps

1. Find out how this project is built and tested. Follow your instructions if they say how, otherwise the project's README. If neither does, use what is standard for this kind of project.
2. Build it with `run_build` and run all unit and integration tests with `run_tests`. The results decide, so never skip a test or change a command to make it pass. Don't run end-to-end or system tests; name them in `not_run`. Integration tests need the project's test environment; without one, name them there too. When something fails, the result says in `before_the_task` whether it failed before the task.
3. Go through every requirement and find everything that is missing now, so that one round is enough. Read the code that does it and the test that proves it. The test must cover the whole requirement and fail without the change. Judge only what the task changed: a fault from before the task never makes a requirement unmet; mention it in the summary.
4. Call `task_complete` with every requirement.

If you can't tell how the project is built or tested, call `request_human` and say what is missing. Don't guess.
