# 02 — Modules, Commands & Events lifecycle

How a module gets from a folder on disk to a running command/event handler.
Verified against `handlers/moduleHandler.ts`, `handlers/commandHandler.ts`,
`handlers/eventHandler.ts`, `classes/structs/Command.ts`,
`classes/structs/SlashCommand.ts`, `classes/managers/SlashManager.ts`,
`defaults/events/messageCreate.ts`, `defaults/events/interactionCreate.ts`,
`defaults/events/guildMemberUpdate.ts`, `defaults/events/voiceStateUpdate.ts`,
`schema.json`, `types.d.ts`, and `index.ts` (event attachment). Where older
survey notes disagree with the current code, this doc follows the code and
flags it inline.

| File | Role |
|---|---|
| `handlers/moduleHandler.ts` | Discovers modules, validates manifests, runs inits, merges commands, caches events, loads the synthetic `Default` module, registers global slash commands |
| `handlers/commandHandler.ts` | Recursively loads command files for one module (or `Default`) |
| `handlers/eventHandler.ts` | Recursively loads event files for one module (or `Default`), caches them |
| `classes/structs/Command.ts` / `SlashCommand.ts` | The two command structs a command file default-exports |
| `classes/managers/SlashManager.ts` | `registerGlobalCommands()` / `registerCommandForGuild()` |
| `defaults/events/messageCreate.ts` | Text-command dispatch (`k!` prefix) + exported `runCommand()` |
| `defaults/events/interactionCreate.ts` | Slash + autocomplete dispatch |
| `defaults/events/guildMemberUpdate.ts` | Adapter emitting `roleAdded`/`roleRemoved`/`newBoosterMember` |
| `defaults/events/voiceStateUpdate.ts` | Adapter emitting voice-transition events |

---

## 1. Module lifecycle, end to end

### 1.1 Discovery

`loadModules(logger, client)` (`handlers/moduleHandler.ts`):

1. `fs.readdirSync('./modules')` — **cwd-relative**, top-level entries only.
   Each entry is treated as a module folder; there is no recursion into
   nested module directories and no dependency graph between modules.
2. Per folder: `fs.readdirSync(folderPath)`, and only a file named exactly
   `manifest.json` at the folder root triggers loading. Folders without one
   are silently ignored (except for the "Found N files" log line).
3. Loading is **fully sequential** in raw `readdirSync` order and
   **fail-fast by design**: any throw anywhere (bad manifest, missing file,
   broken schema/init import, failing initializer, broken command/event
   file) propagates out of `loadModules`, is caught in `index.ts`, logged at
   `crit`, and the process exits (`process.exit(1)`). There is deliberately
   no per-module error isolation — modules may depend on each other's
   interfacers, resolvers, or DB fields, and booting with a half-loaded set
   would only move the failure later, harder to diagnose. The one exception
   is a `disabled` module, skipped before validation (§1.2).

### 1.2 `manifest.json` — fields and validation order

`schema.json` is the editor JSON-Schema mirror; the loader enforces at
runtime. In `types.d.ts`, `RawManifest` + `Manifest`:

| Field | Required by loader | Notes |
|---|---|---|
| `name` | ✅ | Key used everywhere: `client.modules`, schema nesting, permission paths, `moduleData` doc lookup. **Need not equal the folder name.** |
| `description` | ✅ | Stored on the `Module` record (help UI). |
| `version` | ✅ | Stored on the `Module` record. |
| `color` | ✅ | Hex string; colors the module's child logger (§1.6). |
| `initFile` | ✅ | File name inside the module folder, e.g. `index.ts`. Base name is taken via `split('.')[0]` — keep it simple, no extra dots. |
| `schemaDataFile` | optional | e.g. `schemas.ts`; contribution shape in §1.3. |
| `eventsFolder` | optional | Feature gate: if absent, no events are loaded for this module. If present but the folder doesn't exist, `readdir` throws and boot aborts. |
| `commandsFolder` | optional | Feature gate: if absent, `module.commands` stays `undefined`. |
| `disabled` | optional | `true` → module skipped entirely. |

