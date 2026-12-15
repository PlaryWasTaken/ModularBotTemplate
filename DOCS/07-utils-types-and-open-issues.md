# 07 - Utilities, shared types, build details & still-open issues

Reference material migrated here when the root `FRAMEWORK.md` /
`FRAMEWORK_SYSTEMS.md` survey was retired: the `util/` function catalog
(former §12), the `types.d.ts` essentials (former §14), build/script addenda
(former §15), the `/ajuda` inventory detail (former §13), and the consolidated
still-open issues list (former §16, unfixed items only). Lifecycle behavior
lives in [01](01-startup.md)–[06](06-managers-entities.md); the module-facing
quick contract lives in the root [README](../README.md).

> Where this file and the code disagree, the code (and `types.d.ts`) win.

## 1. Utilities catalog — `util/*.ts`

The folder is `util/` (singular); there is no `utils/`. Most utils have **no
call sites outside `modules/`** — they exist for module code. Consumers named
below are framework-internal. Removed legacy: ~~`middlewareController.ts`~~
(`TransformerMiddleware`/`Middleware` + `client.commandMiddleware` — unused
classes, never-populated dispatch array, all deleted), ~~`EmbedMenu.ts`~~
(deleted with its last consumer, the `automod` module, and
`embedMenuAskForString`; `avatarcatalog` migrated to
`MessageView`/`InteractionView` first).

### 1.1 Pure helpers

| File | Exports | Framework consumers / notes |
|---|---|---|
| `arrayRelated.ts` | `arrayChunk(arr, size)`, `chooseRandom(arr)` | `arrayChunk` ← `help.ts`, `arr.ts`. `chooseRandom`: none (returns `undefined` on empty despite the `T` type) |
| `stringRelated.ts` | `generateDecoderForEmbedJSON()` (decoders schema for embed JSON), `tryParseJSON`, `generateIndentation` (box-tree renderer), `genRandomHexId` | `genRandomHexId` ← both Views (viewId). Rest: none |
| `timeConstants.ts` | `Second, Minute, Hour, Day, Year` (ms, `as const`) | `Hour` ← `UserManager`. Rest: none |
| `sleep.ts` | `sleep(ms)` | none (`moduleHandler` defines its own local `sleep`) |
| `regex.ts` | `getUserMentionRegex()`, `getUserIdCaptureRegex()` | none |
| `parsingRelated.ts` | `parseToDatabase(map)` / `parseFromDatabase(arr)` (nested Map ⇄ entry arrays, permissions DB encoding — see [04](04-permissions.md) §5), `stripUserMention(args)` (**pure** — returns a copy, does not mutate), `isolateDuplicates(arr, key?)` | parse fns ← `permissions.ts`, `Guild.ts`. `stripUserMention` ← `titles` (return value assigned) |
| `types.ts` | `InfiniteArray<T>` | `generateIndentation` |

### 1.2 Embed & message helpers

| File | Exports | Notes |
|---|---|---|
| `embedRelated.ts` | `mapObjectStrings(obj, fn)`, `createMapFn(data)` (pupa `{placeholder}` templating), `populateEmbed(embed, data)`, `createSafeEmbed(record)` (field-by-field rebuild, drops unknown fields silently) | No framework consumers — module-facing templating |
| `messageRelated.ts` | `waitForOneMessage({channel, time, filter, errorOnNotCollected})`, `getAllChannelMessages(channel)`, `getChannelMessages(channel, n)` | `waitForOneMessage` timeout: default resolves `undefined`; `errorOnNotCollected=true` rejects `'noMessages'` (the old inverted-reject bug is **fixed**). `getChannelMessages` fetches `min(100, remaining)` and decrements by actual batch size (**fixed**). No framework consumers |
| `settingConditions.ts` | `botCreatorCondition(guild, user)` (hardcoded owner ID gate), `VoidChannel` (stub channel cast — lets resolvers run with no real channel; `send` warns) | None currently pass `VoidChannel`; natural companion to out-of-channel permission checks (see [04](04-permissions.md) §9) |

