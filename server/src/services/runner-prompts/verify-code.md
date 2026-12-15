## Steps

1. Find out how this project is built and tested. Follow your instructions if they say how, otherwise the project's README. If neither does, use what is standard for this kind of project.
2. Build it with `run_build` and run all unit and integration tests with `run_tests`. The results decide, so never skip a test or change a command to make it pass. Don't run end-to-end or system tests; name them in `not_run`. Integration tests need the project's test environment; without one, name them there too.
3. Go through the requirements one at a time. Read the code that does it and the test that proves it. A test that would pass without the change proves nothing.
4. Call `task_complete` with every requirement.

If you can't tell how the project is built or tested, call `request_human` and say what is missing. Don't guess.
