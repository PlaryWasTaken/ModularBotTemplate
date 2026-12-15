# 01 — Startup & lifecycle

How the bot boots, in exact order; the `AsyncLock` scheme that synchronizes
startup; the lifecycle events; the module-loading lifecycle; and the rules that
follow for module authors. Verified against `index.ts` and
`handlers/moduleHandler.ts`. For the module-facing contract see the root
[`README.md`](../README.md) ("Writing a module in 60 seconds" + Documentation
map); for the remaining system inventory see
[07 — Utils, types & open issues](07-utils-types-and-open-issues.md) §3–§4.

Entry points: `index.ts` (sole entry point, `package.json` `main`) and
`loadModules()` in `handlers/moduleHandler.ts`.

> ⚠ Importing anything from `index.ts` (e.g. its `Client` export) executes the
> whole boot sequence as a side effect. Never import `index.ts` from module code.

---

## 1. Boot sequence, step by step

Everything below happens in this exact order. Steps 1–3 are synchronous top-level
code in `index.ts`; step 4 onward runs inside the `login().then(...)` callback.

### 1.1 Environment check (top level, before anything else)

1. `require('dotenv').config()` loads `.env` from the **current working
   directory**.
2. `fs.readFileSync('.env', 'utf8')` — throws `ENOENT` if the file is missing
   (so the following `if (!file)` guard only fires for an *empty* file).
3. Substring check: the file contents must include `DISCORD_TOKEN`, otherwise
   boot throws immediately.

Consequences: the process must be launched from the repo root (dev) or from
`dist/` (production, as `ecosystem.config.js` does with `cwd: './dist/'`).
Wrong cwd breaks boot here first, with a confusing error. `MONGODB_SRV` and
`DEBUG` are also read from the environment later.

### 1.2 Logger and the module-settings model (top level)

- `createLogger(service, hexColor)` is defined and the main logger created.
  Winston, syslog levels (`crit`, `warning`, `notice` are all valid), level
  `debug` iff `DEBUG=true` else `info`; four JSON file transports under `logs/`
  plus a colorized console transport. Exported for reuse by other code.
- The **`module settings`** Mongoose model is *defined* (no connection yet):
  `{ module: String (required), settings: Map (default empty), data: Mixed }`.
  One document per module name, persisted across restarts. This model — exported
  as the `settingData` type — is what gets handed to every module initializer as
  `moduleData` (§4.3). Do not confuse it with per-guild/per-user **settings**
  (§05 of this folder).

### 1.3 Client creation (top level)

- `new Client({ intents: 131071, partials: [Partials.Channel] })` — intents
  `131071` is all 17 bits set (effectively everything, including privileged
  intents).
- The client is cast to `ExtendedClient` and assigned the framework properties
  during boot (`defaultModels`, `globalLock`, managers, `cachedEvents`,
  `commands`, `modules`, `logger`).
- `setMaxListeners(30)` raises the listener ceiling for the many event files.
- `dClient.login(process.env.DISCORD_TOKEN).then(...)` starts step 1.4.

### 1.4 Inside `login().then(...)` — the real boot

In order:

1. **Database lock + connect.** Acquires the global lock key `'db'` and, inside
   it, `mongoose.connect(process.env.MONGODB_SRV)`.
   - On success: logs the database name and emits the custom **`dbReady`** event
     (still inside the `'db'` lock).
   - On failure: logs `crit` and `process.exit(2)` — a hard, immediate exit.
2. **`fullyReady` lock registration.** Immediately after the `'db'` acquisition
   resolves, `lock.acquire('fullyReady', …)` is called with a callback returning
   a promise that only resolves when the client emits `fullyReady`. Inside the
   `once('fullyReady')` handler, **every cached event listener is attached**
   (§4.4) and only then is the promise resolved, releasing the lock.
   This call is deliberately **not awaited** — boot continues below while the
   lock stays held. Registering it *before* loading modules is what wakes up
   every waiter queued on `'fullyReady'` (§2).
3. **Initial `defaultModels` and lock exposure.**
   `client.defaultModels = { setting: settingsModel }` — at this point *only*
   the `setting` model exists. `user`/`guild` do not (§4.6).
   `client.globalLock = lock` exposes the single shared `AsyncLock` instance.
4. **Manager instantiation**, bolted onto the client:
   `profileHandler` (`UserManager`), `guildHandler` (`GuildManager`), `flags`
   (`FlagsManager`), `slashHandler` (`SlashManager`), `cachedEvents` (new empty
   `Collection`), `settingsHandler` (`SettingsManager`), `permissionHandler`
   (`PermissionsManager`), `sharedClients` (`SharedClientsManager`), `logger`.
