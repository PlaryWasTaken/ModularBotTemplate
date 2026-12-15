# Working in the Discord bot framework

Start with the root [README.md](README.md) for the map (quick start, scripts,
repo layout, "writing a module in 60 seconds"), then read the relevant
[DOCS/](DOCS/README.md) file in its reading order. Use the implementation and
[types.d.ts](types.d.ts) to confirm the contract at the entry point you are
changing — code wins over docs; fix the doc when they disagree.

| Need | Read |
| --- | --- |
| Overview, quick start, scripts, layout | [README.md](README.md) |
| Startup / lifecycle, locks, fail-fast, initializer rules | [DOCS/01 — Startup & lifecycle](DOCS/01-startup.md) |
| Modules, commands, events, dispatch, slash registration | [DOCS/02 — Modules, commands & events](DOCS/02-modules-commands-events.md) |
| Interactive views (`InteractionView`, `MessageView`, `ViewRouter`, components) | [DOCS/03 — Views](DOCS/03-views.md) |
| Permissions: resolvers, precedence, per-surface authorization | [DOCS/04 — Permissions](DOCS/04-permissions.md) |
| Settings: definitions, types, loading/saving, `/configurações` | [DOCS/05 — Settings](DOCS/05-settings.md) |
| Managers, caches, `Guild`/`User` entities, flags, shared clients | [DOCS/06 — Managers & entities](DOCS/06-managers-entities.md) |
| `util/` catalog, `types.d.ts` essentials, build addenda, still-open issues | [DOCS/07 — Utils, types & open issues](DOCS/07-utils-types-and-open-issues.md) |

## Commands and permissions

- Put module commands in the folder declared by its manifest and default-export a `Command` or `SlashCommand`. Start with the [command loader](handlers/commandHandler.ts) and the owning module's existing commands.
- Declare caller Discord flags for text commands in `Command.permissions`. The [text dispatcher](defaults/events/messageCreate.ts) resolves `Commands.<command.name>` once per invocation, including when the user invokes an alias. Keep that caller gate in the dispatcher. Use `runCommand` when invoking a text command on a member's behalf.
- Keep operation-specific checks with the action. Check bot channel permissions at the action and limit confirmation buttons to the original caller.
- For slash commands, settings, or feature-specific rules, check the [permissions guide](DOCS/04-permissions.md) for the relevant entry point and fallback. Use the [permission manager](classes/managers/PermissionsManager.ts) for resolver registration and rule precedence, and the [`/permissões` implementation](defaults/commands/permissions.ts) for YAML and persistence.

## Where to look

| Task | Start here |
| --- | --- |
| Load a module or contribute a schema | [`handlers/moduleHandler.ts`](handlers/moduleHandler.ts), then the module's `manifest.json` and initializer |
| Handle events or slash interactions | [`handlers/eventHandler.ts`](handlers/eventHandler.ts), [`defaults/events/interactionCreate.ts`](defaults/events/interactionCreate.ts), and [`classes/managers/SlashManager.ts`](classes/managers/SlashManager.ts) |
| Add a guild or member setting | [`settings/Setting.ts`](settings/Setting.ts), [`settings/DefaultTypes/`](settings/DefaultTypes/), and the [`/configurações` editor](defaults/commands/settings.ts) |
| Read or persist guild and profile data | [`classes/managers/GuildManager.ts`](classes/managers/GuildManager.ts), [`classes/managers/UserManager.ts`](classes/managers/UserManager.ts), and [`classes/managers/SettingsManager.ts`](classes/managers/SettingsManager.ts) |
| Add a permission subject | [Built-in resolver implementations](defaults/permissionNamespaces.ts) and [module resolver registration](DOCS/04-permissions.md) |

For a local TypeScript check, run `tsc --noEmit` using the installed project compiler. Read [package.json](package.json) before running build scripts. `build` installs dependencies and clears `dist`. `buildCoolify` runs the same build.
