# Development Conventions

Constraints for anyone (human or AI dev-assistant) changing AutoKan's own code. These are platform-development rules — they are **not** agent behaviour rules.

**Code & architecture**
1. Read the full file before editing — never edit by filename alone.
2. Check for existing utilities (`utils/`, `store/`, `api/`, shared components) before writing a new helper.
3. Match the local pattern: naming, error handling and how data is fetched.
4. Prefer the smallest change: add to an existing file → new file → new folder.
5. If a file is already >600 lines and your change adds 50+ lines, extract first, then add.
6. Feature + its architectural cleanup go in the same commit, not a follow-up.
7. Use capabilities and the runner registry, never hardcoded agent IDs.
8. No legacy or dead code — delete the old path when you supersede it; git history is the archive.
9. Run `npm test` after changing the server, and add a test when an agent's behaviour changes.
10. Log every use of an agent tool on the task, so benchmarks can see it.

**Database**
- `server/src/db/index.js` is `CREATE TABLE` + seeds only — no `ALTER TABLE`/migrations. A schema change requires `npm run db:reset` + restart.

**Folders** — create a new folder only for a genuinely new segment with at least 3 files. First scan for an existing one; if none, ask the purpose and what files will live in it before creating. (System scaffolding like `instructions/{sub}/{proj}/` is exempt.)

**Archive vs delete** — has dependents → archive; no dependents → hard delete.

**Other**
- Before adding any timeout/delay/dedup constant, check whether a shared timing constant already covers it — one knob per concept, not per feature. Ask before introducing a new configurable timeout.
- All UI text and code is written in English.