5. **Built-in permission resolver registration** — the 8 framework resolvers
   from `defaults/permissionNamespaces.ts`, with these default weights:

   | Resolver | Weight |
   |---|---:|
   | `User` | 100 |
   | `Role` | 50 |
   | `Permission` | 40 |
   | `Boost` | 30 |
   | `AccountAge` | 30 |
   | `Channel` | 20 |
   | `JoinDate` | 20 |
   | `Time` | 20 |

   Module initializers may register additional resolvers later (§6); the
   built-ins are simply first in the registry.
6. **`await loadModules(logger, client)`** — the whole module lifecycle of §4.
   Wrapped in `try/catch`: any throw logs `crit` with the stack and
   `process.exit(1)` (§5).
7. **Mongoose model building (after `loadModules` returns).** The combined
   `userData`/`guildData` schema definitions returned by the loader (base fields
   + per-module contributions) are turned into real schemas, `mongoose-autopopulate`
   is applied to both, and the `user` and `guild` models are registered. Only now:
   `client.defaultModels = { user, guild, setting }`.
8. **Ready signal.** Re-acquires the `'db'` lock (a synchronization ritual — if
   it is busy, boot logs "Waiting for database to be ready…") and inside it emits
   **`fullyReady`** then **`startTicks`**, back to back. Emitting `fullyReady`
   attaches all cached event listeners and releases the `'fullyReady'` lock
   (§2–§3); emitting `startTicks` starts the periodic `tick` loop (§3).

That is the end of boot. The bot is live, but event handlers have only existed
(as attached listeners) since step 8 — before that they were merely cached.

---

## 2. The `AsyncLock` scheme (`'db'`, `'fullyReady'`)

One `AsyncLock` instance (`client.globalLock`, created in `index.ts`) is shared
by the whole framework. Two keys matter at boot; managers additionally acquire
per-entity keys (e.g. a user-profile cache key) for their own work.

### 2.1 `'db'`

Held only briefly, twice:

- Boot step 1.4.1: wraps `mongoose.connect(...)` and the `dbReady` emit.
- Boot step 1.4.8: wraps the `fullyReady` + `startTicks` emits, so the ready
  signals are emitted while the database lock is held as a synchronization point.

### 2.2 `'fullyReady'` — the startup gate

Registered at boot step 1.4.2, *before* managers are used or modules are loaded.
Its callback returns a promise resolved by the `once('fullyReady')` handler —
the same handler that first attaches every cached event listener to the client.
The lock therefore stays **busy for the entire module-loading phase** and frees
exactly when listeners are attached and `fullyReady` fires.

`async-lock` semantics used here: `acquire(key, fn)` queues `fn` per key;
`isBusy(key)` reports whether the key is currently held or queued. When the
holder's promise resolves, queued callbacks run in acquisition order.

### 2.3 Why manager fetch methods block on `'fullyReady'`

Every fetch-style method of the user/guild managers begins with the same guard
(`classes/managers/UserManager.ts`, `GuildManager.ts`):

```ts
if (this.client.globalLock.isBusy('fullyReady'))
    await this.client.globalLock.acquire('fullyReady', () => {})
```

i.e. "if startup is still in progress, wait until it finishes, then proceed
with an empty callback." This covers `fetch`, `fetchOrCreate`, `create`,
`delete`, `findOrCreateProfile`, `fetchDocumentsFromDB`, `findByKV` (and their
guild counterparts). The reason is structural: those methods need
`client.defaultModels.user` / `.guild` and the fully-assembled module set, and
**neither exists until `loadModules` returns** (§1.4 steps 6–7). Naively
proceeding during init would dereference undefined models (or, for
`UserManager.fetch`, call into `guildHandler.fetchOrCreate` which has the same
guard). Blocking on `'fullyReady'` makes any fetch issued during boot simply
wait until boot completes — safe from event handlers and commands, where boot is
already finished and the lock is never busy.

### 2.4 The initializer deadlock rule

The guard above is exactly why an initializer must never await a fetch:

> **Never call `profileHandler`/`guildHandler` fetch methods (`fetchOrCreate`,
> `fetch`, `findByKV`, …) — awaited — from a module initializer.**

