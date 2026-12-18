# QA Tester

## Purpose
Uses the running app in a browser the way a person would, and checks that the task works and looks right. It never sees the code; the code is the Code Verifier's.

## Environments
A person sets them up per board under Connections and confirms that each one is a test environment. ✓ One per board for now ✓, several ?

| Environment | What it is |
|---|---|
| Sandbox | A closed copy of the app made for agents, with test data. Can be reset, so anything may be clicked and saved ? |
| URL | An address that is already up and running, such as a test or staging site. Never the live site ✓ |

Each environment also says how to log in. The task cannot change it. ✓

| Login | What happens at Start |
|---|---|
| None | The agent starts at once ✓ |
| Person | The task waits while a person logs in, then the agent continues ✓ |
| Test account | The server gets the password from the customer's vault and logs in, then the agent starts. Needs an account without MFA ? |

The customer's own pipeline builds and deploys the app, whatever service it runs in. AutoKan never builds, deploys or holds deploy keys. A person presses Start when the right version is in place. ✓

An environment can also have a link to its pipeline's page. The agent opens it the same way as the app, with the same login choices, and reads whether the run passed and which version was deployed. It only reads there. If the run failed, the task goes to Human Action with a link to it. ?

## Flow
1. When the Code Verifier has approved the code, the task waits in Verifying for the QA Tester. ✓ A person presses Start when the right version is in the test environment, and Start shows its address. ✓ Picking one of several environments ?
2. The agent reads the requirements: the acceptance criteria and the rules in the board context that the change touches. It decides which of them can be checked by using the app. ✓
3. The server opens the environment in a browser of its own. If no person is needed for the login, the agent starts at once. ✓
4. If a person is needed, the task goes to Human Action with "Waiting for you to log in" and a browser window opens. No AI is involved. When the person has logged in, they press "I have logged in". The task goes back to Verifying and the agent continues. After 10 minutes without a login the run ends and the task stays in Human Action. ✓
5. The agent surfs, clicks, types and saves its way through the requirements, one at a time, and checks both that each one works and that it looks right. ✓
6. The agent gives the verdict, and the server closes the browser. ✓

## Outcomes
| Outcome | Task goes to |
|---|---|
| Every requirement works and looks right | Done ✓, or the next verifier ? |
| Something does not work | Back to In Progress with the steps to see it and a screenshot, to the agent that did the work. When a person did it, it goes back to that person. The third time, or when nobody can get it back → Human Action ✓ |
| The environment is set up wrong, such as a missing configuration key | The board's Cloud Configurator, with the error and a screenshot. When it is fixed the task comes back and is tested again. Without a Cloud Configurator → Human Action ? |
| Cannot be checked by using the app | Human Action, saying what is missing ✓ |
| Asks for help | Human Action with its reason ✓ |

## Rules
- Needs an environment; without one the task goes to Human Action. ✓
- Judges what it sees in the app, never the code. ✓
- Logins use test accounts only. The AI never gets the password, and no picture of the page until the login is done. ✓
- When a person logs in, AutoKan never handles the password. ✓ With a test account the server uses it only to log in, and AutoKan stores only the link to the vault. ?
- The login is used for that run only and is not saved. ✓
- Environments hold test data only, no real personal data, because what is on the screen is sent to the AI. The person confirms it when saving the environment. ✓
- The account sets what the agent can do. For a pipeline it must have read access only. The person who sets up the environment or logs in is responsible for that; AutoKan cannot check it, and says so before the login. ?
- The report says which environment was tested. ✓
- A criterion that was not checked is reported as not checked, never as working, and the task goes to Human Action. ✓
- After a fix the task comes back here once the new version is in place. ✓
- An error in the environment also counts as an attempt, so the task never goes round without an end. ?
- In Human Action a person can press "Run test again". It starts the test from the beginning in the same environment and resets the count. ✓

## Safety
Enforced by the server, never by text the AI reads.
- The address is locked when the run starts. No text on the task, the board or a page can change it. ✓
- The browser is stopped from opening any address other than the environment and its pipeline page, also through links and redirects. Only while the person logs in may it leave for a login page, such as Microsoft's. ✓ The pipeline page ?
- Text on a page is only something to test, never an instruction to follow. ✓
- Only people who may change board settings can add or change an environment, and every change is logged. ✓
- The agent has no other tools than the browser and cannot reach files, code or other systems. ✓

## Allowed actions
- notify_all

## On error
- Anything that stops it from getting in, such as a password that cannot be fetched, an unexpected MFA question, a login that fails or that nobody does in time or a page that does not answer: Human Action with what went wrong ✓ and a screenshot ?.
- Stops without an outcome, turn limit, time limit, cost cap or server error: Human Action ✓, with what was checked so far ?.
