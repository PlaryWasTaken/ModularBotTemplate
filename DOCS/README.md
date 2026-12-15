# Discord Bot Framework — DOCS

Narrative and lifecycle documentation for future agents and developers working on
this framework. Read this index first, then follow the reading order below.

## Purpose of this folder

`DOCS/` explains **how the framework behaves over time** — startup order, lifecycle
events, loading rules, synchronization hazards, and the practical consequences of
each design choice when writing or changing modules. It is the companion you reach
for when a question is really "when does this run, and what is safe to do at that
point?".

It is **not** the authoritative API contract. For that, use the root
[`README.md`](../README.md) — the **module-facing contract**: what a module
author may rely on (manifest shape, initializer signature, manager methods,
command/event shapes, settings and permission conventions). This is the short
document to consult before writing a module. For the complete system
inventory — the `util/` catalog, `types.d.ts` essentials, and the consolidated
still-open issues list — see [07](07-utils-types-and-open-issues.md).

The files here are the narrative/lifecycle companion: they walk through the
sequences, ordering guarantees, and failure modes step by step. When a claim
in `DOCS/` and the code disagree, the code (and `types.d.ts`) win — please fix
the doc.

## Reading order

1. [01 — Startup & lifecycle](01-startup.md) — exact boot sequence, the `AsyncLock`
   scheme, lifecycle events, module-loading lifecycle, the fail-fast policy, and
   the rules for what an initializer may and may not do.
2. [02 — Modules, commands & events](02-modules-commands-events.md) —
   manifests, loaders, command dispatch, and event caching/attachment in depth.
3. [03 — Views](03-views.md) — the interactive view runtime
   (`InteractionView`, `MessageView`, `ViewRouter`, components).
4. [04 — Permissions](04-permissions.md) — resolvers, resolution
   precedence, and the text/slash/settings/help authorization surfaces.
5. [05 — Settings](05-settings.md) — setting definitions, types,
   loading/saving, dependencies, and the `/configurações` editor.
6. [06 — Managers & entities](06-managers-entities.md) — the manager
   layer (`GuildManager`, `UserManager`, `SettingsManager`, `PermissionsManager`,
   `FlagsManager`, `SlashManager`, `SharedClientsManager`) and the `Guild`/`User`
   entity structs they return.
7. [07 — Utils, types & open issues](07-utils-types-and-open-issues.md) — the
   `util/` function catalog, `types.d.ts` essentials, build/script addenda,
   the `/ajuda` inventory, and the consolidated still-open issues list.

## Document index

| Document | Summary |
|---|---|
| [01-startup.md](01-startup.md) | Boot sequence step by step, the `'db'` / `'fullyReady'` `AsyncLock` scheme and initializer deadlock rule, lifecycle events (`dbReady`, `fullyReady`, `startTicks`, `tick`), the module-loading lifecycle, fail-fast policy, and practical authoring rules. |
| [02-modules-commands-events.md](02-modules-commands-events.md) | Manifests, schema contributions, command/event loaders, text and slash dispatch, and slash registration. |
| [03-views.md](03-views.md) | Interactive views and components: lifecycle, timeouts, and routing. |
| [04-permissions.md](04-permissions.md) | Permission namespaces/resolvers, resolution and precedence, and per-surface authorization. |
| [05-settings.md](05-settings.md) | Setting types, persistence flow, dependencies, and the settings editor. |
| [06-managers-entities.md](06-managers-entities.md) | Managers, caches, fetch/create semantics, and the Guild/User entity wrappers. |
| [07-utils-types-and-open-issues.md](07-utils-types-and-open-issues.md) | `util/` function catalog, `types.d.ts` essentials, build/script addenda, `/ajuda` inventory, file inventory, and still-open issues. |

## Working notes

- `index.ts` is the sole entry point; importing anything from it executes bot
  startup. Treat it as observable behavior, not a library.
- All runtime paths are **cwd-relative** (`./modules`, `./defaults/...`, `.env`,
  `logs/`). Run from the repo root in dev, from `dist/` in production.
- Startup is **intentionally fail-fast**: any module-load failure aborts boot.
  See [01-startup.md](01-startup.md) for why, and for the one exception
  (disabled modules are skipped before validation).