During `loadModules` the `'fullyReady'` lock is held by boot step 1.4.2, and that
lock is only released by the `fullyReady` emit in step 1.4.8, which happens only
after `loadModules` returns — which in turn waits for your initializer to
return. Awaiting a fetch inside `init()` is a self-deadlock: boot hangs forever
with no error. (`index.ts` states this warning inline, directly above the
`loadModules` call.) The same applies to `client.defaultModels.user`/`.guild`,
which are `undefined` during init.

**Registrations and definitions are fine; fetches are not.** Registering a
permission resolver, building your `settings`/`userSettings` arrays, constructing
interfacer data, or firing per-guild slash registration data — all safe.
Anything that resolves through the managers or the `user`/`guild` models is not.

**The correct pattern** — queue your post-boot work on the lock and return
immediately:

```ts
module.exports = async (client, moduleData, logger) => {
    // ... synchronous setup: settings arrays, interfacer construction,
    // registerResolver(...) calls — all safe here.

    client.globalLock.acquire('fullyReady', async () => {
        // Runs after: modules fully loaded (client.modules complete),
        // user/guild models built, event listeners attached.
        const profile = await client.profileHandler.fetchOrCreate(userId, guildId);
        // ... do the deferred work here
    }) // NOTE: do not await this, and do not return its promise.

    return { interfacer, settings, userSettings }
}
```

Because the acquire is queued (not awaited), `init()` returns, loading proceeds,
and at `fullyReady` the queued callbacks run — at which point the managers'
own `'fullyReady'` guard is a no-op and fetches proceed normally. Ordering
note: the event-attachment handler is the lock *holder*, so queued callbacks
run after listeners are attached; and callbacks queued by different modules run
in the order their initializers called `acquire` (i.e. module load order).

---

## 3. Lifecycle events

Custom events on the client, declared in `ExtendedClientEvents` (`types.d.ts`)
except `startTicks`, which rides discord.js's generic string-event overloads.

| Event | Emitted when | Semantics / consumers |
|---|---|---|
| `dbReady` | Boot step 1.4.1, inside the `'db'` lock, immediately after `mongoose.connect` succeeds. | "MongoDB is connected." Nothing in the framework subscribes to it — it exists as a notification point for external/module code that only needs the connection (note the models are *not* all built yet; only `setting` exists). On connect failure boot exits with code 2 instead. |
| `fullyReady` | Boot step 1.4.8, inside a re-acquired `'db'` lock, after models are built. | **The listener-attachment moment.** The `once('fullyReady')` handler registered at step 1.4.2 attaches every cached event (`client.on(event, func.bind(null, client, module.logger))`), then resolves the `'fullyReady'` lock, unblocking all manager fetches and all module callbacks queued on that lock. After this point the bot actually responds to Discord events. |
| `startTicks` | Boot step 1.4.8, immediately after `fullyReady`. | Consumed exactly once: `loadModules` ends with `client.once('startTicks', () => startTicks(client, logger))`. Its only job is to start the tick loop. |
| `tick` | By the loop started on `startTicks`: first emit after a **5 s** sleep, then every **90 s** forever (`sleep → emit('tick') → sleep(90000) → …`). | The framework's periodic heartbeat. Module event files declare `event: 'tick'` handlers in `handlers/eventHandler.ts`'s cache and receive them like any Discord event. Modules can use it for expirations and scheduled work. Handlers must be cheap and self-contained; there is no per-handler error isolation in the loop. |

Practical consequence: code that must run "once everything is loaded" belongs in
a `'fullyReady'` lock callback (§2.4) or a `tick` handler — never directly in an
initializer.

---

## 4. Module loading lifecycle (`handlers/moduleHandler.ts`)

`loadModules(logger, client)` runs at boot step 1.4.6. Summary of the phases:

### 4.1 Discovery and manifest validation

- `fs.readdirSync('./modules')`, then per folder `fs.readdirSync(folderPath)`,
  looking for a file named exactly `manifest.json`. Folders without one are
  silently skipped as modules. **Loading is fully sequential** (`for` loops with
  `await` inside) in raw `fs.readdirSync` order — the OS/filesystem order, which
  is *not* guaranteed alphabetical. Never assume one module loads before another.
- The manifest is `JSON.parse`d, and **`disabled` is checked first**, before any
  required-field validation: a disabled module is skipped with a notice (using
  `rawManifest.name ?? folder` for the log), so a disabled module with a
  malformed manifest cannot block boot.
- Required fields are then enforced by throwing: `name`, `description`,
  `version`, `color`, `initFile`. (`eventsFolder`/`commandsFolder` checks are
  commented out — those fields are optional feature gates, despite being typed
  required in `types.d.ts`.)

### 4.2 Schema accumulation

