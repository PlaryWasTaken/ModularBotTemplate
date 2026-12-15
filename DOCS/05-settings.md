# 05 — Settings lifecycle

How a `Setting<T>` is declared, cloned per entity, loaded from the database,
edited through `/configurações`, and persisted. Sources: `settings/Setting.ts`,
`settings/DefaultTypes/*.ts` (13 files), `classes/managers/SettingsManager.ts`,
`getAllSettings` in `GuildManager.ts` / `UserManager.ts`,
`defaults/commands/settings.ts`. See also
`07-utils-types-and-open-issues.md` §5 (still-open settings caveats) and
`06-managers-entities.md` for the managers that load entities.

---

## 1. The `Setting<T>` contract (`settings/Setting.ts`)

### 1.1 Fields and hooks

| Member | Required? | Meaning |
|---|---|---|
| `name` | user-defined | Display name. `/configurações` looks settings up **by name**, not id. |
| `description` | user-defined | Shown in every editor embed. |
| `permission?: bigint` | user-defined, optional | Discord flag required to *edit* (fallback when permissions resolution is `unknown`/`abstained`, §4). |
| `id: string` | user-defined | DB key in the entity doc's `settings` Map; also the `Setting.<id>` permission path and the `settings.update.<id>` event. |
| `value?: T` | user-defined | **Runtime** value (post-`parse`). See the no-default-field rule below. |
| `type: string` | type-defined | e.g. `'boolean'`, `'arr'`. Purely descriptive — nothing dispatches on it. |
| `complex?: boolean` | type-defined | Marks types whose stored form differs from the runtime form and that need `parse`/`parseToDatabase` round-tripping (role, channel, arr, …). Informational; the hooks do the work. |
| `run(view)` | **required** | Interactive editor. Receives an `InteractionView`, resolves with the new runtime value. |
| `clone()` | **required** | Return a fresh instance of the same class with the same structure and value. Managers clone per entity (§3). |
| `parseToField?(value) => string` | optional | Display string for `arr`/`option` field lists and other composite UIs. |
| `parseToDatabase?(value) => unknown` | optional | Runtime → stored encoding. Applied by `defaultSaveMethod` (§5). |
| `parse?(stored, client, guildData, discordGuild, member?) => Awaitable<T>` | optional | Stored → runtime decoding at load time. |
| `load?(discordGuild, guildData, member?) => Awaitable<T>` | optional | Custom load. **Bypasses the `settings` Map entirely** (§3). |
| `save?(guild, value, member?) => Awaitable<boolean>` | optional | Custom save. Bypasses the default write path (§5). Return `false` to abort. |
| `condition?(guild, user) => Awaitable<boolean>` | optional | Availability gate: when falsy the setting is hidden from autocomplete and blocked in the editor (§4). **Awaited** everywhere (see §7.3). |

`BaseSettingStructure = { name, description, permission?, id, color? }` is the
constructor's first argument for all built-ins; each `DefaultType` extends it
with its own fields (`options`, `child`, `schema`, `filter`, …). Built-ins also
keep the whole structure on `this.structure` — `clone()` is
`new SameClass(this.structure, this.value)`.

### 1.2 The no-default-field rule

There is **no `default` field** on `Setting` or `BaseSettingStructure`. The
second constructor argument — the prototype instance's `value` at clone time —
*is* the default: a fresh clone starts with it, and the loader only overwrites
it when a stored entry exists (§3). Pass `undefined` (the common case) to mean
"unset until configured", or a concrete value to mean "default X". Do not
invent a `default:` property on the structure; nothing reads it.

### 1.3 ⚠ Global id namespace

`id` is **unique across all modules, guild settings and user settings alike**.
Loaders do `settingsMap.set(setting.id, setting)` over every module's settings
flat-mapped together — a collision silently overwrites one setting with
another, and both share one DB key (and one `Setting.<id>` permission path and
one `settings.update.<id>` event). Prefix ids with your module/feature name.
Names, by contrast, may repeat across scopes — the editor disambiguates with
the `guild:`/`user:` autocomplete prefixes (§4).

---

## 2. Declaration

A module initializer returns its prototypes:

```ts
export default async function init(client, moduleData, logger) {
  return {
    interfacer: { /* … */ },
    settings: [new BooleanSettingFile({ name: '…', description: '…', id: 'my-feature.enabled' }, false)],
    userSettings: [new StringSettingFile({ name: '…', description: '…', id: 'my-feature.greeting' })],
  }
}
```

