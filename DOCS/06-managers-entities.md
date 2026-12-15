# 06 — Managers & entities lifecycle

The seven managers bolted onto the client, the `Guild`/`User` entity structs
they produce, and the rules for writing code against them. Sources:
`classes/managers/*.ts`, `classes/structs/{Guild,User,ObjectFlags,Permissions}.ts`,
`util/extendUser.ts`, `util/classes/UserModule.ts`, `index.ts`.
Settings loading lives in the guild/user managers — see `05-settings.md`.
Permissions resolution is summarized in one line in §5 below; the full
contract is `04-permissions.md`.

---

## 1. Manager registry & instantiation order

All managers are instantiated in `index.ts` after MongoDB connects, before
permission resolvers are registered and modules load. Order is observable
(module initializers may use any of them — except the fetch methods, §8):

```ts
client.profileHandler    = new UserHandler(client, logger)        // UserManager.ts
client.guildHandler      = new GuildHandler(client, logger)       // GuildManager.ts
client.flags             = new FlagsManager(client, logger)       // FlagsManager.ts
client.slashHandler      = new SlashManager(client)               // SlashManager.ts
client.cachedEvents      = new Collection()                       // (not a manager; event cache)
client.settingsHandler   = new SettingsManager(client, logger)    // SettingsManager.ts
client.permissionHandler = new PermissionsManager(client, logger) // PermissionsManager.ts
client.sharedClients     = new SharedClientsManager(client)       // SharedClientsManager.ts
```

| Client property | Class | File | Role |
|---|---|---|---|
| `client.profileHandler` | `UserManager` (default export `userHandler`) | `UserManager.ts` | Per-guild-per-user profiles + TTL cache; owns user-settings loading |
| `client.guildHandler` | `GuildManager` | `GuildManager.ts` | Per-guild objects + settings cache; owns guild-settings loading |
| `client.settingsHandler` | `SettingsManager` | `SettingsManager.ts` | Single settings write path — see `05-settings.md` §5.2 |
| `client.permissionHandler` | `PermissionsManager` | `PermissionsManager.ts` | Resolver registry + resolution — see §5 / `04-permissions.md` |
| `client.flags` | `FlagsManager` | `FlagsManager.ts` | Flag registry (defaults) consulted by `ObjectFlags` — see §6 |
| `client.slashHandler` | `SlashManager` | `SlashManager.ts` | Slash command registration — see §4 |
| `client.sharedClients` | `SharedClientsManager` | `SharedClientsManager.ts` | Memoized named external clients — see §7 |

Instantiation is fail-fast: constructors throw `Error('Client is not defined')`
when constructed without a client (`GuildManager`, `SettingsManager`).

---

## 2. `GuildManager` (`client.guildHandler`)

Backing fields: `settingCache: Collection<guildId, Collection<settingId, Setting>>`.

### 2.1 Settings cache — shared mutable clones (accepted design)

`fetchOrCreate`/`findByKV` load settings once per guild (via `getAllSettings`,
`05-settings.md` §3) and store the resulting `Collection` in `settingCache`.
**Every `Guild` wrapper for that guild receives the same `Collection` instance
and therefore the same cloned `Setting` objects.** Mutating a setting's
`value` through one wrapper (e.g. `createDependencies` nullification,
`SettingsManager.setSetting`) is visible through every other live wrapper for
that guild until invalidation.

This is deliberate: one parse/load pass per guild instead of per fetch, and
guild settings are effectively singletons — there is one logical value per guild.
Trade-offs to know: (a) no TTL — a cached entry lives until `invalidateCache`;
(b) wrappers hold *different* Mongoose documents (`data`) but *shared* settings,
so interleaved saves can race on the document while settings stay consistent.

### 2.2 Methods

- **`fetchOrCreate(id, force?)`** — waits for the `fullyReady` lock if busy
  (§8). Resolves the Discord guild: `force` truthy → cache-first
  (`guilds.cache.get` ?? fetch); `force` falsy → always fetch from Discord.
  `force` is a cache *preference*, not a bypass. Unresolvable →
  throws the **string** `` `No guild! ${id}` ``. Then `findOne({id})` on the
  guild model, creating+saving a doc if missing. Settings come from
  `settingCache` or a fresh `getAllSettings` (then cached). Returns
  `new Guild(client, discordGuild, guildData, settings)`.
