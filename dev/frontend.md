# Frontend (`app/src/`)

## Where things belong

- `api/` — the only place that calls the server, one export group per resource
- `store/` — Zustand, one slice per domain
- `constants/` — shared IDs and enums
- `components/{feature}/` — one folder per feature, `shared/` for what several features use

## When to split a component

**Extract when** it manages its own state, is used in 2+ places, shrinks the parent by 80+ lines, or is a distinct, named panel.
**Keep inline when** it has no state, is used once and is under 40 lines.

## Audience-appropriate UI

Settings and admin views are used by non-technical people. Never show raw backend output there — translating it is the frontend's job.

## Design

Pick from these; don't invent a new size, radius or shade.

- **Type:** `text-xs` meta and chips · `text-sm` body · `text-base` panel and modal headings · `text-lg` page titles. Emphasis comes from weight, not size.
- **Radius:** `rounded-md` chips · `rounded-lg` buttons, inputs, rows · `rounded-xl` cards, panels, modals · `rounded-full` avatars and pills.
- **Elevation:** flat surfaces use a border and a surface step · `shadow-lg` popovers · `shadow-xl` modals.
- **Accent:** primary action and current selection only, never decoration.
- **Color meaning:** red destructive or failed · amber needs a look · green success · blue information. Priority: only critical (red) and high (orange) have color.
- **Text:** `gray-100`/`200` primary · `gray-300`/`400` secondary · `gray-500` hints · `gray-600` the darkest allowed. Anything clickable is at least `gray-400`.
- **Disabled:** use `gray-600`, not opacity on an already dim color.
- **New controls** must be easy to find: sized and labelled like the buttons already in that view.
- **Motion:** one ambient idea per screen; UI feedback within 300 ms.
- **Focus:** every interactive element keeps its visible focus ring.
- **Create and edit forms** open in a modal.

## Saving

Board and workspace context can auto-save. Capability behavior and system behavior never do — they change how agents act, so saving is always a deliberate click.