`handlers/moduleHandler.ts` stores these arrays on the `Module` record.
Nothing reads a prototype's `value` at runtime except through `clone()` — the
prototypes themselves are never handed to commands. There is **no global
settings collection**: guild settings live in the guild doc's `settings` Map,
user settings in the per-guild-per-user profile doc's `settings` Map, both
keyed by `setting.id`.

---

## 3. Loading (per entity)

`GuildManager.getAllSettings` (guild settings from `module.settings`) and
`UserManager.getAllSettings` (user settings from `module.userSettings`) run
the same algorithm:

1. `setting = original.clone()` — a fresh instance per entity.
2. **Copy hooks from the original onto the clone:**
   `save`, `load`, `parse`, `parseToDatabase`, `condition`.
   `clone()` alone does not carry instance-assigned hooks (important for
   a `condition` attached by `createDependencies`, §6, or a `parse` assigned
   after construction). Class-defined hooks already exist on the clone;
   re-assigning them is harmless. `parseToField`, `run`, `type` and `complex`
   are **not** copied — they come from the clone's class.
3. If `setting.load` exists → `value = await setting.load(guild, data[, member])`
   and done. The `settings` Map is not consulted. Reserve this for settings
   whose value lives somewhere else entirely (paired with a custom `save`).
   Load errors are **not** caught — a throwing `load` fails entity construction.
4. Else read `data.settings.get(setting.id)`. The stored-entry check is
   `settingData != null` in **both** loaders, so stored `false`, `0` and `''`
   are honoured (the guild loader previously used truthiness and silently
   dropped them).
5. If a stored entry exists and `parse` exists →
   `value = await parse(stored, client, data, guild[, member])`. **Both
   loaders catch parse errors, log them (`Failed to parse setting …`), and
   keep the clone's prototype value.** One bad sub-value therefore degrades
   one setting, not the whole entity load.
6. If `parse` is absent, the raw stored value becomes `value`. If there is no
   stored entry at all, the clone keeps its prototype `value` (the effective
   default, §1.2).

Runtime reads are always `entity.settings.get(id)?.value` (`entity` = `Guild`
or `User` profile). Because `value` is the *runtime* form here (post-`parse`),
e.g. a `role` setting reads as an actual discord.js `Role` — most of the time.
The exception is right after a save (§5 caveat).

---

## 4. Editing via `/configurações` (`defaults/commands/settings.ts`)

Global slash command with one required autocomplete string option
`configuração`. No `setDefaultMemberPermissions` — authorization is in-handler:

1. **Scope-prefixed name lookup.** Autocomplete values are `guild:<name>` /
   `user:<name>`; the handler strips the prefix and searches only that
   collection. A plain name (programmatic invocation) searches both; found in
   both → `logger.crit` ("SUPER wrong") + developer-contact error. Found in
   neither → `Configuração não encontrada.. :(`. Lookup is by **name**.
2. **Permission.** `resolve('Setting.<id>', …)`:
   - `denied` → blocked, even for flag-holders (message: `Você não tem
     permissão para mudar essa configuração`).
   - `granted` → proceeds, bypassing `setting.permission`.
   - `unknown`/`abstained` → requires `setting.permission` (if declared) on
     the invoking member; no declared permission means anyone may edit.
3. **Condition gate.** `await setting.condition(guild, profile)` — awaited;
   falsy → `Essa configuração não está disponível no momento para você`.
   (Evaluation has a side effect for dependency-wrapped settings, §6.)
4. **Editor.** An invoker-only `InteractionView` with a **4-minute** timeout
   (timeout edits the message to `Tempo esgotado`). `result = await setting.run(view)`,
   then `saveSetting(...)` (§5). The saved boolean is ignored; exceptions from
   `run` propagate to the interaction dispatcher's error path.

**Autocomplete** builds candidates from both collections, awaiting each
setting's `condition` first (failing conditions are excluded — and, per §6,
may nullify dependent values as a side effect of merely listing). Labels are
`[Servidor] name` / `[Usuário] name`; user settings without a declared
`permission` default to `SendMessages` for the visibility check. Per setting:
`granted` → include; **`denied` → always excluded**; otherwise include only if
the member holds `setting.permission || Administrator`. With >24 candidates,
Fuse.js fuzzy search (limit 23) filters by name.

---

## 5. Saving

### 5.1 `saveSetting(setting, result, profile, isGuild, client)`

The editor's save entry point (also exported for programmatic reuse):