- Base field sets are seeded first:
  - guild: `{ id, settings: Map, flags: Map, permissionsOverrides: Array, permissionsResolverConfigs: Array }`
  - user: `{ id, guildId, settings: Map, flags: Map }`
- If the manifest has `schemaDataFile`: the extension is stripped
  (`split('.')[0]`), the loader verifies a matching `.js`/`.ts` file exists in
  the module folder (throwing otherwise), rewrites the manifest entry to the
  existing filename, and dynamic-imports it. Its `user`/`guild` exports are
  stored under the **manifest name** (i.e. data will live at
  `profile.data[<moduleName>]` / `guild.data[<moduleName>]`), and the whole
  import becomes `manifest.data`. (The loader re-applies the same `user`/`guild`
  assignment afterwards — idempotent.)
- Nothing here touches the database; schema *definitions* are merely collected
  into `userObj`/`guildObj` and returned. The actual Mongoose models are built
  later, in `index.ts` (§1.4 step 7) — hence `defaultModels.user/guild` are
  unavailable during initialization, full stop.

### 4.3 Per-module load (`loadModule`)

For each validated manifest, in order:

1. `require()` the initializer (`initFile` is resolved to an absolute path under
   `./modules/<folder>/`, preferring `.ts` over `.js` if both exist — same
   existence-check-and-throw treatment as `schemaDataFile`).
2. Create the module's child logger: `service = manifest.name`, color =
   `manifest.color`.
3. **Module-settings document**: `defaultModels.setting.findOne({ module: name })`;
   if absent, create and *save* a new document
   (`settings: new Map()`, `data: {}`) and log its creation. If `data` is
   falsy it is normalized to `{}`. This persisted document is the `moduleData`
   passed to the initializer — mutate and `save()` it to persist changes.
4. **Call the initializer**: `await init(client, moduleData, moduleLogger)` and
   destructure `{ interfacer, settings, userSettings }` from its result.
   Defaults: missing `interfacer` → an empty `BaseModuleInterfacer` instance;
   missing arrays → `[]`. (NB: `types.d.ts` declares `initFunc` as returning
   `Promise<BaseModuleInterfacer>`; the implemented contract is the destructure
   above. Trust the loader.)
5. Build the `Module` record: `name`, `path` (dirname of `initFile`),
   manifest fields, `logger`, `initFunc`, `data` (= manifest),
   `interfacer`, `settings`, `userSettings`.
6. **Events (cached, not attached):** if `manifest.eventsFolder`, run
   `eventHandler(client, module)` and store the result in
   `client.cachedEvents` under the module name. `eventHandler` recursively scans
   the folder for `.ts`/`.js` files, `require()`s each, and collects its named
   `event` export (`{ event, func }`); a file without a usable export is logged
   and skipped. Listeners are **not** attached here (§3, `fullyReady`).
7. **Commands (merged immediately):** if `manifest.commandsFolder`, run
   `commandHandler(client, module)` and merge into the loader's global
   collections: text commands by every map key (canonical name *and* aliases,
   same instance), slash commands by `data.name`. The loader stamps each command
   instance with the module logger and module name.
8. `modules.set(name, module)` in the loader-local collection, after init,
   events, and commands for that module have all completed.

Note what is *not* yet true during steps 4–8 of any module's load:
`client.modules` and `client.commands` are only assigned to the client **after
the whole folder loop finishes** (step 4.4). So inside an initializer,
`client.modules.get('SomethingElse')` does not work — other modules become
visible only via the `'fullyReady'` callback pattern (§2.4), by which time
`client.modules` is complete.

### 4.4 After all modules: the synthetic `Default` module and slash registration

1. `client.commands = commands; client.modules = modules;` — the loader-local
   collections become the client's.
2. A synthetic **`Default`** module is constructed literally in the loader
   (`path: 'default'`, version `1.0.0`, color `#5000FF`, empty `Schema()`s, an
   `initFunc` that is never invoked). Its events are loaded from
   `./defaults/events` and its commands from `./defaults/commands` via the same
   handlers, cached under `'Default'`, merged into the global collections, and
   the module is registered as `client.modules.set('Default', …)`. This is how
   the framework's own dispatchers (`messageCreate`, `interactionCreate`,
   help/permissions/settings commands, voice/role adapters) enter the system as
   an ordinary module.
3. **Global slash registration:** `await client.slashHandler.registerGlobalCommands()`
   bulk-sets every `global: true` slash command (modules + defaults) via
   `client.application.commands.set(...)`; a silent no-op if
   `client.application` is null. Timing: after *all* commands (including
   defaults) are merged, but still **before** the user/guild models are built
   and before `fullyReady`/`startTicks` are emitted. Per-guild slash commands
   (`registerCommandForGuild`) are not part of boot; they are for module
   initializers/handlers to call.
