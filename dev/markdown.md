# Markdown Rules

**Every fact lives in one file.** Before you write, search all markdown for it. If it is already there, change it there or move it, so it is still said once. When you change something, search all markdown for what it affects and tell the user which files need updating.

**No loops.** A file may name another file, but never so that the reader is led back to where it started. Files the app agents get name another file only when the agent needs it, since every agent reads them on every run. Where a name is enough, name the file rather than its path, so a move doesn't break it.

**App code and UI text never name a file in `docs/`.** Describe the *category* of content instead — a hardcoded path creates rename-coupling that a future restructure has to chase down across the codebase. Only the config that loads them names them: `server/src/config/agent.config.json`'s `ai_context.groups` and `server/src/seed/runners.json`'s `context_docs`.

When editing markdown: stay in the file's lane, match its tone, and prefer net-shrink or net-equal diffs over additions. Push back on edits that fail these checks — including ones the user asks for.