1. Snapshot `previousValue = setting.value`; set `setting.value = result ?? undefined`.
2. If `isGuild`, invalidate the guild settings cache **up-front** (before
   persisting — a failed save still invalidates).
3. Dispatch:
   - Custom `setting.save` present → `await setting.save(profile.guild, result, isGuild ? undefined : profile)`.
     ⚠ **Argument rule:** guild-scoped custom saves receive `undefined` as the
     3rd argument; only user-scoped saves receive the profile. Code that needs
     the acting user in a guild setting must get it another way.
   - Otherwise `defaultSaveMethod(client, isGuild ? profile.guild : profile, setting)`
     (Settings.ts): `setSetting(entity, setting.id, setting.parseToDatabase ? setting.parseToDatabase(setting.value) : setting.value)`.
4. Falsy save result → restore `previousValue`, return `false`.
   Throw → restore `previousValue`, rethrow.
5. Success → re-set `setting.value`, emit **`settings.update.<setting.id>`**
   with `(setting, profile)`, return `true`. Listen via
   `client.on('settings.update.my-feature.enabled', (setting, profile) => …)`.

### 5.2 `SettingsManager.setSetting(entity, settingId, value)` — the single write path

The only method of `client.settingsHandler` besides its constructor.
`defaultSaveMethod` is the normal caller; custom `save` hooks that persist to
the `settings` Map should go through here too rather than writing the Mongoose
Map directly.

- Missing setting in `entity.settings` → return `false` (nothing written).
- Writes `settings.<id>` on the entity doc: `value === undefined` **deletes**
  the key (clearing a setting = deleting its entry, so the next load falls
  back to the prototype default); otherwise `Map.set`, then `markModified(path)`.
- `await entity.data.save()` — a **direct** document save (not the entity's
  queued `save()`, §06), so durability is awaitable by the caller.
- On error: roll the Map back to the previous entry (or delete if there was
  none), `unmarkModified` if the path wasn't already modified, and rethrow.
- On success: `settingObj.value = value` — the value **as passed in**, i.e.
  the **DB-encoded** form (post-`parseToDatabase`).
  ⚠ **Documented caveat:** for complex types the in-memory `value` now holds
  the encoded representation (a raw role id string instead of a `Role`,
  a JSON embed config instead of an `EmbedBuilder`, a raw array of ids, …)
  until the entity is reloaded and `parse` runs again. The cache invalidation
  below means the *next fetch* re-parses; but the `Guild`/`User` wrapper you
  already hold keeps the encoded value. Do not "fix" this by parsing in
  `setSetting` — parsing needs client/guild/member context it doesn't have.
  If you read `value` immediately after saving in the same handler, expect the
  encoded form for complex types.
- Invalidates caches: `profileHandler.clearUserFromCache(id, guild)` for
  users, `guildHandler.invalidateCache(id)` for guilds. Returns `true`.

---

## 6. `createDependencies(dependency, settings[])`

`settings/Setting.ts`. Makes settings editable only while a boolean guild
setting is on:

```ts
const enabled = new BooleanSettingFile({ …, id: 'feature.enabled' }, false)
const dependent = new RoleSettingFile({ …, id: 'feature.role' })
createDependencies(enabled, [dependent])
```

Semantics:

- Wraps each setting's `condition`: captures the old condition, then
  `dependencyOn = !!guild.settings.get(dependency.id)?.value` (note: always
  read from the **guild** settings, so the dependency must be a guild setting).
- **In-memory nullification:** when the dependency is off, the wrapped
  condition sets `value = undefined` on the dependent setting's clone in both
  `guild.settings` and (if a user is passed) `user.settings`, so runtime
  readers see `undefined`. This is deliberately in-memory only — the DB value
  is untouched and is restored on the next settings reload / cache
  invalidation (e.g. toggling the dependency back on through
  `/configurações` invalidates the guild cache via `saveSetting`).
- **Timing:** nullification happens **when the condition is evaluated** —
  during `/configurações` autocomplete listing and the pre-editor gate — not
  continuously, and not at load. A dependent value loaded while the dependency
  was on stays readable until the next condition evaluation flips the
  dependency off. Returns `dependencyOn && (oldCondition ? await oldCondition(guild, user) : true)`.
- Call it **once**, on the prototype instances, before/with declaration.
  Wrapping twice stacks conditions (and nullifies twice — harmless but
  confusing). The wrapped condition is an instance hook, so the managers'
  hook-copy (§3 step 2) is what carries it onto per-entity clones.

---

## 7. The 13 built-in types (`settings/DefaultTypes/`)

