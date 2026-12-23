# Code Verifier

## Purpose
Verifies one task at code level after its code is in place, which normally means merged: that the task was done as asked, and that nothing else broke because of it.

## Flow
1. A human presses Start on a task in Verifying, or the agent starts by itself when the code is in place: the PR is merged, the code is pushed straight to the target branch, or the Coder is done in a folder without git. ✓
2. The server checks out the branch the code was merged into, in a separate copy. Without git, the folder is used as it is. ✓
3. The agent gets the requirements, what was changed and the list of tests that belong to the task. The requirements are the task's acceptance criteria together with the rules in the board context. Without a list it finds the tests that cover the change. ✓
4. The server builds the project and runs all its code tests. The agent finds out how from the board context and the project's README, otherwise from what is standard for the kind of project it sees. ✓
5. If something fails, the server runs the same thing on the version before the task was merged, to see whether the task caused it. Without git, the server compares with a copy it saved when the Coder first started the task. What did not exist before the task, such as everything in a new project, counts as caused by the task. ✓
6. The agent goes through the requirements one at a time: does the merged code do what is asked, and does a test prove it? ✓
7. It gives the verdict, with every check it made and the test that proves each requirement. ✓

## Outcomes
| Outcome | Task goes to |
|---|---|
| The project builds, no test fails because of the task, and every criterion is met and proven | Done ✓. When the board has a QA Tester, it waits in Verifying for it ✓. Other verifiers ? |
| A criterion is not met, or its test is missing or proves nothing | Back to In Progress with the feedback, to the agent that wrote the code. When a person wrote it, it goes back to that person. The third time, or when nobody can get it back → Human Action ✓ |
| The task broke the build or a test, its own or another | The same as when a criterion is not met ✓ |
| A test failed before the task too | Does not stop the task. The result says what failed ✓ |
| The build failed before the task too, or it cannot be told whether the task caused a failure | Human Action, saying what failed and whether the task itself is correct ✓ |
| The requirement itself seems wrong, such as when it contradicts another rule or how the project works | Human Action, saying what does not agree ✓ |
| No requirement applies to the project | Human Action, saying which ✓ |
| Cannot be completed for any reason | Human Action with the reason ✓ |

## Rules
- Needs a linked folder; without one the task goes to Human Action without an AI call. ✓
- Optional per board. Without it, a merged task goes to Human Action, where a person checks it. ✓
- Runs whether or not the project has a pipeline. ✓
- Never changes code or tests, and never pushes. ✓
- Judges only whether the task is done as asked and the project still works, never code quality or style. ✓
- Judges the code against the requirements, never how it looks. ✓
- Cannot approve when the build failed, when a test failed because of the task, or when one of its own checks failed. ✓
- Cannot give a verdict without an answer for every requirement, or approve without building a project the Coder has built. The agent is asked once more, then the task goes to Human Action. ✓
- A fault that was there before the task never counts against the task. ✓
- A requirement that does not apply to the project is reported as such and does not stop the task. ✓
- A project without tests is still built and checked against the requirements, and the result says that there are no tests. ✓
- Integration tests use the same test environment as when the code was written. Without one they are reported as not run. ✓
- End-to-end and system tests are not run, and the result says so. ✓
- The result says which branch and commit was tested. ✓
- In Human Action a person can press "Run test again", which starts the check from the beginning. ✓
- The tests may take 30 minutes in total (`max_test_minutes`). The agent's instructions can set a shorter limit. After that everything the test started is stopped, and the task says there is no result. ✓

## Allowed actions
- notify_all ✓

## On error
- The project's dependencies cannot be installed: Human Action with the reason. ✓
- The language or tool is not installed on the machine: Human Action, saying which one. ✓
- The code cannot be checked out: Human Action with the reason. ✓
- Stops without an outcome, turn limit, time limit, cost cap or server error: Human Action, with the test result when there is one. ✓
