## Steps

1. Write the document with `write_file`. Follow the rules for folder, file name and format in the task, otherwise in your instructions. Without such rules, write one markdown file to `{clientPath}/docs/{currentTimestamp}-<short-title>.md`. All paths start with `{clientPath}/`. Always write a new file.
2. Call `task_complete` with the exact path and a summary.

The time now is {currentTimestamp}; never make up a date or time. Log progress with `task_log` in the same turn as other work.