### 1.3 Permissions machinery (utils side)

- `PermissionCompilation.ts` — types (`OverrideConfig`, `PermissionEntry`,
  `ResolverConfig`, `MetaMap`/`MetaValue`, `ResolverConfigStore`,
  `ActiveResolverIds`, `CompileResult = Permissions`) + `compileOverrides` /
  `decompilePermissions`. Full treatment in [04](04-permissions.md) §2–§4.
  Consumers: `/permissões`, `PermissionsManager` (types), `Permissions` struct (types).
- `permissionCompute.ts` — `permissionComputeProfile(node, user, channel, basePermission?)`:
  the boolean helper for feature policies. `granted→true`, `denied→false`, else
  `!!(basePermission && member.permissions.has(basePermission))` (see
  [04](04-permissions.md) §9.4). No framework-internal call sites.

### 1.4 User extension

- `extendUser.ts` + `util/classes/UserModule.ts` — `extendUser(moduleName, ModuleClass)`
  defines a lazily-instantiated, per-`User`-cached getter on `User.prototype`
  (WeakMap-backed, enumerable+configurable), so modules hang typed sub-objects
  off profiles (`profile.<module>`). `UserModule` is the abstract base
  (`protected readonly user`). Paired with `scripts/generate-user-augments.mjs`
  (§3 below), which generates the `modules/types.d.ts` barrel from each
  module's `declarations.ts`. See [06](06-managers-entities.md) §8.4.
- ~~`util/classes/types.d.ts`~~ — dead stub, **deleted** (nothing imports it; verified absent).

Views (`InteractionView`, `MessageView`, `ViewRouter`) and components
(`PaginatorComponent`, `EmbedCreatorComponent`) are catalogued in
[03](03-views.md), not repeated here.

## 2. Shared types — `types.d.ts` essentials

Mostly ambient-style top-level declarations consumed via
`import {...} from "../../types"`; only `settingDoc` and `ExtendedClientEvents`
are actually `export`ed. The file is the authoritative contract alongside the
implementation — consult it at the entry point you are changing.