Common pattern: constructor `(structure, value?)`, `run(view)` drives an
`InteractionView`, `clone()` returns `new SameClass(this.structure, this.value)`.
None define `load`/`save`/`condition` themselves. `complex: false` types store
the runtime value raw (no `parse`/`parseToDatabase`); `complex: true` types
round-trip through those hooks. `parseToField` exists on role, member,
channel, embed, option, and (via `overrides ?? child`) inside arr.

| File / class | `type` · complex | Runtime value | Editor UX | Validation | Timeout behaviour | DB encoding (`parseToDatabase` ⇄ `parse`) | `parseToField` |
|---|---|---|---|---|---|---|---|
| `boolean.ts` `BooleanSettingFile` | `boolean` · false | `boolean` | Ativar/Desativar buttons (current state disabled); **any** click resolves `!value` | — | View timeout → resolves current value | raw | — |
| `number.ts` `NumberSettingFile` | `number` · false | `number` | Definir button → type in channel (message, ≤30s) | `parseInt`; NaN → error embed, then **automatically re-prompts in a loop** (each attempt gets a fresh 30s) | 30s message timeout → resolves current value; never clicking Definir leaves `run` unsettled until view end | raw | — |
| `string.ts` `StringSettingFile` | `string` · false | `string` | Definir button → type in channel ≤30s; message deleted on capture | Optional structure `filter {fn, error, footer?}`; failure re-shows the Definir button | 30s message timeout → resolves current value and destroys view; never clicking Definir leaves `run` unsettled | raw | — |
| `stringModal.ts` `StringModalSettingFile` | `string` · false | `string` | Definir button → Discord **Modal** (`configText` paragraph input, required, minLength 1) | Same optional `filter` | View timeout before submit → resolves current value (settled-guard); empty submit → resolves current; filter fail → back to buttons | raw | — |
| `select.ts` `SelectSetting` | `select` · false | `string[]` | StringSelectMenu mode (default; `min`/`max` default 1) or Button mode (one button per option, single-choice forced) | `>25` options → warning + truncated to 24 (select) / `>19`→19 (button); button mode clamps `min`/`max` to 1 | No timeout handling — promise stays pending if the view times out before selection | raw | — |
| `dynamicSelect.ts` `DynamicSelectSetting` | `dynamicSelect` · false | `string[]` | Same two modes as `select`, but options are fetched **at `run()`** via structure `getFn(user)` (user loaded via `profileHandler.fetchOrCreate`) | Same truncation warnings; select mode also clamps `min`/`max` to `options.length` | Same as `select` (no timeout handling) | raw | — |
| `option.ts` `OptionSettingFile` | `option` · true | `{optionId: string, value: unknown}` | StringSelectMenu (one entry per option, label = sub-setting `name`, value = sub-setting `id`); picking one runs that option's own editor on a cloned view + cloned sub-setting | `>25` options → warning + truncated to 25; empty options → reject | Timeout during selection → resolves current value; sub-editor cancel (reject, or resolves `undefined` like `channel`) → back to selection | Through the **picked option's** `parseToDatabase`/`parse`; unknown/missing `optionId` stored/returned as-is | Delegates to picked option's `parseToField` (try/catch with fallback), else `optionName: value` / `optionId: value` |
| `role.ts` `RoleSettingFile` | `role` · true | discord.js `Role` | `RoleSelectMenuBuilder` immediately (`min`/`max` default 1) | — | View timeout → **rejects** (no argument) | `value.id` ⇄ cache-or-fetch role (missing → `undefined`) | `Nome: …\nMenção: <@&id>` |
| `member.ts` `MemberSettingFile` | `member` · true | `GuildMember` | `UserSelectMenuBuilder` immediately | — | View timeout → **rejects** | `value.id` ⇄ cache-or-fetch member; ⚠ `parse` **rejects `'Membro não encontrado'`** if the member is gone — the loader's catch (§3) keeps the prototype value instead | `Nome: …\nMenção: …\nID: …` |
| `channel.ts` `ChannelSettingFile` | `channel` · true | `GuildBasedChannel` | `ChannelSelectMenuBuilder` (`channelTypes`, default `[GuildText]`) | — | View timeout → resolves **`undefined`** (see note below) | `value.id` ⇄ `channels.fetch` (missing → `undefined`) | `Nome: …\nID: …` |
| `arr.ts` `ArraySetting` | `arr` · true | array of child runtime values | Paginated editor (`createPaginator`, 24/page): **Adicionar** runs the cloned child editor for a new element; select an index → edit it; **Remover** (select-then-remove flow; single-element case splices immediately); **Confirmar** resolves the array. Structure: `{child, overrides? {parseToField?, embed?, updateFn?}}` | Child cancel/falsy result keeps the list unchanged (see note) | No timeout handling — Confirmar is the only settle | Per-element through child's `parseToDatabase`/`parse`; **elements whose parse resolves falsy are dropped** on load | `overrides.parseToField ?? child.parseToField`, else object dump / string coercion |
| `embed.ts` `EmbedSettingFile` | `embed` · true | discord.js `EmbedBuilder` | Delegates entirely to `util/components/EmbedCreatorComponent` (`EmbedCreator`), seeded with `this.value?.data` | Creator failure → reject | Creator's own flow | `value.toJSON()` ⇄ `new EmbedBuilder(config)` | `Título: …\nDescrição: …` (55-char truncated) |
| `complex.ts` `ComplexSettingClass` (default export) | `complex` · true | `Record<string, any>` | One button per `schema` key (≤4 rows of 5 = ≤20 keys; optional keys Secondary) + Confirmar. Structure **requires** `updateFn: (partial) => EmbedBuilder` for the live preview. Clicking a key runs the sub-setting's editor on a cloned view | Confirm blocked until `checkFilledSchema` passes (§7.1) | No timeout handling; sub-editor rejections are swallowed (value unchanged) | Per-key through sub-setting hooks (keys without hooks stored raw). `parse` has no per-key catch — one failing key fails the whole parse (loader keeps prototype) | — |