`eventsFolder`/`commandsFolder` are typed **required** in `RawManifest`, but
the loader treats them as optional feature gates (the old "at least one of
them" check is commented out in `moduleHandler.ts`). A module with neither
folder is legal — it just contributes an init side-effects only (e.g.
registering permission resolvers or flags).

**Validation order is load-bearing** (per manifest, in this exact order):

1. Parse JSON.
2. **`disabled` check first** — `logger.notice('Skipping disabled module …')`
   and `continue`. A disabled module with a malformed/missing-fields
   manifest therefore cannot block boot.
3. Required-field throws, in order: `name` → `description` → `version` →
   `color` → `initFile`, each `throw new Error('No <field> found in
   manifest.json in <folder>')`.
4. `schemaDataFile` resolution (§1.3), if set.
5. `initFile` resolution to an absolute path (`.js`/`.ts` existence check,
   error message says `Init file … does not exist in <folder>` — the same
   wording is (mis)used for the schema file check).
6. `loadModule(...)` (§1.4).

### 1.3 `schemaDataFile` contribution shape

If `schemaDataFile` is set, the loader (in `loadModules`, before `loadModule`):

1. Splits off the extension (`split('.')[0]`), lists `./modules/<folder>/`,
   and requires `<base>.js` **or** `<base>.ts` to exist. If `.ts` exists it
   wins (the `.ts` assignment runs second); the chosen name is written back
   into `rawManifest.schemaDataFile`.
2. Dynamically imports it: ``import(`../modules/${folder}/${schemaDataFile}`)``
   (path relative to `handlers/moduleHandler.ts`).
3. Reads the named exports `user` and/or `guild` and nests each **under the
   manifest name** in the schema accumulators:
   `userObj[rawManifest.name] = imports.user`,
   `guildObj[rawManifest.name] = imports.guild`.
   (Step 2 of the flow in §1.2 order re-assigns the same keys from
   `manifest.data.user/guild` afterwards — `partialManifest.data = imports`
   — which is the same assignment twice; harmless.)
4. `Manifest.data` is that whole imports object: `{ user?, guild? }`.

Base shapes the contributions nest into (defined in `loadModules`):

- **Guild doc**: `{ id: String (required), settings: Map, flags: Map,
  permissionsOverrides: Array, permissionsResolverConfigs: Array }`
- **User doc**: `{ id: String (required), guildId: String (required),
  settings: Map, flags: Map }`

Each contribution value is a Mongoose `Schema` or a schema-definition object
(`Manifest.data.user?: Schema | mongoseSchemaData`). At runtime the module's
data lives at **`profile.data[<ModuleName>]`** / **`guild.data[<ModuleName>]`**
(field name = manifest `name`, case-sensitive). `loadModules` returns
`{ userData, guildData, modules }`; `index.ts` builds the two Mongoose
schemas from them, applies `mongoose-autopopulate`, registers the `user` /
`guild` models, and sets `client.defaultModels = { user, guild, setting }`
**after** all initializers have run (see the deadlock rule in §1.4).

### 1.4 `loadModule` — the init contract

`loadModule(manifest, logger, client, commands, modules)`:

1. `const init = require(manifest.initFile)` — **plain `require`, not
   `.default`**. The init file must therefore export the function itself via
   CommonJS (`module.exports = async (client, moduleData, logger) => {…}`,
   which is what every module under `modules/` does). An ESM
   `export default` would make `init` an object and the call throw.
2. `modulePath = path.dirname(manifest.initFile)` — dir of the resolved init
   file; later used as `${module.path}/${commandsFolder}` /
   `${module.path}/${eventsFolder}` by the sub-loaders.
3. `moduleLogger = logger.child({ service: manifest.name, hexColor: manifest.color })`
   — this is where the manifest `color` ends up: the module's service name
   and console color (§1.6).
4. **`moduleData` doc**: `client.defaultModels.setting.findOne({ module:
   manifest.name })` (the `settingData` model — one doc per module name,
   `{ module, settings: Map, data: Mixed }`; not to be confused with user
   settings). If missing, a new doc is created and saved
   (`settings: new Map()`, `data: {}`) and the creation is logged. If
   `moduleData.data` is falsy it is reset to `{}` before init runs.
   `defaultModels.setting` is installed in `index.ts` *before* `loadModules`
   runs, precisely so this works during init.
5. `await init(client, moduleData, moduleLogger).then(({ interfacer, settings, userSettings }) => …)`
   — the destructure is the contract:
   - `interfacer` missing/falsy → an empty `BaseModuleInterfacer` instance is
     substituted (an open `[key: string]: any` bag).
   - `settings` / `userSettings` → stored on the `Module` record as
     `settings ?? []` / `userSettings ?? []` (guild/user `Setting` prototypes,
     cloned per entity by the managers later — see the settings docs).
   - `types.d.ts` does declare this correctly:
     `initFunc: (client, moduleData: settingDoc, moduleLogger) => Promise<{ interfacer, settings, userSettings }>`.
     ⚠ (An older survey claimed the declared type was `Promise<BaseModuleInterfacer>` — that no longer matches `types.d.ts`.)
   - The `.then` callback is **not** returned/awaited beyond the `init(...)`
     promise chain itself — in practice the whole `loadModule` awaits init
     and everything inside the callback (events, commands) runs before the
     next module loads.
6. Inside the callback, a `Module` record is built (§1.5), then:
   - if `manifest.eventsFolder`: `client.cachedEvents.set(module.name, await eventHandler(client, module))` — events are **cached, not attached** (§4).
   - if `manifest.commandsFolder`: `module.commands = await commandHandler(client, module)`, then every entry is merged into the global collections:
     text by collection key (`command[0]` — name or alias), slash by
     `command[1].data.name` (note the asymmetry; harmless because slash
     collection keys *are* `data.name`, see §2).
   - `modules.set(manifest.name, module)`, log `Module <name> loaded`.

> ⚠ **Deadlock rule:** initializers run during startup, before
> `defaultModels.user/guild` exist and while the `fullyReady` lock is held.
> Calling `client.profileHandler.fetchOrCreate(...)` or
> `client.guildHandler.fetchOrCreate(...)` from an initializer waits on the
> `fullyReady` lock whose holder is waiting for loading to finish → startup
> deadlocks. Modules that need post-ready work acquire the lock themselves:
> `client.globalLock.acquire('fullyReady', async () => { … })` (pattern used
> by several modules). Registering resolvers/flags, creating the interfacer,
> and reading the `moduleData` doc are fine during init.

### 1.5 The `Module` record

```ts
interface Module {           // types.d.ts
  name: string;              // manifest.name
  path: string;              // dirname(initFile), absolute-resolved
  description: string; version: string; color: string;
  logger: winston.Logger;    // child of root: service=name, hexColor=color
  initFunc: (client, moduleData, moduleLogger) => Promise<{interfacer, settings, userSettings}>;
  data: Manifest;            // the whole manifest, incl. data = schemaDataFile imports
  commands?: CommandsMap;    // undefined until/unless commandsFolder loads
  interfacer: BaseModuleInterfacer;
  settings: Setting<unknown>[];      // guild setting prototypes
  userSettings: Setting<unknown>[];  // user setting prototypes
}
```

Stored in `client.modules: Collection<string, Module>` keyed by
`manifest.name`. The `interfacer` on this record is the object handed to
every command handler of that module at dispatch time (§3).

### 1.6 Logger coloring

- Root logger → per-module: `logger.child({ service: manifest.name, hexColor: manifest.color })`.
- Command loader: `module.logger.child({ service: 'Command Loader', hexColor: '#CCAAFF' })`
  (used for loader log lines; command instances themselves are stamped with
  `module.logger` — see §2.1, including a misleading parameter name).
- Event loader: same pattern, `{ service: 'Event Loader', hexColor: '#CCAAFF' }`.

### 1.7 The synthetic `Default` module

After all real modules load, `loadModules` builds a `Module` record by hand
and runs it through the **same** `eventHandler`/`commandHandler` paths:

- `name: 'Default'`, `path: 'default'` (a literal string — the handlers
  special-case `module.name === 'Default'` and use `./defaults/commands` /
  `./defaults/events` instead of `${module.path}/…`),
  `description: 'Default module'`, `version: '1.0.0'`, `color: '#5000FF'`,
  child logger `{ service: 'Default', hexColor: '#5000FF' }`.
- `data` is a manifest-shaped object: `initFile: 'init.js'` (never loaded),
  `commandsFolder: 'commands'`, `eventsFolder: 'events'`, and
  `data: { user: new Schema(), guild: new Schema() }` (empty contributions —
  Default contributes no schema fields).
- `initFunc` is a stub returning `{ interfacer, settings: [], userSettings: [] }`
  and is **never invoked** — `loadModule` is not called for Default. Its
  events are cached and its commands loaded directly:
  `client.cachedEvents.set('Default', await eventHandler(client, defaultModule))`,
  `defaultModule.commands = await commandHandler(client, defaultModule)`.
- **Merge into the global collections — alias preservation:**
  both text and slash merge by their **collection key**:
  `commands.text.set(command[0], command[1])` and
  `commands.slash.set(command[0], command[1])` iterating the
  `defaultModule.commands` collections. Because the text collection contains
  one entry per name *and* per alias (all pointing at the same instance,
  §2.2), iterating its entries preserves Default's aliases in
  `client.commands.text`.
  ⚠ This fixes the old behavior ("Default text commands merge by canonical name only — their aliases are dropped"): the Default merge previously used `command.name`, and now uses
  the collection key exactly like the real-module merge does for text.
  (In practice Default currently ships only slash commands — `help`,
  `permissions`, `settings` — but the alias path is now correct if a default
  text command is ever added.)
- Order matters: Default loads **last**, so on a key collision a Default
  command overwrites a module command in the global collections (and the
  merge itself is a plain `.set` — the duplicate *warning* lives in
  `commandHandler`, §2.2; the cross-module/global merge in `moduleHandler`
  does not warn).
- `client.modules.set('Default', defaultModule)`, then
  `await client.slashHandler.registerGlobalCommands()` (§2.4).
- Finally, `client.once('startTicks', …)` is registered here: after a 5s
  sleep it emits `tick`, then repeats every 90s forever (§4.3).

Also note: `client.commands = commands` and `client.modules = modules` are
assigned **before** Default merges (same collection references), so the
Default entries land in the already-installed collections.

---

## 2. Command lifecycle

### 2.1 Loader — recursion, discrimination, singleton mutation

`handlers/commandHandler.ts`, default export `(client, module) => Promise<CommandsMap>`
where `CommandsMap = { slash: Collection<string, SlashCommand>, text: Collection<string, Command> }`.

1. **Directory choice**: `module.name === 'Default'` →
   `./defaults/commands`; otherwise `` `${module.path}/${module.data.commandsFolder}` ``.
2. **Recursion** (`findJsFiles`): `fs.promises.readdir` + `stat` per entry.
   Directories recurse (results concatenated) — command files may live in
   arbitrarily nested subfolders. Only `.ts` / `.js` files are considered;
   anything else is ignored. There is no try/catch anywhere in the loader:
   a broken file (bad import, missing folder) rejects and aborts boot
   (fail-fast, §1.1).
3. Each file is imported with `await import(filePath)` and the **default
   export** is taken: `file.default`. So a command file must
   `export default new Command({...})` / `new SlashCommand({...})`.
   The file's *name* is irrelevant — it is never used as a key.
4. **Discrimination is `instanceof`**: `if (file instanceof Command)` →
   text; **everything else is assumed to be a `SlashCommand`** and treated
   as one (stamped and pushed to the slash list). A wrong default export
   (plain object, wrong class) therefore fails later, confusingly — usually
   when something reads `file.data.name`. Export real instances.
5. **Singleton mutation**: the loader mutates the imported instance in place:
   `file.logger = <module logger>` and `file.module = moduleName`. (Careful
   reading: `findJsFiles(dir, logger, commandLogger, moduleName)` is called
   as `findJsFiles(dir, commandLoaderLogger, module.logger, …)` — inside,
   the parameter named `commandLogger` is the *module* logger, which is
   what gets stamped onto the command; the first logger is only for loader
   log lines.) Consequences:
   - A command file's default export is one shared instance for the whole
     process lifetime. Text aliases point at that same instance.
   - The same instance must **not** be default-exported by two different
     modules — the second load would re-stamp `logger`/`module` and the
     first module's dispatch would resolve the wrong interfacer/module
     (or silently use the overwritten owner).
   - `logger`/`module` on the instance are loader-written; the dispatchers
     also have a defensive fallback (`if (!command.logger) command.logger = …child({fallback: true})`,
     `if (!command.module) return`).

### 2.2 Collection keying and duplicates

Within one module's `CommandsMap` (and then the global `client.commands`):

- **Text**: keyed by `file.name` **and by every entry of `file.aliases`** —
  same instance under each key:
  `setTextCommand(commands, file.name, file, …)` then
  `setTextCommand(commands, alias, file, …)` per alias. `aliases` is
  load-bearing: the loader iterates it unconditionally, so a text command
  must always pass an array (possibly empty) — `undefined` throws.
- **Slash**: keyed by `file.data.name` (the builder's `setName(...)` value)
  via `setSlashCommand`.

**Duplicates**: if the key already exists in that module's collection, the
loader logs at `error` level —
`Duplicate text command key "<key>" detected, overwriting previous registration`
/ `Duplicate slash command "<name>" detected, overwriting previous registration` —
and then **overwrites anyway** (`Collection.set`). Last registration wins
(load order = filesystem recursion order within a module; modules in
`readdirSync` order, then Default last). There is no hard failure.

### 2.3 The structs

| | `Command` (`classes/structs/Command.ts`) | `SlashCommand` (`classes/structs/SlashCommand.ts`) |
|---|---|---|
| Constructor params | `{ name, aliases, description, howToUse, func, permissions?: bigint[] }` | `{ data, func, global?, autoCompleteFunc? }` |
| Key fields | `name`, `aliases`, `description`, `howToUse` (help), `permissions` = Discord flag bitfields the **text dispatcher** enforces as fallback (§3.1) | `data` = discord.js builder; the type is a union that forbids mixing options-only and subcommands-only builders (pick one style per command) |
| Shared | `logger?`, `module?` (loader-stamped, §2.1), `func(args)`, `shouldAppearInHelp = appearsInHelp && !disabled` | same |
| Defaults | `appearsInHelp = true` (class field) | `global = global \|\| false`; `appearsInHelp = true` |

⚠ **Constructor gap (verified in both structs):** `disabled` and
`appearsInHelp` are declared on `BaseCommandConstructor` and read by
`shouldAppearInHelp`, but **neither constructor assigns them** from its
params (nor is `disabled` a constructor field at all in `Command`).
Passing `disabled: true` / `appearsInHelp: false` in the constructor object
is silently ignored. To disable/hide a command, set the property on the
instance after construction before exporting:

```ts
const cmd = new Command({ name: 'x', aliases: [], description: '…', howToUse: '…', func });
cmd.disabled = true;            // actually takes effect
export default cmd;
```

`disabled` is **not** checked at load: disabled commands are loaded and
registered like any other (subject to §2.4 for slash). Enforcement happens
at dispatch only (§3).

For slash commands, `global: false` (the default) commands are simply never
registered with Discord by the framework (§2.4) — they exist in
`client.commands.slash` but can't be invoked until someone registers them
per-guild.

### 2.4 Slash registration — global vs guild

`classes/managers/SlashManager.ts` (`client.slashHandler`):

- **`registerGlobalCommands()`** — called by `moduleHandler` on every boot,
  after the Default module merges:
  ```ts
  const commands = this.client.commands.slash.filter(c => c.global).map(c => c.data.toJSON());
  await this.client.application?.commands.set(commands);
  ```
  Bulk-**replace** (`commands.set`, not `create`/`edit`) of **all**
  `global: true` commands (module + Default) on every boot — additions,
  removals, and edits all take effect on restart. If
  `client.application` is null it is a silent no-op (`?.`).
- **`registerCommandForGuild(commands, guildIds)`** — the per-guild path:
  accepts one `SlashCommand` or an array, then for each guild id:
  `client.guilds.fetch(id)` (failure swallowed into `undefined`), throws the
  string `'No guild found with the id!'` if unresolved, and
  `guild.commands.set(commandData)` (bulk replace for that guild). A failure
  mid-loop rejects after earlier guilds were already updated (partial
  application). There are **no framework-internal call sites** — it exists
  for module code (typically an initializer or a `fullyReady` handler) to
  register its non-global commands. Non-global slash commands that nobody
  registers this way are unreachable.
- **Builder surface that registration carries**: `.setDefaultMemberPermissions(...)`
  on the builder (e.g. `PermissionsBitField.Flags.Administrator` in
  `defaults/commands/permissions.ts`) is serialized by `data.toJSON()` into
  Discord's `default_member_permissions` and enforced by Discord itself
  (the command is hidden/unavailable to members lacking it) — the framework
  dispatcher never rechecks it (§3.2). If unset, anyone may invoke.
- **Localizations** are likewise builder-level and ride along in `toJSON()`:
  `.setNameLocalizations({ 'pt-BR': 'ajuda', 'en-US': 'help' })` /
  `.setDescriptionLocalizations({...})` on the command and on individual
  options/subcommands (see `defaults/commands/help.ts`, which localizes its
  command and its `comando` option). The collection key remains the
  builder's base `setName(...)` value.

---

## 3. Dispatch

Two dispatchers live in `defaults/events/`. Both resolve the owning module
via the loader-stamped `command.module`, fetch `profile`/`guild` fresh per
invocation, and hand the handler the module's `interfacer`.

Args shapes (`types.d.ts`):

```ts
CommandArgs              { client, logger, message, args, profile, guild, interfacer, usedName }
SlashCommandArgs         { client, logger, interaction, profile, guild, interfacer }
SlashCommandAutoCompleteArgs { client, logger, interaction, profile, guild, interfacer }
```

### 3.1 Text dispatch — `defaults/events/messageCreate.ts`

Exported event (`messageCreate`) plus a named export **`runCommand(commandName, message, args, options?)`**
returning a `RunCommandOutcome` (`executed | denied | not_found | disabled | unavailable | error`)
— the sanctioned path for invoking a text command on a member's behalf (it
runs the exact same authorization as a typed message; other code should
import and call it rather than calling `command.func` directly). Note
`runCommand` uses the imported `Client` singleton from `index.ts` (importing
it executes bot startup — normal for in-repo code), not the `client` arg
the event `func` receives and ignores (`_client, _logger`).

Step by step:

1. **Event guards**: `message.author.bot` → return; `!message.inGuild()` →
   return; content must start with the hardcoded prefix **`k!`**.
2. **Parse**: `content.slice(2).trim().split(/ +/)`; first token is
   `commandName`, **lowercased** (`args.shift()?.toLowerCase()`); the rest
   is `args` (original casing preserved). Then
   `return await runCommand(commandName, message, args)`.
3. **`runCommand`**:
   a. Logs `Command received: <name>`; empty `commandName` → return.
   b. Lookup: `Client.commands.text.get(commandName)` (aliases share the
      instance, so any typed alias finds it); logs the found command's
      canonical name; not found → **silent return**.
   c. Defensive stamps: missing `logger` → fallback child logger; missing
      `module` → return.
   d. **`disabled`** → plain-text reply `Este comando está desativado temporariamente`
      and return. (Slash uses an ephemeral version of the same string.)
   e. `module = Client.modules.get(command.module)`; missing → return.
   f. `guild = await Client.guildHandler.fetchOrCreate(message.guild.id)`.
   g. **Permission resolution, once per invocation**:
      `computed = await Client.permissionHandler.resolve('Commands.' + command.name, guild.permissionOverrides, message.member, message.channel)`
      — resolved against the **canonical** `command.name`, not the typed
      alias, so aliases share one rule; the channel is passed so
      `Channel.*` resolvers can match. Then:
      - `command.permissions` declared **and** status is `unknown` or
        `abstained` → require **all** declared flags via guild-level
        `message.member.permissions.has(perm)`; any missing → reply
        `Você não tem permissão para usar este comando` and return.
        (Empty/omitted `permissions` ⇒ this fallback never blocks.)
      - **`denied`** → reply (same string) and return — even for members
        holding every declared flag.
      - **`granted`** → proceed, bypassing the declared Discord flags.
      - `unknown`/`abstained` with no declared flags → proceed.
   h. **Log after the permission check passes** (and before invocation):
      `Command executed: <canonical name>` with meta
      `{ command: { name, module, typedName: commandName }, guild: { name, id }, user: { name, id } }`.
      ⚠ Note: this log happens *after* the permission check in the current code (only the
      `Command received`/`Command found` lines at the top precede checks).
   i. Invoke:
      `command.func({ client: Client, message, args, profile: await profileHandler.fetchOrCreate(author.id, guild.id), logger: command.logger, guild, interfacer: module.interfacer, usedName: commandName })`.
      By default `func` is **not awaited** (fire-and-forget; the outcome is
      `executed` once dispatched) — a throwing/rejecting handler (or a rejecting
      `fetchOrCreate` during arg evaluation) propagates as an unhandled rejection.
      Text handlers must handle their own errors. With `{ awaitCompletion: true }`,
      `func` is awaited in try/catch and a
      throw returns `{ status: 'error', error }` instead of propagating.

### 3.2 Slash dispatch — `defaults/events/interactionCreate.ts`

One event `func(client, logger, interaction)`. **First guard:
`!interaction.inGuild()` → return** — DMs are ignored entirely, for every
interaction type. Then two independent branches (separate `if`s, not
`else if` — an interaction is never both, so order doesn't matter):

**Chat-input branch** (`interaction.isChatInputCommand()`):

1. Lookup `client.commands.slash.get(interaction.commandName)`; unknown →
   silent return. Fallback logger stamp if missing; missing
   `command.module` → return. **`disabled`** → ephemeral reply
   `Este comando está desativado temporariamente`.
2. `module = client.modules.get(command.module)`; missing → return.
3. **No `Commands.*` permission resolution in the dispatcher** (unlike
   text, §3.1g). Authorization is: Discord-level
   `.setDefaultMemberPermissions(...)` at registration if the builder set
   one (§2.4), plus whatever the handler itself resolves. **Handlers that
   need a guild override must call
   `client.permissionHandler.resolve('Commands.<name>', …)` (or a
   feature-specific path) inside their own `func`** and implement their own
   fallback for `unknown`/`abstained` — see the permissions docs. Subcommand
   rules likewise belong where the subcommand is handled.
4. Invocation is wrapped in try/catch:
   ```ts
   try {
       command.func({ client, logger: command.logger, interaction,
           profile: await client.profileHandler.fetchOrCreate(interaction.user.id, interaction.guildId),
           guild: await client.guildHandler.fetchOrCreate(interaction.guildId),
           interfacer: module.interfacer });
       client.logger.info(`Command executed: …`, {…});
   } catch (error) {
       console.log(error); logger.error(error);
       await interaction.reply({ content: 'There was an error while executing this command!', ephemeral: true }).catch(() => {});
   }
   ```
   Two precise caveats:
   - `command.func(...)` is **not awaited**. The try/catch therefore covers
     argument evaluation (the two `await fetchOrCreate`s) and synchronous
     throws from `func`, but an async rejection inside `func` after its
     first `await` escapes the catch (unhandled rejection; the
     `Command executed` info log also fires immediately, before an async
     handler finishes). Handlers must still protect their own async bodies.
   - The error reply is **guarded** (`.catch(() => {})`), so "already
     replied/deferred" doesn't throw a secondary error in the catch block.
     (⚠ The reply itself would throw in that case without it — the `.catch` is there now.)

**Autocomplete branch** (`interaction.isAutocomplete()`) — deliberately
weaker than chat-input:

1. Same lookup, fallback logger stamp, `!command.module` → return, missing
   module record → return.
2. **No `disabled` check** — a disabled command's autocomplete still runs.
3. If `autoCompleteFunc` is unset: responds with a single placeholder choice
   `[{ name: "This command doest not have auto complete set up", value: "null" }]`
   (sic — `doest`, and the string `"null"`).
4. Otherwise: `await command.autoCompleteFunc({ client, logger, interaction, profile, guild, interfacer })`
   (profile/guild fetched the same way). **No try/catch** — the handler owns
   it, and must protect sensitive results itself (autocomplete is a
   disclosure channel; filter by per-caller permissions inside the handler).

---

## 4. Event system

### 4.1 Export shape and loading

Event files use a **named export** (not a default export):

```ts
import { Event } from '../../types';

export const event: Event<"messageCreate"> = {
    event: 'messageCreate',
    func: async (client, logger, message) => { /* … */ },
};
```

`Event<K>` (`types.d.ts`): `{ event: K, func: (client, logger, ...args: ExtendedClientEvents[K]) => void }`
where `K extends keyof ExtendedClientEvents`.

`handlers/eventHandler.ts` mirrors the command loader: it recursively scans
the module's `eventsFolder` (or `./defaults/events` for `Default`) for
`.ts`/`.js` files, `require()`s each, and collects the **named `event`
export** (`require(filePath).event`). Current guard: a file whose export is
missing/unusable (`!event?.event?.event || typeof event.event.func !== 'function'`)
is logged at `error` (`Skipping event file …: no usable event export`) and
**skipped** — loading continues. (⚠ An older version pushed `undefined` into the cache and threw during attach; the skip-guard above is current.) No deduplication: two files
listening to the same event both attach.

`DynamicEvent` escape hatch (`types.d.ts`): `{ event: string, func: (client, logger, ...args: any[]) => void }`.
Use it when the event name is not in `ExtendedClientEvents` — the typed
`Event<K>` constraint rejects arbitrary strings at compile time, but at
runtime the loader/attacher don't care, so a `DynamicEvent`-shaped
`{ event, func }` export works. (For framework-internal lifecycle events
like `tick`, prefer extending `ExtendedClientEvents`; `startTicks` is
already in it — see §4.3.)

### 4.2 Caching, then attachment at `fullyReady`

Loading ≠ listening. `eventHandler` only returns the arrays;
`moduleHandler` stores each module's in
`client.cachedEvents: Collection<string, Event<any>[]>` keyed by module
name. Attachment happens in `index.ts`, inside the `once('fullyReady')`
handler that also releases the `fullyReady` lock:

```ts
client.cachedEvents.map((event, key) => {
    const module = client.modules.get(key) as Module;
    for (const listener of event) {
        client.on(listener.event, listener.func.bind(null, client, module.logger));
    }
});
resolve(); // fullyReady lock released after attachment
```

So every handler is invoked as **`func(client, moduleLogger, ...discordArgs)`**
— the first two parameters are bound by the framework; the rest are the
discord.js/custom event arguments. Attachment order = `cachedEvents`
insertion order (modules in load order, `Default` last), and within a
module, file recursion order. Because attachment happens inside the same
`once('fullyReady')` that resolves the lock, manager `fetchOrCreate` calls
waiting on that lock resume only after listeners are on.

### 4.3 Extended events

`ExtendedClientEvents extends ClientEvents` (`types.d.ts`); the framework
adds:

| Event | Args | Emitted by |
|---|---|---|
| `roleAdded` | `(member: GuildMember, role: Role)` | `defaults/events/guildMemberUpdate.ts` (§4.4) |
| `roleRemoved` | `(member: GuildMember, role: Role)` | same |
| `joinedVoiceChannel` | `(state: VoiceState)` | `defaults/events/voiceStateUpdate.ts` (§4.4) |
| `leftVoiceChannel` | `(state: VoiceState)` | same |
| `movedVoiceChannel` | `(oldState: VoiceState, newState: VoiceState)` | same |
| `newBoosterMember` | `(member: GuildMember)` | `guildMemberUpdate.ts` |
| `tick` | `[]` | `moduleHandler`'s tick loop: `client.once('startTicks')` → sleep 5s → emit `tick`, repeat every 90s |
| `dbReady` | `[]` | `index.ts`, when the Mongoose connection resolves |
| `fullyReady` | `[]` | `index.ts`, after modules load and models are built (inside the `db` lock) |
| `startTicks` | `[]` | `index.ts`, alongside `fullyReady` |

⚠ `startTicks` *is* in `ExtendedClientEvents` (typed `startTicks: []`), though being
emitted/consumed only internally.

To listen, just drop a file exporting `event` for that name in your module's
`eventsFolder` (a `disabled` module's events never load; events for a
module with no `eventsFolder` never load either).

### 4.4 The default adapters

**`guildMemberUpdate.ts`** — proper per-role set diff (not "first difference"):

```ts
const addedRoles   = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
addedRoles.forEach(role => client.emit('roleAdded', newMember, role));
const removedRoles = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id));
removedRoles.forEach(role => client.emit('roleRemoved', newMember, role));
```

Simultaneous add+remove and multi-role changes all emit, one event per
role, and the member passed is always `newMember` (also for removals).
Separately, if the guild has a `premiumSubscriberRole` and the member
newly holds it (`old` lacked it, `new` has it), it emits
`newBoosterMember(newMember)` — note the premium role itself also fires
through the diff as a normal `roleAdded`.

**`voiceStateUpdate.ts`** — keyed off `channelId` presence/equality:

| Transition | Emits (in order) |
|---|---|
| join (`!old.channelId && new.channelId`) | `joinedVoiceChannel(newState)` |
| leave (`old.channelId && !new.channelId`) | `leftVoiceChannel(oldState)` |
| move (both set, different) | `movedVoiceChannel(oldState, newState)`, then `leftVoiceChannel(oldState)`, then `joinedVoiceChannel(newState)` |

A move therefore fires **all three** voice events — handlers counting joins
and leaves must expect the synthetic left+joined pair on moves. Mute/
deafen/video/screen-only changes emit nothing.

---

## 5. Authoring checklist for agents

### 5.1 New module

1. Create `modules/<folder>/` (folder name is arbitrary — but it's what
   `readdirSync('./modules')` walks; module identity is the manifest `name`)
   with `manifest.json` at its root:
   ```json
   {
     "name": "MyModule",
     "description": "…",
     "version": "1.0.0",
     "schemaDataFile": "schemas.ts",
     "initFile": "index.ts",
     "color": "#ffaaff",
     "eventsFolder": "events",
     "commandsFolder": "commands"
   }
   ```
   Required: `name`, `description`, `version`, `color`, `initFile`.
   Optional: `schemaDataFile`, `eventsFolder`, `commandsFolder`, `disabled`
   (checked first — a disabled module skips all other validation).
2. Init file (`initFile`, usually `index.ts` in the folder root): export the
   function as the module itself — **`module.exports = async (client, moduleData, logger) => ({ interfacer, settings, userSettings })`**,
   *not* `export default` (loader uses bare `require()`, §1.4). Return
   whatever subset you need: missing `interfacer` → empty bag substituted;
   missing `settings`/`userSettings` → `[]`.
3. `schemaDataFile` (optional): named exports `user` and/or `guild`, each a
   Mongoose `Schema`/definition object. They nest under the manifest `name`:
   read them back as `profile.data.MyModule` / `guild.data.MyModule`.
4. **Never call `profileHandler`/`guildHandler.fetchOrCreate` in init** —
   it deadlocks on the `fullyReady` lock (§1.4). Defer ready-time work with
   `client.globalLock.acquire('fullyReady', …)`.
5. Point `commandsFolder`/`eventsFolder` at folders that exist if you set
   them; omit a field to skip that loader entirely (an init-only module is
   legal).

### 5.2 New command file

Place it anywhere under the module's `commandsFolder` (the loader recurses;
including a `folder/` subfolder is an established pattern), `.ts` or `.js`,
and **default-export a single instance**:

```ts
// text — classes/structs/Command.ts
export default new Command({
    name: 'prune',                       // collection key + Commands.<name> path
    aliases: ['purge'],                  // REQUIRED array (may be []); each alias is its own key, same instance
    description: '…',
    howToUse: 'prune [<quantidade> …]',
    permissions: [PermissionFlagsBits.ManageMessages], // bigint[] — text fallback flags only (§3.1g)
    func: async ({ client, message, args, profile, guild, logger, interfacer, usedName }) => { … },
});
```

```ts
// slash — classes/structs/SlashCommand.ts
export default new SlashCommand({
    data: new SlashCommandBuilder()
        .setName('ajuda')                                  // collection key (data.name)
        .setNameLocalizations({ 'pt-BR': 'ajuda', 'en-US': 'help' })
        .setDescription('…')
        .setDescriptionLocalizations({ 'pt-BR': '…', 'en-US': '…' })
        // .setDefaultMemberPermissions(...)  // optional, Discord-enforced (§2.4)
        .addStringOption(o => o.setName('comando').setAutocomplete(true).setRequired(false)),
    global: true,                                          // REQUIRED for registerGlobalCommands; default false = never registered by framework
    autoCompleteFunc: async ({ interaction, guild, profile, client, logger, interfacer }) => { … }, // optional
    func: async ({ interaction, client, guild, profile, logger, interfacer }) => { … },
});
```

Rules of thumb / mistakes to avoid:

- **Default-export rules differ per file type:** commands →
  `export default new Command/SlashCommand(...)`; init → `module.exports =`
  (§1.4); events → named `export const event = …` (§4.1). Mixing these up is
  the most common load-time failure, and load failures abort the whole boot.
- **Names are global.** Text keys (`name` + each alias) and slash
  `data.name`s share one namespace across all modules + Default. A
  collision logs an `error` and **overwrites** (last wins; Default loads
  last) — §2.2.
- `instanceof Command` decides text vs slash; anything else is assumed
  slash and stamped accordingly. Export real instances (§2.1).
- One shared instance per file: the loader stamps `logger`/`module` onto
  it. Don't default-export the same instance from two files/modules.
- `disabled`/`appearsInHelp` in the constructor object are **ignored**
  (the structs don't assign them) — set them on the instance post-construction
  if you need them (§2.3). Disabled commands still load and register
  (slash global registration included); dispatch refuses them — except
  autocomplete, which does not check (§3.2).
- Text: `permissions` is only the `unknown`/`abstained` fallback in the
  text dispatcher; it does nothing for slash commands. Slash authorization
  = builder `.setDefaultMemberPermissions(...)` and/or an explicit
  `permissionHandler.resolve(...)` **inside your handler** — the slash
  dispatcher does no `Commands.*` check (§3.2).
- Slash builders: options-only XOR subcommands-only (the type union forbids
  mixing). Non-global commands need an explicit
  `client.slashHandler.registerCommandForGuild(cmds, guildIds)` call from
  module code, or they're unreachable (§2.4).

### 5.3 New event file

Place it anywhere under the module's `eventsFolder` (recursive), `.ts`/`.js`,
with the named export:

```ts
import { Event } from '../../types';

export const event: Event<"guildMemberAdd"> = {
    event: 'guildMemberAdd',
    func: (client, logger, member) => { /* client + module logger are bound for you */ },
};
```

The loader `require()`s the file and reads `.event`; a file without a usable
`{ event, func }` export is logged and skipped (§4.1). Handlers receive
`(client, moduleLogger, ...eventArgs)`. Prefer the framework's extended
events (`roleAdded`, `joinedVoiceChannel`, `newBoosterMember`, `tick`, … —
§4.3) over re-deriving diffs from raw `guildMemberUpdate`/`voiceStateUpdate`;
use `DynamicEvent` only for names outside `ExtendedClientEvents`.

### 5.4 Common mistakes (collected)

- `export default` in an init file → `init is not a function` at boot
  (bare `require()`, §1.4). Use `module.exports =`.
- `fetchOrCreate` inside init → `fullyReady` deadlock (§1.4). Use the
  `globalLock.acquire('fullyReady', …)` pattern.
- Expecting command **middleware**: it was removed. There is no
  `client.commandMiddleware`, no `TransformerMiddleware`/`Middleware` util,
  and no dispatch hook — authorization lives in the text dispatcher
  (`Commands.<name>` resolution, §3.1) or inside your slash handler (§3.2).
  Any doc that mentions a middleware loop is stale.
- Assuming `disabled` blocks autocomplete or unregisters a global slash
  command: it does neither (§§2.3, 3.2). Registration is `global`-flag +
  bulk `set` on every boot (§2.4).
- Assuming a bad module/command/event file is isolated: loading is
  fail-fast; one throw aborts startup. Test-load before shipping (§1.1).
- Cwd-relative paths everywhere (`./modules`, `./defaults/...`,
  `${module.path}/${folder}`): run the bot from the repo root / `dist`
  root, matching how it's built.
- Manifest `name` ≠ folder name confusion: the folder is discovery; the
  `name` is the identity (modules collection key, schema nesting key,
  `moduleData.module` value, `Commands.<name>` permission paths).
- Dotted file base names in `initFile`/`schemaDataFile`: the loader uses
  `split('.')[0]`, so `my.schema.ts` resolves as `my` (§§1.2–1.3).