| Domain | Types |
|---|---|
| Client | `ExtendedClient` (adds `logger`, `globalLock`, `commands`, all managers — `profileHandler/guildHandler/flags/slashHandler/permissionHandler/settingsHandler/sharedClients` — `modules`, `defaultModels`, `cachedEvents`, typed event overloads). (`typesCollection` was declared-but-never-initialized; now **removed**.) |
| Events | `ExtendedClientEvents` (see [02](02-modules-commands-events.md) §4.3; `startTicks` is now included), `Event<K>`, `DynamicEvent` (escape hatch for arbitrary events) |
| Modules | `RawManifest`, `Manifest` (`+ data`), `Module`, `BaseModuleInterfacer` (open `[key: string]: any` bag — whatever the initializer returns), `mongoseSchemaData` (typo'd name kept; schema accumulator) |
| Commands | `BaseCommandConstructor`, `CommandConstructor`, `SlashCommandConstructor`, `CommandArgs`, `SlashCommandArgs`, `SlashCommandAutoCompleteArgs`, `CommandsMap` |
| Views | `MessageViewUpdate = BaseMessageOptions`, `AnyView = MessageView \| InteractionView` |
| Settings/DB | `settingDoc` (exported; the `module settings` doc), `DbSetting = unknown` (placeholder). The legacy block referencing undefined `GenericOption`/`SettingStructure` is **gone** (verified absent — formerly "still open", now resolved) |
| Permissions | `OverrideNode`, `RecursiveMap<T>`, `PermissionOverrideTree`, `PermissionNode` (resolver signature), `Overwrite<T,U>` |
| Discord helpers | `FuckDiscordJS` / `FuckDiscordJSReallyFuckThem<T>` — `OmitPartialGroupDMChannel` workarounds applied to message/interaction types |

Guild/user document shapes are **not** declared here — they are dynamically
assembled Mongoose schemas; `Guild.data`/`User.data` are `HydratedDocument<any>`.

## 3. Build, scripts & deployment addenda

The script table, hazards, and cross-platform notes live in the root
[README](../README.md#scripts). Details not repeated there:

| File | Addenda |
|---|---|
| `tsconfig.json` | `es2021`, `commonjs`, `strict`, `skipLibCheck`, `outDir ./dist` (output mirrors the repo tree — hence cwd-relative `./modules` lookups work in prod); `typeRoots` includes `modules` (per-module `declarations.ts` augments are global); excludes `justForMeToCopy` |
| `scripts/generate-user-augments.mjs` | Build step: scans `modules/*/declarations.ts`, rewrites `modules/types.d.ts` barrel. Pairs with `extendUser` (§1.4). Not run on the `startDev` path |
| `scripts/clean.mjs` | Cross-platform dir cleaning, whitelisted to `dist` |
| `seedCharacters.mjs` | Standalone one-off seeding script (own Mongoose models, hardcoded guild, large literal dataset → `insertMany`). Not framework runtime |
| `schema.json` | JSON-Schema for `manifest.json`; editor-only, not loaded at runtime |
| `ecosystem.config.js` | PM2 app def: `./dist/index.js` as `bot-template`, cwd `./dist/`, `min_uptime 25s`, `post_update: ['rm /dist -r && npm run build']` |
| `.env` / `.npmrc` / `.gitignore` | `.env`: framework reads `DISCORD_TOKEN`, `MONGODB_SRV`, `DEBUG`; other keys belong to module code. ⚠ `.npmrc` (GitHub Packages scope) **contains a plaintext auth token** — it is listed in `.gitignore`, but the token itself should still be rotated (value not reproduced here). `.gitignore` also ignores the generated `modules/types.d.ts`. Note `.env` itself is **not** in the checked-in `.gitignore` — check `git status` before committing |
| `justForMeToCopy/` | Module templates; excluded from `tsc` and the production copy. Not a framework runtime system (a separate `web/` Nuxt app formerly lived here and was removed). `.junie/plans/` is empty |

Key framework dependencies: `discord.js ^14.26.4`, `mongoose 9.6.1`
(+ `mongoose-autopopulate`), `winston`, `async-lock`, `rxjs` (save queues),
`yaml`, `fuse.js`, `axios`, `dotenv`, `chalk`, `@slime/stopwatch`,
`snowflakify` (ViewRouter), `pupa` (embed templating), `decoders` (embed validation).

## 4. Default commands inventory addenda — `/ajuda`

`/permissões` is documented in [04](04-permissions.md) §10 and `/configurações`
in [05](05-settings.md) §4. `/ajuda` (`defaults/commands/help.ts`) addenda:

- Browsable, permission-filtered help for all modules/commands. One optional
  autocomplete string option `comando`. No `setDefaultMemberPermissions` —
  anyone can invoke; **visibility** is filtered per-user via `canSee(path)`:
  `denied → hidden`; `granted`/`unknown`/`abstained → visible` (paths
  `Help.Module.<name>`, `Help.Commands.<name>`; visibility ≠ execution rights,
  see [04](04-permissions.md) §9.3). A shared subject `Map` is threaded through
  all resolves in one invocation.
- **Direct mode** (option given): value encoded `text:<name>`/`slash:<name>`
  (colon delimiter — safe since Discord command names cannot contain `:`).
  Hidden → ephemeral denial. Detail embed: text → Como usar (`howToUse`),
  aliases, type; slash → `data.toJSON()` localized name/description, options
  rendered recursively including subcommands/groups, localized via discord.js
  `name_localizations`/`description_localizations` (pt-BR/en-US; the file also
  carries the project's **only i18n system** — a 13-key `pt-BR`→`en-US` map
  with `t()` fallback, used for its own UI strings).
- **Browse mode:** modules filtered by `!interfacer.hidden`, having commands,
  and `canSee`. Main embed (using `interfacer.publicName/publicDescription`
  fallbacks) + `moduleSelect` StringSelect inside an invoker-locked
  `InteractionView`. Selecting a module lists its commands (deduped non-alias
  text + slash, each `canSee`-filtered) paginated 24/page (`arrayChunk`) with
  prev/next buttons; selecting a command shows its detail embed + a
  🔒 Permissões button.
- **Permission debug embed:** resolves `Commands.<name>` + `resolveSubjects` +
  `getEndNode`, status-colored (✅ Permitido / ❌ Negado / ❓ Caminho não
  configurado / ⬜ Sem regra), listing active subjects, who allowed/denied,
  inherited meta, and all configured rules.
- **Autocomplete:** Fuse fuzzy match (module-name match scopes candidates to
  that module, gated by `canSee('Help.Module.…')` like the global branch);
  slash candidates filtered by `shouldAppearInHelp` and the command's
  `default_member_permissions` in both branches; max 25 choices; errors swallowed.

All three default commands are `SlashCommand`s with `global: true`. There are
**no default text commands**.

## 5. Still-open issues

Consolidated from the retired survey's bug list — **unfixed items only**
(struck-through/fixed items are omitted; several are recorded as fixed in the
per-topic docs). Accepted-design items are marked as such so nobody "fixes"
them by accident.

1. **Startup deadlock trap** (by design hazard, see [01](01-startup.md) §2.4):
   calling `profileHandler`/`guildHandler.fetchOrCreate` from a module
   initializer hangs boot — managers wait on the `fullyReady` lock, and
   `defaultModels.user/guild` don't exist until after `loadModules` returns.
2. **CWD-relative paths**: `.env`, `logs/`, `./modules`, `./defaults/…` all
   resolve against the process working directory — wrong cwd breaks boot
   confusingly. Run from repo root in dev, `dist/` in prod.
3. **No loader error isolation — accepted design, not a bug**: one bad
   manifest/command/event/initializer aborts startup (fail-fast; sequential
   filesystem order). Modules may depend on each other with no declared
   dependency graph, so continuing on a partial module set would only cascade
   the failure later (see [01](01-startup.md) §5). Disabled modules are skipped
   before validation and do not block boot.
4. **`checkFilledSchema` semantics** (`settings/DefaultTypes/complex.ts`, see
   [05](05-settings.md) §7.1): a required key counts as filled iff its value is
   neither `undefined` nor `null` (`0` counts as filled via an explicit
   clause). `false`, `''`, `[]` also count as filled — the check cannot
   distinguish "deliberately set to false/empty" from "editor returned the
   default". Optional keys never block confirm.
5. **Permissions tie-break comparator** (`PermissionsManager`; see
   [04](04-permissions.md) §7.3, §12.1): returns `1` for same-effect pairs at
   equal specificity+weight (inconsistent comparator; the winner's effect is
   usually still right, but don't depend on `matches[0]` identity or raw
   match order).
6. **`compileOverrides` config-only `activeIds` gap** (see
   [04](04-permissions.md) §4.1, §12.2): subjects with only `weight`/`meta`
   (empty allow+deny) are omitted from the compiler return value's
   `activeIds`, and `/permissões setar`'s success count undercounts them. The
   rebuilt `Permissions` at runtime re-derives `activeIds` as tree ∪
   config-keys, so persisted config-only subjects **do** evaluate after
   save/reload — only direct consumers of the compiler's return value (and the
   reply count) see the gap.
7. **Command constructors ignore `disabled` / `appearsInHelp`** (verified in
   both `classes/structs/Command.ts` and `SlashCommand.ts`; see
   [02](02-modules-commands-events.md) §2.3): both fields are declared on the
   constructor types and used by `shouldAppearInHelp`, but neither constructor
   assigns them from its params object. Passing them has no effect — assign
   after construction (`cmd.disabled = true`) if you need them. Disabled
   commands are loaded and still dispatch-checked later.
8. **`ObjectFlags.has()` asymmetry — intentional, do not "fix"`** (see
   [06](06-managers-entities.md) §6.1): `hasFlag()` checks only the persisted
   per-object Map, so a flag with a registered default returns
   `hasFlag() === false` until explicitly set, while `getFlag()` returns the
   default. The defaults mechanism exists largely for this pattern (e.g.
   `calltimecounter` uses `has()` as "has this profile ever been stamped");
   making `has()` include defaults would break it. Migrate callers first.
9. **`SettingsManager.setSetting` in-memory value** (now JSDoc-documented in
    `classes/managers/SettingsManager.ts`): on success the in-memory `value`
    holds the DB-encoded form for complex types (e.g. a raw id string) until
    the entity reloads and `parse` runs again. Callers must not assume
    `value` matches the runtime shape right after a write.
10. **`.npmrc` plaintext token** (§3 above): gitignored ≠ rotated. Rotate it.

Resolved since the old survey (do not re-open): view lifecycle-event name
collision — the host-message-deletion lifecycle event was renamed from
`"delete"` to `"deleted"` (payload = deleted `Message`, emitted before
`"end"` on message deletion; see [03](03-views.md) §3), because `"delete"` is
the button-customId namespace (`delete-<index>` handlers receive a
`ButtonInteraction` and must not be used for lifecycle handling) — guild
settings falsy-restore bug, async `condition` never blocking, `option.ts` stub
(implemented as the `option` meta-setting), `string.ts` timeout hang,
`waitForOneMessage`
inverted reject, `ViewRouter.pop()` rendering, paginator/embed-creator bugs,
`UserManager` cache/delete/`findByKV` issues, default-module alias drop,
`ObjectFlags.delete()` not saving, `Module.initFunc`/`RawManifest` type
mismatches, `typesCollection`/`startTicks` typing, `/permissões avaliar`
abstained label (now neutral — "Sem regra correspondente"), stale
`TimeNamespace` comments, `new Promise(async …)` manager anti-pattern,
guild custom-save 3rd-arg signature, and the legacy `types.d.ts` block /
`util/classes/types.d.ts` stub (both deleted).

## Appendix — file inventory (outside `modules/`)

`index.ts` · `types.d.ts` · `README.md` · `AGENTS.md` · `package.json` ·
`tsconfig.json` · `schema.json` · `ecosystem.config.js` · `seedCharacters.mjs` ·
`.env` · `.npmrc` · `.gitignore` · `DOCS/{README,01-startup,02-modules-commands-events,03-views,04-permissions,05-settings,06-managers-entities,07-utils-types-and-open-issues}.md` ·
`handlers/{moduleHandler,commandHandler,eventHandler}.ts` ·
`classes/managers/{GuildManager,UserManager,SettingsManager,PermissionsManager,FlagsManager,SlashManager,SharedClientsManager}.ts` ·
`classes/structs/{Guild,User,Permissions,ObjectFlags,Command,SlashCommand}.ts` ·
`defaults/permissionNamespaces.ts` · `defaults/events/{interactionCreate,messageCreate,guildMemberUpdate,voiceStateUpdate}.ts` ·
`defaults/commands/{help,permissions,settings}.ts` ·
`settings/Setting.ts` · `settings/DefaultTypes/{boolean,number,string,stringModal,select,dynamicSelect,option,role,member,channel,arr,embed,complex}.ts` ·
`util/{arrayRelated,stringRelated,timeConstants,sleep,regex,parsingRelated,types,embedRelated,messageRelated,settingConditions,PermissionCompilation,permissionCompute,extendUser,InteractionView,MessageView,ViewRouter}.ts` ·
`util/classes/UserModule.ts` · `util/components/{PaginatorComponent,EmbedCreatorComponent}.ts` ·
`scripts/{generate-user-augments,clean}.mjs` · `package-lock.json` (generated lockfile, no runtime logic)