### Notes on individual types

- **`option`** is a meta-setting over **heterogeneous** sub-settings: options
  may be different types (`boolean`, `role`, `string`, …) mixed in one list.
  The saved `{optionId, value}` records *which* option was picked (by the
  sub-setting's `id`) plus its runtime value. When the same option is picked
  again, its previous `value` is preset. Sub-setting hooks are copied onto the
  clone with `copySettingHooks` (save/load/parse/parseToDatabase/parseToField/
  condition), because instance-assigned hooks would otherwise be lost — the
  only built-in that does this. The cancel check is explicitly
  `result === undefined`, so legitimate `false`/`0` results from a
  boolean/number option are saved, not treated as cancels.
- **Timeouts that "resolve current" still save.** boolean/string/stringModal/
  number timeouts resolve with the existing value, so `saveSetting` re-persists
  it (DB write + cache invalidation + `settings.update` emission). Semantically
  "no change", mechanically a save. If the current value is `undefined`, the
  save deletes the DB entry — same effect.
- **`channel` timeout at top level:** `run` resolves `undefined`, and
  `saveSetting` converts that to a `parseToDatabase(undefined)` call via
  `defaultSaveMethod`, which throws (`value.id` on `undefined`). `saveSetting`
  restores the previous value and rethrows; the `/configurações` handler has no
  catch, so the dispatcher reports an error instead of saving. Inside
  `option`/`arr`, `undefined` is the intended "cancel" signal — the awkwardness
  is only at top level. (By contrast, role/member timeouts *reject*, so no save
  is attempted at all.)
- **`arr` editing is per-element on clones:** add/edit run `child.clone()` on a
  cloned view. A child whose editor resolves falsy (`false`, `0`, `''`,
  `undefined`, rejection) is treated as cancel (`if (!result) return`) — don't
  use `arr` of booleans/numbers expecting `false`/`0` elements to stick.
  Instance-assigned hooks on the child are *not* copied (unlike `option`), so
  rely on class hooks or `option` for that. On load, elements that parse to
  `undefined`/reject are dropped entirely.
- **`complex` sub-editors run on the schema's own setting instances** (not
  clones): `run` mutates `schema[key].value` to preset the current value, so
  falsy current values (`0`, `false`, `''`) are *not* preset
  (`if (current[key]) setting.value = current[key]`). Instance hooks set on
  schema entries survive (same objects); class hooks work as usual.

### 7.1 `checkFilledSchema` — current semantics (read before relying on it)

```ts
// complex.ts
if (!((v !== undefined && v !== null) && !optional && v !== 0)
    && !optional && v !== 0) return false   // ⇒ key counts as UNfilled
```

Net effect for a **required** key: it counts as filled iff the value is
neither `undefined` nor `null` — with `0` counting as filled via the explicit
trailing `!== 0` clause. Optional keys (`optionals` list) never block confirm.