- **`findByKV(filter)`** — waits for `fullyReady`; `find(filter)` on the guild
  model; no matches → throws string `'No guild profiles!'`. For each doc,
  resolves the Discord guild (cache ?? fetch); **unresolvable guilds are
  silently skipped**. Settings reused from cache or freshly loaded+cached.
  Returns `Guild[]` (order follows the DB result; skipped guilds absent).
- **`invalidateCache(id)`** — `settingCache.delete(id)`. The only eviction;
  called by `SettingsManager.setSetting` after a guild-setting write and
  up-front by `saveSetting` for guild settings (`05-settings.md` §5.1). The
  next `fetchOrCreate` reloads and re-parses every guild setting.

---

## 3. `UserManager` (`client.profileHandler`)

Profiles are per-guild-per-user documents (`{id, guildId, settings, flags, …}`).
Cache keys are `` `${userId}:${guildId}` `` via the module-local
`cacheKey(id, guild)` helper.

### 3.1 The TTL cache

`TTLUserCache extends Collection<string, User>` with a `setInterval(cleanup, 3 * Hour)`
(unref'd): **wholesale clear every 3 hours**, not per-entry TTL — an entry's
lifetime is 0–3h depending on when in the cycle it was inserted. Exposed
surface: `fetchFromCache(id, guild)`, `overrideCacheEntry(id, guild, user)`,
`clearCache()` (manual wholesale clear), `clearUserFromCache(id, guild)`
(single-entry evict; called by `SettingsManager.setSetting` after a
user-setting write, so the next fetch re-parses settings).

Unlike guild settings, user settings are **not shared**: each cached `User`
owns its own cloned settings `Collection`, built by `getAllSettings` at fetch
time. Two wrappers for the same profile from the cache are the same object;
from `findByKV` they are fresh, uncached instances.

### 3.2 Locks

`fetch`, `fetchOrCreate` and `create` serialize per profile on
`client.globalLock` with key `` `${id}:${guild}` ``; `findByKV` serializes
**globally** under the key `'multiFind'` (concurrent bulk finds queue behind
each other). All public async methods first wait out the `fullyReady` lock
when busy (§8). `delete` and `findOrCreateProfile` wait for `fullyReady` but
take **no per-user lock**.

### 3.3 Methods

- **`fetch(id, guild, {cacheOnly}?)`** — cache hit (inside the lock) returns
  immediately. `cacheOnly` → throws string `'No cached member!'`. Otherwise
  requires an existing doc (`'No user profile!'`), a resolvable guild
  (`'No guild found with the id!'`) and a fetchable member (`'No member!'`);
  builds the `User` (loading user settings), caches and returns it. Never creates.
- **`fetchOrCreate(id, guild)`** — cache hit returns immediately. Resolves the
  guild first (`'No guild!'` if unresolvable — before any doc write). If the
  doc is missing, creates+saves it, then re-reads it. If the member then can't
  be fetched: when this call **created** the doc, it deletes the just-created
  orphan (`findOneAndDelete`) before throwing `'No member!'` — a pre-existing
  doc is left alone. Builds, caches, returns the `User`.
- **`create(id, guild)`** — throws `'User already exists!'` if a doc exists.
  ⚠ Creates the doc+saves **before** guild/member resolution, with **no orphan
  cleanup**: a guild/member failure after creation leaves an orphan profile
  doc behind (unlike `fetchOrCreate`). Prefer `fetchOrCreate` unless you
  specifically need the exists-check.
- **`delete(id, guild)`** — `findOneAndDelete`, evicts the cache entry
  (eviction happens even when nothing was found), throws `'No user profile!'`
  if nothing matched, otherwise returns the deleted doc.
- **`findOrCreateProfile(id, guild)`** — doc-only helper: returns the raw
  Mongoose document (creating it if missing). No lock, no cache, no
  guild/member resolution, no `User` construction. For internal/bookkeeping use.
- **`fetchDocumentsFromDB(filter)`** — raw `find(filter)` on the user model;
  throws `'No user profiles!'` when empty. Returns documents, not `User`s.
- **`findByKV(filter)`** — under the global `'multiFind'` lock: `find(filter)`,
  then bulk-fetches members per guild (`members.fetch({user: ids})`). Profile
  ↔ member matching is **guild-correct**: `profile.id === member.id &&
  profile.guildId === (member.guild?.id ?? guild.guild.id)` — the same user id
  in two guilds never cross-matches. Each result loads its own settings.
  **Results are not cached** (the TTL cache is untouched), and guilds whose
  member fetch fails contribute nothing.

---

## 4. `SlashManager` (`client.slashHandler`)

- **`registerGlobalCommands()`** — bulk-sets **all** `global: true` commands
  (modules + defaults) via `client.application.commands.set([...])` on every
  boot; it is called by the module loader after the Default module merges.
  Silent no-op when `client.application` is null (pre-ready). Re-running it
  replaces the entire global command set — there is no incremental
  reconciliation, so a command removed from code disappears on next boot.
- **`registerCommandForGuild(commands, guildIds)`** — accepts one command or
  an array; per guild: fetch the Discord guild (failure → throws string
  `'No guild found with the id!'`), then `guild.commands.set(commandData)`.
  ⚠ **Partial-failure semantics:** guilds are processed sequentially and the
  first failure aborts mid-loop — earlier guilds keep their new commands,
  later guilds get nothing, and the caller sees one thrown string with no
  record of which guilds succeeded. No framework-internal call sites; intended
  for module initializers (e.g. registering a guild-scoped command during setup).

---

## 5. `PermissionsManager` (`client.permissionHandler`)

One-line summary: a resolver registry + rule-tree resolver
(`registerResolver`, `resolveSubjects`, `resolve`, `resolveMeta`,
`getMemberMeta`) whose manager-facing contract — path statuses
`granted`/`denied`/`unknown`/`abstained`, fallbacks per caller, subject cache —
is documented in **`04-permissions.md`**; do not re-derive it here.
Manager-facing notes that matter for entities: the hydrated tree lives on the
`Guild` struct as `permissionOverrides` (§8.1 of this doc), and
`User.getMeta(channel)` (§8.2) is the usual entry point for merged meta.

---

## 6. `FlagsManager` + `ObjectFlags` (`client.flags`, `entity.flags`)

Flags are a separate per-entity key/value store (the doc's `flags` Map),
registered centrally with defaults. `FlagsManager` holds
`flags: Collection<name, string|boolean|string[]|number>` on `client.flags`:

- **`registerFlag(flag, defaultValue)`** — chainable; warns and **overwrites**
  on duplicates. `deleteFlag(flag)` — chainable removal. Registration happens
  from module code during init; there are no framework-internal call sites.
- **`getFlag(guild, flag)`** = `guild.flags.get(flag) ?? registry default`
  (the second step is redundant — `ObjectFlags.get` already falls back).
  **`hasFlag(guild, flag)`** = `guild.flags.has(flag)` only.

### 6.1 ⚠ The `get`/`has` asymmetry is INTENTIONAL — do not "fix" it

`ObjectFlags` (per-entity, `classes/structs/ObjectFlags.ts`):

- `get(flag)` = persisted per-object value ?? **registered default**.
- `has(flag)` = **only** the persisted per-object Map — defaults do not count.
- `isTruthy(flag)` = `!!get(flag)` — follows `get`, so defaults **do** count here.

So a flag with a registered default returns `hasFlag() === false` /
`flags.has() === false` until it is explicitly set on that object, while
`getFlag()`/`get()` return the default immediately. This asymmetry is the
point of the defaults mechanism: e.g. `calltimecounter` registers
`inVoice=false` / `voiceJoinTime="0"` and uses `has()` as "has this profile
ever been stamped" — if `has()` included defaults it would be permanently
true and the pattern breaks. Migrating callers is a precondition for changing it.

### 6.2 Writes

- **`set(flag, value)`** — if the flag isn't registered in `client.flags.flags`:
  logs `warning` and returns `undefined` (no write). Otherwise writes the Map,
  `markModified('flags')`, queues the entity's `save()` (§8.3), returns `this`.
- **`awaitableSet(flag, value)`** — same registration check, but rejects with
  `new Error('Flag <flag> is not registered')` instead of returning
  `undefined`. On success writes the Map and persists via a **direct**
  `data.save()` (no `markModified`, no entity queue), resolving with `this`.
  ⚠ If that direct save rejects, the returned promise never settles (only a
  `.then` is chained) — prefer `set` + the entity queue unless you need the
  awaitable form and accept that edge.
- **`delete(flag)`** — deletes from the Map with **no registration check**,
  `markModified('flags')`, queued `save()`, returns `this`. Deleting restores
  the registered default for `get()` purposes; `has()` goes false.
- `get all()` — the underlying Mongoose `flags` Map.

Values are limited to `string | boolean | string[] | number` (the registry
default's type is not enforced against later writes).

---

## 7. `SharedClientsManager` (`client.sharedClients`)

`class SharedClientsManager extends Collection<string, any>` — memoizes one
named external-service client per key across modules (the instance *is* the
Map; `client.sharedClients.get(name)` works too).

- **`ensureClient(name, factory)`** (sync) — returns the cached client if
  present; otherwise calls `factory()`, caches and returns its result.
  Factory throws propagate untouched. A factory returning `null` **or**
  `undefined` (`client == null`) throws
  `Error('Houve um erro ao iniciar o client <name>')` and nothing is cached.
- **`ensureClientAsync(name, factory)`** — same memoization, but the factory
  may be async; factory **rejections are caught**, logged
  (`logger.error(err.message)` + JSON stringification), converted to `null`,
  and then hit the same `== null` throw. So both paths surface one error type.

Sync vs async differences that bite: sync has **no catch** (a throwing factory
throws its own error, possibly mid-initializer); async swallows the original
error into the log and throws the generic message. Neither deduplicates
concurrent first calls — two simultaneous `ensureClientAsync` misses both run
the factory and the second `set` wins. Edge: a factory returning a falsy but
non-null value (`0`, `''`, `false`) is cached, but `if (!client)` treats it as
a miss on the next call and re-runs the factory every time.

---

## 8. Entity structs (`classes/structs/`)

### 8.1 `Guild`

Constructor `(client, discordGuild, guildData, settings)`:

| Field | Source |
|---|---|
| `client`, `guild` (discord.js Guild), `id` (= `guild.id`) | constructor args |
| `data` | hydrated guild doc (`HydratedDocument<any>`; schema assembled by the module loader) |
| `settings` | `Collection<settingId, Setting>` from `GuildManager` — the **shared** per-guild cache instance (§2.1) |
| `permissionOverrides` | hydrated in the ctor: `new Permissions(logger, parseFromDatabase(data.permissionsOverrides || []), new Map(data.permissionsResolverConfigs || []))` |
| `flags` | `new ObjectFlags(client, this)` |
| `data[<moduleName>]`, `data.settings`, `data.flags` | module schema contributions nested under the manifest name |

**Save queue:** RxJS `Subject<SaveJob>` piped through `concatMap` — jobs run
**immediately and sequentially**, each job = `defer(() => from(data.save()))`
with `retry({count: 5, delay: 200})`. `save(): Promise<void>` enqueues a job
and resolves when *that job's* save completes; on final failure that job's
promise rejects, but `catchError(() => EMPTY)` keeps the queue alive for later
jobs. `save()` also attaches an internal no-op `.catch`, so fire-and-forget
callers (the common case) don't produce unhandled rejections — the returned
promise still rejects for callers who await it.

### 8.2 `User` (profile)

Constructor `(client, member, guild, settings, data)`:

| Field | Source |
|---|---|
| `id` (= `member.id`), `member`, `user` (= `member.user ?? member`) | discord.js objects |
| `guild` | the `Guild` struct for this profile's guild |
| `client`, `data` | client / hydrated profile doc |
| `settings` | this profile's own cloned settings `Collection` (not shared, §3.1) |
| `flags` | `new ObjectFlags(client, this)` |

- **`getMeta(channel)`** — passthrough to
  `permissionHandler.getMemberMeta(this.guild.permissionOverrides, this.member, channel)`
  (merged resolver meta for the member; see `04-permissions.md`).
- **Save queue:** `debounceTime(300)` then `concatMap` — rapid `save()` calls
  **coalesce** into one write 300ms after the last call; all coalesced jobs
  settle together (jobs are collected in `pendingSaveJobs` and resolved/rejected
  as a batch). Retry is `count: 5`, delay `1000 + random*600` ms,
  `resetOnSuccess: true`. Same `save(): Promise<void>` contract as `Guild`:
  internal no-op catch, per-job rejection on final failure, queue survives
  failures (`catchError(() => EMPTY)`).
- Module sub-objects are bolted onto the prototype by `extendUser` (§8.4).

### 8.3 `Permissions` struct (manager-facing surface only)

`class Permissions { logger, permissions, resolverConfigs, activeIds }` — a
hydrated rule tree. `activeIds` (all allow/deny resolver IDs in the tree ∪
all `resolverConfigs` keys) is computed once in the constructor.
Manager-facing methods: `set(path, {allow, deny})`, `get(path, strict?)`
(legacy helper with nearest-`*` fallback; the manager does not use it),
`getEndNode(path, strict?)`, `getOrCreatePath(path)`. A node is a leaf iff it
is not a `Map` (`isEndNode`). Full semantics in `04-permissions.md`.

### 8.4 `extendUser` / `UserModule` (`util/extendUser.ts`, `util/classes/UserModule.ts`)

Modules hang typed per-profile sub-objects off profiles (`profile.<module>`):

```ts
class EconomyModule extends UserModule { /* uses this.user */ }
extendUser('economy', EconomyModule)   // typically in the module initializer
// later: profile.economy.doThing()
```

`extendUser` defines a **lazily instantiated, per-`User`-cached getter** on
`User.prototype` (backed by a `WeakMap<User, Map<moduleName, instance>>`;
the property is enumerable + configurable). First access constructs
`new ModuleClass(user)`; every later access on the same profile returns the
same instance. `UserModule` is the abstract base: `protected readonly user`.
Pairing: `scripts/generate-user-augments.mjs` (run by the `build` script)
scans `modules/*/declarations.ts` and rewrites the `modules/types.d.ts`
barrel — each module's `declarations.ts` declares the augmentation that makes
`profile.<module>` type-check against what `extendUser` installs at runtime.
Keep the two in sync: rename the getter in one place only and the types lie.

---

## 9. Manager authoring rules

Rules that follow from how the managers actually behave (see also `05-settings.md` §8):

1. **Async manager methods throw strings, not `Error`s — preserved on purpose.**
   `'No guild! <id>'`, `'No user profile!'`, `'No member!'`,
   `'User already exists!'`, `'No guild profiles!'`, `'No user profiles!'`,
   `'No cached member!'`, `'No guild found with the id!'` are all thrown as
   plain strings. Catch them by value/message, not `instanceof Error`; don't
   "upgrade" them to `Error` without auditing every caller that string-matches.
   (`SettingsManager.setSetting` and the clients/flags awaitable paths are the
   exceptions — they throw real errors.)
2. **Framework `catch`es discard the rejection value.** Discord fetches inside
   the managers use `.catch(() => {})` — failure surfaces as `undefined` and
   then a string throw, with the original error gone. In module code, awaiting
   a manager method inside a bare `catch {}` / `.catch(() => {})` likewise
   swallows *which* string failed; log the caught value if you need to debug.
3. **Never fetch entities from module initializers.** Every fetch waits on the
   `globalLock` key `'fullyReady'`, whose holder is the module-loading pass
   itself — calling `profileHandler.fetchOrCreate` / `guildHandler.fetchOrCreate`
   (or anything layered on them, e.g. `DynamicSelectSetting`'s `getFn`) during
   `init()` **deadlocks startup**. Do entity work in commands/events/ticks.
   Registration-only calls in initializers (`registerResolver`,
   `registerFlag`, `extendUser`, slash registration for already-known ids)
   are fine.
4. **String rejections + `new Promise(async …)` executors:** several manager
   and setting-type promises are built with async executors; a throw after an
   `await` inside one may never settle the outer promise. Prefer sequential
   `async/await` in your own code over wrapping manager calls in manual
   promise constructors.
5. **Save through the sanctioned paths:** settings writes go through
   `SettingsManager.setSetting` / `saveSetting` (`05-settings.md` §5); flags
   through `entity.flags.set` (queued save) — don't call `entity.data.save()`
   directly except where the awaitable/durability semantics are the point
   (`setSetting`, `awaitableSet`).
6. **Cache invalidation is the reload mechanism.** Guild settings reload only
   when `invalidateCache` runs; user profiles reload on `clearUserFromCache`
   or the 3h wholesale clear. If you mutate `data.settings`/`data.flags`
   behind the managers' backs, assume nobody sees it until then — and that
   `setSetting`'s rollback may fight your write.