4. `client.once('startTicks', …)` is registered (starts the §3 tick loop), and
   `{ userData: userObj, guildData: guildObj, modules }` is returned to
   `index.ts`, which builds the models (§1.4 step 7).

---

## 5. Fail-fast policy

Boot is **intentionally fail-fast: any load failure aborts startup.** There is no
per-module `try/catch` in the loader. A bad manifest, a missing/broken schema or
init file, a throwing initializer, or a broken command/event file propagates out
of `loadModules`; `index.ts` catches it, logs the stack at `crit`, and calls
`process.exit(1)`. (Database-connect failure is the separate `process.exit(2)`
path in §1.4 step 1.)

Rationale (stated in the loader itself): modules may depend on each other —
interfacer objects, resolvers/actions registered by other modules, shared
database fields — but there is **no declared dependency graph**. Booting with a
half-loaded module set would not make failures go away; it would move them to a
later, harder-to-diagnose cascade at command/event time. Failing at load, with
the module name in the log, is the diagnosable option.

Two qualifications:

- **Disabled modules are skipped before validation** (§4.1), so a disabled
  broken module does not trigger the abort — `disabled: true` is the sanctioned
  way to park a broken module.
- The one non-fatal loader path: `eventHandler` logs and *skips* an event file
  with no usable `event` export, instead of throwing. Everything else throws.

For agents: if boot dies during loading, read the last `crit`/module log line —
it names the failing module and phase. Fix that module (or disable it); do not
add defensive catches to the loader to "make it resilient".

---

## 6. Practical rules for module/agent authors

1. **cwd-relative paths everywhere.** `./modules`, `./defaults/...`, `.env`,
   `logs/` are resolved against the process working directory. Dev: run from the
   repo root (`npm run startDev`). Prod: the build mirrors the tree into `dist/`
   and PM2 runs with `cwd: './dist/'`. Code that assumes `__dirname`-relative
   source locations will break in one of the two modes.
2. **Safe in `init()`:** returning `{ interfacer, settings, userSettings }`
   (all/mostly omittable); constructing those objects; registering permission
   resolvers (`client.permissionHandler.registerResolver(name, fn, weight)`);
   reading/writing your persisted `moduleData` document (the `setting` model
   exists from boot step 1.4.3); defining command/event files (loaded *after*
   `init` returns). This is where registrations belong, because every later
   phase (slash registration, `fullyReady`) sees them.
3. **Not safe in `init()`:** awaiting `profileHandler`/`guildHandler` fetches
   (`fetchOrCreate`, `fetch`, `findByKV`, …) — deadlock, §2.4; touching
   `client.defaultModels.user`/`.guild` — `undefined` until after loading (§4.2);
   reading `client.modules`/`client.commands` — not assigned until the whole
   folder loop ends (§4.3). Do not fire-and-forget a fetch in `init` either and
   hope: it will just block, unobserved, on `'fullyReady'`.
4. **Instead of fetching in init, queue on `'fullyReady'`** (§2.4 pattern):
   `client.globalLock.acquire('fullyReady', async () => { … })`, not awaited,
   and return your `{ interfacer, settings, userSettings }` immediately. By the
   time the callback runs, all modules are loaded, models exist, and event
   listeners are attached. If you only need periodic work after boot, use a
   `tick` event file instead (§3).
5. **Ordering guarantees are minimal.** Modules load sequentially in raw
   `fs.readdirSync` order — no alphabetical promise, no dependency graph, no
   parallelism. Within a module the order is fixed: init → events cached →
   commands merged → module registered. Across modules, anything order-sensitive
   must be deferred to `'fullyReady'` callbacks (which run in load order) or
   resolved lazily at command/event time via `client.modules.get(...)`.
6. **Names are load-bearing.** The manifest `name` is the module-settings key,
   the schema-data key (`profile.data[<name>]`), the `cachedEvents` key, and the
   `client.modules` key. Changing it orphans persisted data. Keep it unique and
   stable.
7. **Schema changes need a restart** (models are assembled once, at boot, from
   all modules' contributions) and may need data migration for existing
   documents. There is no hot-reload path.
8. **Expect fail-fast.** A typo in a manifest or a throwing initializer kills
   the whole boot with exit 1 (§5). That is the design, not a bug to patch around
   with try/catch in the loader.
