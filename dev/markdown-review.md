# Markdown Review

Review the files the user names, or the markdown changed on the branch if they name none. Read everything the same reader is given together with the file, not just the file itself. Report first; change nothing until the user agrees.

Review the two groups separately, dev files first:

- **Dev files** — the repo's entry file, the dev-assistant manual and `dev/`. For building AutoKan, read when needed. They may explain code and why it was built that way.
- **App files** — the app-agent entry file, `docs/`, `instructions/`, runner prompts and seeded texts. For the agents inside the app, sent on every run. Only what that agent needs for its task, nothing about developing AutoKan.

Check each part:

1. **Needed** — would the reader act differently without it? Leave out what they can find in the code themselves.
2. **Correct** — does it match the code and what was decided? If the file is right and the code is wrong, say so instead of changing the file.
3. **Complete** — is anything missing that the reader would have to guess?
4. **Right place** — does it belong in this file, for this reader? Nothing about one client, sector or board outside that board.
5. **Said once** — does the code or another file already say it, or contradict it?
6. **Fewest tokens** — is this the least text that still gives the right behaviour? App files matter most. Remove before rewording, and keep the user's wording.

Report per file: fine as it is, or what to remove, move, correct or add, with the exact text. Don't suggest changes just to have some.