⚠ **Caveat:** `false` and `''` (and `0`, `[]`, …) count as *filled*. The check
cannot distinguish "user deliberately set this to `false`/empty" from "editor
ran and returned the default". For a boolean sub-setting whose off-state is the
point (e.g. a message-role feature flag inside a complex setting), confirming
without touching the button already passes — and after touching it once,
`false` still passes. If a required sub-field must be *non-trivially* set
(non-empty string, non-null role), enforce that in the sub-setting's own
validation or a custom `updateFn` gate, not here.

---

## 8. Authoring guide

### 8.1 Choosing a type

| You need… | Use |
|---|---|
| On/off toggle | `BooleanSettingFile` |
| Free text typed in channel | `StringSettingFile` (+ optional `filter`) |
| Free text without polluting the channel | `StringModalSettingFile` |
| Integer | `NumberSettingFile` (note: `parseInt`, no range checks) |
| Pick from a fixed list | `SelectSetting` (StringSelectMenu for multi, Button for single-tap) |
| Pick from a per-user computed list | `DynamicSelectSetting` (`getFn(user)`) |
| One role / one member / one channel | `RoleSettingFile` / `MemberSettingFile` / `ChannelSettingFile` |
| A list of any of the above | `ArraySetting` with `child` = a prototype of that type |
| A discord embed | `EmbedSettingFile` |
| Several heterogeneous fields edited together | `ComplexSettingClass` (requires `updateFn`) |
| Exactly one of several alternative shapes | `OptionSettingFile` ( heterogeneous `{optionId, value}`) |

### 8.2 Custom `Setting` implementation checklist

1. Implement `Setting<T>`: set `name`, `description`, `permission?`, `id`,
   `type`, `complex`, `value?`; keep the constructor structure on
   `this.structure`.
2. `run(view)` must settle its promise on every path a user can take —
   including view timeout — or the `/configurações` invocation hangs until
   the dispatcher gives up. Pick a deliberate timeout semantic: resolve
   current (boolean/string pattern), resolve `undefined` (channel pattern,
   see the top-level caveat in §7), or reject (role/member pattern).
3. `clone()` must return a **new instance of the same class** carrying both
   the full structure **and the current `value`**
   (`new MySetting(this.structure, this.value)`). Any extra instance state the
   editor or hooks need (`options`, `child`, `schema`, `filter`, …) must be
   re-derivable from `structure` or copied in `clone()` — the managers only
   copy the five hooks (§3 step 2), never your custom fields.
4. If your stored form ≠ runtime form, set `complex = true` and implement
   both `parseToDatabase` (runtime → stored) and `parse` (stored → runtime,
   may be async). They must round-trip, including for `undefined` inputs
   where plausible (`complex` calls sub-`parseToDatabase` with possibly
   `undefined` values).
5. `parseToField` is only needed if the setting can appear inside `arr`/
   `option` lists.
6. Hooks you assign **after** construction (e.g. `condition` via
   `createDependencies`) survive per-entity loading because the managers copy
   them — but they do **not** survive `clone()` inside `arr`/`complex`
   sub-editors. If a sub-setting needs instance hooks there, use `option`
   (which copies them) or put the logic in the class.
7. Give the setting a globally unique `id` (§1.3).

### 8.3 Common mistakes

- **Expecting a `default` field.** There isn't one — the prototype `value`
  passed to the constructor is the default (§1.2).
- **`id` collisions across modules** (or between a guild and a user setting).
  One global namespace; collisions corrupt lookup, permissions and events.
- **`load` bypassing the DB unintentionally.** A `load` hook skips the
  `settings` Map completely. If you only meant "transform on the way in", you
  want `parse`. Pair custom `load` with custom `save`, and remember the
  manager copies both onto clones.
- **Assuming async `condition` is fire-and-forget.** `condition` is typed
  `Awaitable<boolean>` and is **awaited** in both the editor gate and
  autocomplete — an async condition works, and a slow one slows autocomplete
  for every candidate. Conditions with side effects (dependency nullification,
  §6) fire during mere listing.
- **Mutating a prototype's `value` at runtime.** Prototypes are cloned per
  entity; reads must go through `entity.settings.get(id)?.value`. Mutating the
  prototype only changes what *future clones* start with.
- **Reading `value` right after a save and expecting the runtime type.** After
  `setSetting`, complex values are DB-encoded in memory until reload (§5.2).
- **Relying on `false`/`0`/`''` being "unset".** Stored falsy values load
  correctly (`!= null`, §3), `option` preserves them, but `arr` drops falsy
  edit results and `complex` treats them as filled (§7) — know which
  container you're inside.
