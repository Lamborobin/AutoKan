# Markdown Rules

**No markdown file names another markdown file** — not files inside `docs/` or `dev/`, and not instruction or board-context files under `instructions/` (any sector). Cross-references create loops and obscure the dependency hierarchy. Refer to content by *concept* ("the document standard in your board context"), never by filename.

**App code and UI text should not name specific `docs/*.md` files either.** Describe the *category* of content ("AI-level rules", "architectural reference", "decisions log") instead of listing filenames — a hardcoded path creates rename-coupling that a future restructure has to chase down across the codebase.

The only legitimate places that name docs files: `CLAUDE.md`, `AGENTS.md`, `APP-AGENT.md`, `DEV-ASSISTANT.md`, `README.md`, `server/src/config/agent.config.json`'s `ai_context.groups`, and `server/src/seed/runners.json`'s `context_docs`. `CLAUDE.md`'s routing table naming `APP-AGENT.md` / `DEV-ASSISTANT.md` / `README.md` is the same sanctioned exception, one level up. These are config/index files that *must* name files to do their job — prose elsewhere never does. `docs/` and `dev/` hold none of that indexing — `docs/` is what the System Behavior panel can expose to an admin, `dev/` never is.

When editing markdown: stay in the file's lane, match its tone, don't restate facts that live elsewhere, add no examples the user didn't ask for, and prefer net-shrink or net-equal diffs over additions. Push back on edits that fail these checks — including ones the user asks for.
