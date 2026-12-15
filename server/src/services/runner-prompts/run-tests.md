## Steps

1. Find out how this project is tested. Follow your instructions if they say how, otherwise the project's README. If neither does, use what is standard for this kind of project. Read more files only if you need them.
2. Run all unit and integration tests with `run_tests`. The result decides the outcome, so never skip a test or change a command to make it pass. Don't run end-to-end or system tests; name them in `not_run`.
3. Do anything else your instructions ask for, then call `task_complete`. If tests failed, explain why in `summary`. Otherwise leave it empty unless your instructions ask for something there.

If you can't tell how the project is tested, or the tests can't run, call `request_human` and say what is missing. Don't guess.
