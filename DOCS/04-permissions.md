# 04 — Permissions system (canonical deep reference)

> Read this before touching permission code: adding a resolver, gating a command/setting/feature,
> changing `Permissions`/`PermissionsManager`/`PermissionCompilation`, or debugging "why was X
> allowed/denied?". It describes the code as written, not the intent. Where older docs disagree
> with the code, the code wins (flagged inline).

## 0. Source map

| File | Role |
|---|---|
| `classes/managers/PermissionsManager.ts` | Resolver registry + resolution engine (`resolve`, `resolveSubjects`, `resolveMeta`, `getMemberMeta`). Instantiated as `client.permissionHandler` in `index.ts`. |
| `classes/structs/Permissions.ts` | The runtime tree struct: `permissions`, `resolverConfigs`, `activeIds`; `set`/`get`/`getEndNode`/`getOrCreatePath`; `isEndNode`. One instance per guild, held on the `Guild` struct as `guild.permissionOverrides`. |
| `util/PermissionCompilation.ts` | Types (`MetaValue`, `MetaMap`, `ResolverConfig`, `OverrideConfig`, `PermissionEntry`, `ResolverConfigStore`, `ActiveResolverIds`) + `compileOverrides` (YAML → tree) and `decompilePermissions` (tree → YAML). |
| `util/parsingRelated.ts` | `parseToDatabase` / `parseFromDatabase`: nested `Map` ⇄ nested `[key, value]` entry arrays (DB encoding). |
| `util/permissionCompute.ts` | `permissionComputeProfile(node, user, channel, basePermission?)` — boolean convenience policy. |
| `defaults/permissionNamespaces.ts` | The 8 built-in resolvers + helpers (`parseDuration`, `compareNumeric`, `snowflakeToTimestamp`). Registered in `index.ts` (before modules load). |
| `defaults/commands/permissions.ts` | `/permissões setar|listar|avaliar` — the only supported admin write path. Exports `tryParseYAML`. |
| `defaults/commands/help.ts` | `/ajuda` — `canSee()` visibility filtering + permission debug embed. |
| `defaults/commands/settings.ts` | `/configurações` — `Setting.<id>` resolution in handler and autocomplete. |
| `defaults/events/messageCreate.ts` | Text dispatcher (`runCommand`) — `Commands.<name>` resolution, once per invocation. |
| `defaults/events/interactionCreate.ts` | Slash dispatcher — deliberately **no** permission resolution (§9.5). |
| `classes/structs/Guild.ts` | Hydration: builds `permissionOverrides` from the guild doc fields in the constructor. |
| `classes/structs/User.ts` | `getMeta(channel)` passthrough to `getMemberMeta`. |
| `index.ts` | Constructs `PermissionsManager` and registers the 8 built-ins with their default weights. |
| `types.d.ts` | `RecursiveMap<T>`, `OverrideNode`, `PermissionOverrideTree`, `PermissionNode` (legacy resolver signature type). |
| `handlers/moduleHandler.ts` | Base guild schema: `permissionsOverrides: Array`, `permissionsResolverConfigs: Array` (both default `[]`). |
| [07-utils-types-and-open-issues.md](07-utils-types-and-open-issues.md) §5 | Still-open permissions caveats (tie-break comparator, config-only `activeIds`) from the retired survey — see also §12 below. |

---

## 1. Mental model

Three orthogonal concepts. Almost every confusion with this system comes from conflating them.

| Concept | Question it answers | Examples |
|---|---|---|
| **Subject** (resolver ID) | *Who/what matches right now?* A dotted string; first segment is a registered namespace, the rest are its arguments. | `Role.111…`, `User.333…`, `Channel.222…`, `JoinDate.gte.30d`, `Time.hour.22-06`, `ProjectRole.editor` (example module namespace) |
| **Path** (permission path) | *What capability is being asked about?* A dotted string naming a capability, independent of subjects. | `Commands.prune`, `Setting.<settingId>`, `Help.Commands.prune`, `Moderation.AllowBypass.Ban`, `Projects.CanCreate` |
| **Effect** | *Allow or deny?* Attached to a (subject, path) pairing, never to a subject or path alone. | the same `Role.111` may **allow** `Commands.prune` and **deny** `Commands.ban` |

A resolver function itself only answers "does this subject match this member+channel right now?"
(`Promise<boolean>`). Allow/deny semantics live entirely in the manager/tree, never in the resolver.

### 1.1 Two shapes, and why

The same rule set exists in two inverted shapes:

| | Authored (YAML) shape | Runtime/DB shape |
|---|---|---|
| Type | `OverrideConfig[]` (`util/PermissionCompilation.ts`) | `PermissionOverrideTree` + `ResolverConfigStore` |
| Organised by | **Subject** (resolver-centric): one entry per subject, listing every path it allows/denies | **Path** (path-centric): one leaf per path, listing every subject allowed/denied on it |
| `{id, weight?, allow[], deny[], meta?}` per subject | `{allow: subjectId[], deny: subjectId[]}` per path leaf |
| Who produces/consumes it | Humans/admins via `/permissões`, `decompilePermissions` | `compileOverrides`, `PermissionsManager.resolve`, MongoDB |

Why two shapes:

1. **Authoring ergonomics.** A guild admin thinks per-subject: "Staff role may run prune and ban;
   this specific user gets a shorter cooldown." One `OverrideConfig` per subject groups its
   `weight`/`meta` (which are per-subject properties) with all its paths. Writing path-centric
   YAML would force repeating `weight`/`meta` at every leaf or inventing references.
2. **Lookup ergonomics.** At runtime the question is always "for *this path*, which subjects
   match this member?" Walking a path tree (`Commands → prune → leaf`) is O(depth + matches).
   Scanning every subject's allow/deny lists on every check would be O(all rules) per check and
   would need a fresh scan per path queried.
3. **Compilation is the inversion.** `compileOverrides` transposes the authored list into the
   path tree once, at save time; `decompilePermissions` transposes back for export. The two are
   inverse enough to round-trip through `/permissões listar` → edit → `setar` (§10), but not
   byte-stable (ordering normalised, see §4.2).

```
Authored (per subject)                Compiled (per path)
─────────────────────────             ─────────────────────
Role.111 ──allow──► Commands.prune    Commands.prune ──allow──► [Role.111, User.333]
         ──allow──► Commands.ban      Commands.ban   ──allow──► [Role.111]
User.333 ──allow──► Commands.prune    Commands.*     ──allow──► [Role.111]   (wildcard leaf)
                                  resolverConfigs: Role.111 → {weight: 80, meta: {…}}
                                         User.333 → {weight: undefined, meta: {…}}
```

### 1.2 The four outcomes (preview — details in §9)

`resolve()` returns `{status, meta}` where `status` is one of:

| Status | Meaning |
|---|---|
| `granted` | Path exists; a matching **allow** rule won. |
| `denied` | Path exists; a matching **deny** rule won. |
| `unknown` | Path does not exist in the tree at all (no exact node, no wildcard ancestor). |
| `abstained` | Path exists (exact or wildcard), but **no** subject matched any entry on it. |

The manager never decides what `unknown`/`abstained` *mean*. Each caller applies its own
fallback (§9) — this is deliberate design, not an omission, and the single most important thing
to internalise before writing a new gated feature.

---

## 2. Authored shape: `OverrideConfig`

Defined in `util/PermissionCompilation.ts`:

```ts
export interface OverrideConfig {
    id: string;        // resolver ID: "Role.123", "Titles.active.yumeko"
    weight?: number;   // explicit weight, overrides resolver default
    allow: string[];   // permission paths
    deny: string[];    // permission paths
    meta?: MetaMap;    // pure data, no reserved keys
}
```

| Field | Required by `/permissões setar` validation? | Notes |
|---|---|---|
| `id` | Yes (truthy) | The subject. Group entries by `id` in YAML — see the last-wins caveat in §4.1. |
| `allow` / `deny` | Yes (`Array.isArray`) | Each element is a permission **path** string. May both be empty (config-only override, §4.1/§4.2). |
| `weight` | No | Per-subject weight; overrides the namespace default at resolution time. `0` is a real value (explicitly ≠ undefined, §8.3). |
| `meta` | No | `MetaMap`: `Record<string, string \| number \| boolean \| undefined>`. Pure data bag (see §8); there are no reserved keys — `weight` is *not* part of `meta`, it is a sibling field. |

Minimal valid file (what `setar` requires — a top-level `overrides` array):

```yaml
overrides:
  - id: "Role.123456789012345678"
    allow: [Commands.prune]
    deny: []
```

---

## 3. Runtime data model: the tree

`types.d.ts`:

```ts
type RecursiveMap<T> = Map<string, RecursiveMap<T> | T>
type OverrideNode = { allow: string[], deny: string[] }   // resolver IDs
type PermissionOverrideTree = RecursiveMap<OverrideNode>
```

`classes/structs/Permissions.ts` wraps this:

```ts
class Permissions {
    logger: Logger
    permissions: PermissionOverrideTree      // the RecursiveMap tree
    resolverConfigs: ResolverConfigStore     // Map<resolverId, {weight?, meta?}>
    activeIds: ActiveResolverIds             // Set<resolverId> to actually evaluate
}
```

### 3.1 Branches vs leaves — `isEndNode`

> **A node is a leaf iff it is NOT a `Map`.** `isEndNode(node) = !(node instanceof Map)`.

- Branch nodes are `Map<string, node>` keyed by path segment.
- Leaf nodes are plain objects `{allow: string[], deny: string[]}` containing **resolver IDs**.

Leaf detection is purely structural (`instanceof Map`), which is what makes the DB encoding
work: `parseToDatabase` recurses exactly while values are `Map`s (§5.1).

### 3.2 Wildcard `*` — must be a **leaf**

A wildcard entry `Commands.*` is stored as: branch `Commands` → key `"*"` → **leaf**
`{allow, deny}`. The `*` key's value must be a leaf object, **not** a branch `Map`.

- `PermissionsManager.collectMatches` only considers `current.get("*")` when
  `isEndNode(wildcardEntry)` — a `*` **branch** is silently ignored by resolution.
- The legacy `Permissions.get()` copies `current.get("*")` into `lastGlobal` typed as
  `OverrideNode` without checking; `getEndNode()` then filters it out because a `Map` is not an
  end node — so a branch wildcard yields nothing via either route.

Concretely: to grant "all `Commands.*`", author the path `Commands.*` (which compiles to the
`*` leaf under `Commands`). Do **not** author `Commands.*.prune` expecting a wildcard branch —
that creates `Commands → * (Map) → prune (leaf)`, which resolution never consults as a wildcard
(it would only be reached by literally resolving the path `Commands.*.prune`).

### 3.3 `Permissions` methods

#### `set(permission, {allow, deny})` — write a leaf

Splits the path on `.`, pops the last segment, creates branch `Map`s for every preceding
segment as needed, then sets the last segment to the `{allow, deny}` object — **overwriting
whatever was there**, including an entire branch subtree if one existed at that key. Single-segment
paths set directly on the root. Empty path (no last segment) logs a warning and returns.

```ts
perms.set("Commands.prune", { allow: ["Role.111"], deny: [] })
// root Map ──"Commands"──► Map ──"prune"──► { allow: ["Role.111"], deny: [] }
```

⚠ `set()` only touches the tree. It does **not** update `activeIds` or `resolverConfigs`, so a
subject introduced solely via `set()` will not be evaluated by `resolveSubjects` (which iterates
`activeIds`) until a fresh `Permissions` is constructed. See §11.3.

#### `get(permission, strict = false)` — legacy nearest-wildcard lookup

⚠ **Not used by `PermissionsManager`** (resolution uses its own walk, §7.2). It exists for
callers like `getEndNode` and the `/ajuda` debug embed. Behaviour:

- Walks segments left→right, tracking `lastGlobal`: whenever the exact segment is missing at a
  level but a `"*"` key exists there, `lastGlobal` becomes that `*` value (cast to `OverrideNode`,
  unchecked).
- If a segment is missing and no `*` exists at that level → `undefined`.
- If the walk runs off the end (`!current`) → returns `lastGlobal` (nearest recorded wildcard).
- If it hits a leaf mid-path (`isEndNode(current)`) → `undefined` (path continues past a leaf).
- Final segment: if the node is missing → `strict ? undefined : lastGlobal`; if it is a **branch**
  `Map` → `lastGlobal` (no leaf at the exact path, fall back to nearest wildcard);
  if it is a leaf → that leaf.

So non-strict `get("Commands.prune")` returns the `Commands.prune` leaf if present, else the
`Commands.*` leaf if present, else `undefined`. `strict=true` suppresses the wildcard fallback
at the final segment (used by the compiler, §4.1, so compilation never merges a rule into a
wildcard leaf by accident).

#### `getEndNode(permission, strict?)` — leaf or nothing

Thin wrapper: `node = get(...)`; returns it only if `isEndNode(node)`, else `undefined`.
Used by `compileOverrides` (strict), and by `/ajuda`'s debug embed (`getEndNode(permPath)` with
no strict flag — so it shows the wildcard leaf's rules when no exact leaf exists; know this
before trusting the "Todas as regras configuradas" field).

#### `getOrCreatePath(permission)` — build/create a **branch** path

Creates a `Map` for **every** segment including the last, and returns the branch `Map` at the
end (an empty `Map` for a brand-new path). Contrast with `set()`: `getOrCreatePath("Commands.prune")`
ends in a branch keyed `prune`, not a leaf. Suitable for callers that then populate children;
beware mixing the two conventions at the same key (a `Map` where a leaf was expected is treated
as a branch by every reader).

#### Constructor & `activeIds` derivation

```ts
new Permissions(logger, permissionsTree, resolverConfigs = new Map())
```

`activeIds` is derived by `extractActiveIds`: union of every `allow`/`deny` ID in every leaf of
the tree **plus every key of `resolverConfigs`**. This union is why config-only overrides
(subjects with `weight`/`meta` but no allow/deny paths) still get evaluated after a reload —
contrast the compiler caveat in §4.1.

---

## 4. Compilation / decompilation — `util/PermissionCompilation.ts`

### 4.1 `compileOverrides(overrides, logger): Permissions` — step by step

```
tree = new Permissions(logger, new Map())   // empty root branch
resolverConfigs = new Map()                 // id → {weight, meta}
activeIds = new Set()

for each override in overrides:             // in authored order
    1. if override.weight !== undefined || override.meta:
           resolverConfigs.set(override.id, {weight: override.weight, meta: override.meta})
    2. for each path in override.allow:
           activeIds.add(override.id)
           existing = tree.getEndNode(path, strict=true)
           if !existing: tree.set(path, {allow: [id], deny: []})
           else if id ∉ existing.allow: existing.allow.push(id)     // dedupe
    3. for each path in override.deny:     // same, mirrored
           activeIds.add(override.id)
           existing = tree.getEndNode(path, strict=true)
           if !existing: tree.set(path, {allow: [], deny: [id]})
           else if id ∉ existing.deny: existing.deny.push(id)       // dedupe

tree.resolverConfigs = resolverConfigs      // assigned after construction…
tree.activeIds = activeIds                  // …overwriting the ctor-derived set
return tree
```

Notes and edge cases:

- **Strict lookup matters.** `getEndNode(path, true)` means "only the exact leaf at this path".
  Without strict, compiling `Commands.prune` while a `Commands.*` wildcard leaf exists could
  return the wildcard leaf and merge the rule into it. With strict, a missing exact leaf results
  in a fresh `Commands.prune` leaf via `tree.set`.
- **Dedupe** is per-leaf, per-list: duplicate `(id, path)` pairs in YAML collapse. The same ID
  may still end up in both `allow` and `deny` of the same leaf if authored so — resolution then
  sees two matches (§7.3).
- **Config capture is per-occurrence, last-wins.** If the same `id` appears in multiple
  `OverrideConfig` entries, step 1 *overwrites* `resolverConfigs[id]` each time (a later entry
  without weight/meta leaves the earlier entry untouched — the `if` guard). Group by `id` in
  YAML to avoid surprises; there is no merging of weight/meta across duplicate entries.
  The `allow`/`deny` paths from all entries *do* union into the tree.
- ⚠ **Known caveat — config-only overrides lose `activeIds` *in the compiled object*.**
  `activeIds.add(id)` happens only inside the allow/deny loops. An override with `weight`/`meta`
  but empty `allow`+`deny` lands in `resolverConfigs` but **not** in the returned
  `tree.activeIds` (which is manually overwritten at the end, discarding the constructor-derived
  set that *would* have included it). Practical impact is narrow because the only production
  caller, `/permissões setar`, immediately rebuilds via
  `new Permissions(logger, perms.permissions, perms.resolverConfigs)` (§5.3), whose constructor
  re-derives `activeIds` as tree-IDs ∪ config-keys — restoring config-only subjects. But
  `perms.activeIds.size` in the success reply undercounts them (§10.1), and anyone calling
  `compileOverrides` and using the result directly (tests, scripts) will silently not evaluate
  config-only subjects. If you touch this function, either add config keys to `activeIds` in
  step 1 or stop overwriting `tree.activeIds` at the end.

### 4.2 `decompilePermissions(tree, resolverConfigs): OverrideConfig[]` — the inverse

- Depth-first walk of the tree building a full path per leaf (`path ? path.branch : branch`).
- For each leaf ID (allow, then deny): lazily create that subject's `OverrideConfig` on first
  encounter, seeding `weight`/`meta` from `resolverConfigs.get(id)` (both may be `undefined` —
  the keys are present with `undefined` values, which `yaml.stringify` omits), then push the path.
- Afterwards, for every `resolverConfigs` entry not yet seen, append a config-only
  `{id, weight, allow: [], deny: [], meta}` — **this is how config-only overrides survive a
  round-trip** even though §4.1's `activeIds` caveat drops them from evaluation in the compiled
  object.
- Ordering: subjects appear in first-encounter DFS order of the tree (Map insertion order);
  config-only subjects are appended last, in `resolverConfigs` order. A `listar` → edit →
  `setar` round-trip therefore preserves semantics, not textual order/grouping. `weight: undefined`
  / absent `meta` differences are normalised away by YAML serialisation.

---

## 5. Storage & hydration

### 5.1 DB encoding — two separate fields on the guild document

Base guild schema (`handlers/moduleHandler.ts`): `permissionsOverrides: Array` and
`permissionsResolverConfigs: Array`, both default `[]`. There is no permissions data on user docs.

**`permissionsOverrides`** — the tree, encoded by `parseToDatabase` (`util/parsingRelated.ts`):

```ts
function parseToDatabase(map: RecursiveMap<T>): [string, T][] {
    // for each [key, value]: if value instanceof Map → [key, parseToDatabase(value)]
    //                        else                  → [key, value]   (leaf object as-is)
}
function parseFromDatabase(array: [string, T][]): RecursiveMap<T> {
    // mirror image: if value instanceof Array → recurse into a new Map, else leaf as-is
}
```

A tree `Commands → prune → {allow:["Role.1"], deny:[]}` plus a root wildcard leaf encodes as:

```json
[["Commands", [["prune", {"allow": ["Role.1"], "deny": []}],
               ["*",     {"allow": ["User.2"], "deny": []}]]]]
```

Detection is symmetric and purely structural: subdivision is driven by `instanceof Map` on the
way out and `instanceof Array` on the way back in. Leaves are stored verbatim (Mongoose `Array`
/Mixed field — objects/arrays inside pass through). Corrupt shapes (e.g. a leaf that is an array)
will round-trip into nonsense; nothing validates this on load.

**`permissionsResolverConfigs`** — plain entry array, no recursion:

```ts
[...perms.resolverConfigs.entries()]   // → [["Role.1", {weight: 80, meta: {cooldown: 30}}], …]
new Map(guildData.permissionsResolverConfigs || [])
```

### 5.2 Hydration — `Guild` constructor

```ts
this.permissionOverrides = new Permissions(
    client.logger,
    parseFromDatabase(guildData.permissionsOverrides || []),
    new Map(guildData.permissionsResolverConfigs || []),
)
```

One `Permissions` instance per `Guild` wrapper. The constructor derives `activeIds` (§3.3), so a
freshly loaded guild evaluates config-only subjects correctly. The in-memory `Permissions` object
**is** the runtime cache — `PermissionsManager` keeps no cross-request cache of its own (§7.1).

### 5.3 Save flow — `/permissões setar` (the canonical write path)

Order of operations (full UI detail in §10.1):

```
compileOverrides(parsed.overrides, logger) → perms        (pure; no state touched yet)
previous = guild.permissionOverrides
try {
    guild.data.permissionsOverrides       = parseToDatabase(perms.permissions)
    guild.data.permissionsResolverConfigs = [...perms.resolverConfigs.entries()]
    await guild.data.save()                                   // direct Mongoose save, NOT guild.save() queue
    guild.permissionOverrides = new Permissions(logger, perms.permissions, perms.resolverConfigs)
} catch (e) {
    guild.permissionOverrides = previous                      // memory-only rollback of the Permissions object
    logger.error(...); reply 'Erro ao salvar permissões'
}
client.guildHandler.invalidateCache(guild.id)                 // success path only
```

Caveats for anyone replicating this flow programmatically (e.g. a module admin command):

- **Rebuild the `Permissions` instance after saving** (as above) so `activeIds` is re-derived
  from tree ∪ configs. Mutating the tree/configs of the existing instance in place leaves
  `activeIds` stale (§3.3).
- The rollback restores only the in-memory `Permissions` reference. The two `guild.data.*` fields
  were already mutated on the Mongoose document before `save()`; if `save()` fails and some later
  code successfully saves that same document, the mutated (never-persisted) fields would be
  written. On success, `invalidateCache` drops the guild's settings-cache entry so the next
  `fetchOrCreate` reloads and re-hydrates consistently.
- **Full-replacement semantics.** `setar` replaces the *entire* rule set with the uploaded file.
  There is no patch/merge mode. The supported workflow is: `/permissões listar` → edit the YAML →
  re-upload the whole file (§10.2).

---

## 6. Resolver registry & built-in namespaces

### 6.1 Registry — `PermissionsManager`

```ts
registerResolver(name: string, fn: ResolverFn, defaultWeight = 0): void
listResolvers(): string[]
type ResolverFn = (args: string[], member: GuildMember, channel: TextChannel,
                   client: ExtendedClient) => Promise<boolean>
```

- Backed by `Map<string, {fn, defaultWeight}>`. Re-registering a name **silently overwrites**
  (no warning) — including overwriting a built-in if a module registers the same name. Module
  initializers run after the built-ins are registered in `index.ts`, so a module *can* shadow
  `Role`/`User`/…; don't, unless that is genuinely the intent (and then say so loudly).
- Names are **case-sensitive** exact `Map` keys. ID `role.123` will not find namespace `Role`.
- Registration sites: the 8 built-ins in `index.ts` (before `loadModules`), plus module
  initializers. A resolver must be registered before any guild rule references it; rules referencing
  an unregistered namespace simply never match (§6.2).
- The manager passes the channel **cast to `TextChannel`** even when the caller supplied a
  `VoiceChannel` (`channel as TextChannel` in `resolveSubjects`). Resolvers that use
  channel-specific APIs must be robust to voice channels (see `VoidChannel` in
  `util/settingConditions.ts`, used by modules to resolve out-of-channel, §9.5).

### 6.2 ID parsing & unregistered namespaces

At evaluation time (`resolveSubjects`):

```ts
const [resolverName, ...args] = id.split(".");
const resolver = this.resolvers.get(resolverName);
if (!resolver) { logger.warn(`No resolver registered for: ${resolverName}`); return null; }
const matched = await resolver.fn(args, member, channel as TextChannel, client);
return matched ? id : null;
```

- **Namespace = first dotted segment; remainder = `args`.** `Role.123` → `("Role", ["123"])`;
  `JoinDate.gte.30d` → `("JoinDate", ["gte", "30d"])`; `Titles.active.yumeko` → `("Titles", ["active", "yumeko"])`.
- Consequence: **argument values cannot contain dots.** IDs are snowflakes/simple tokens in
  practice. If a future resolver needs dotted args, it must define how it re-joins `args`
  (built-ins either `args.pop()` the last segment or destructure positionally — see §6.4).
- **Unregistered namespace ⇒ warn + non-match**, never a throw. The rule is dead weight in the
  tree until the namespace registers (e.g. module added later — rules then spring to life with
  no reload, since resolution looks the registry up per call).
- Resolvers are expected not to throw: `resolveSubjects` uses a bare `Promise.all`, so one
  throwing resolver rejects the whole `resolve()` call for every caller. Catch internally and
  return `false` on failure.

### 6.3 Effective weight

```ts
private getEffectiveWeight(perms, resolverId): number {
    const configWeight = perms.resolverConfigs.get(resolverId)?.weight;
    if (configWeight !== undefined) return configWeight;              // per-guild YAML weight wins…
    return this.resolvers.get(resolverId.split(".")[0])?.defaultWeight ?? 0;  // …else namespace default, else 0
}
```

Precedence: **YAML `weight`** (stored per full resolver ID) > **namespace default** (per first
segment) > `0`. Note `weight: 0` in YAML is honoured (the check is `!== undefined`, not truthiness)
— an explicit `0` deliberately zeroes a namespace default like `User`'s 100. Weight is used for
tie-breaking *within equal specificity* during resolution (§7.3) and for meta merge order (§8).

### 6.4 The 8 built-in namespaces

All in `defaults/permissionNamespaces.ts`; registered in `index.ts` in this order:
`Role` 50, `User` 100, `Channel` 20, `Permission` 40, `Boost` 30, `JoinDate` 20,
`AccountAge` 30, `Time` 20.

| ID format | Function | Default weight | Match semantics (exact) |
|---|---|---|---|
| `Role.<roleId>` | `RolesNamespace` | 50 | `member.roles.cache.has(<last arg>)`. Missing arg → `false`. |
| `User.<userId>` | `UsersNamespace` | 100 | `member.id === <last arg>`. |
| `Channel.<channelId>` | `ChannelsNamespace` | 20 | `channel.id === <last arg>` (the context channel passed to `resolve`). |
| `Permission.<FlagName>` | `PermissionNamespace` | 40 | `args[0]` must be a key of `PermissionsBitField.Flags`; matches iff `member.permissions.has(flag)` (guild-level effective permissions, incl. roles/`@everyone`). Invalid/missing flag → `false`. |
| `Boost.active` / `Boost.inactive` | `BoostNamespace` | 30 | `!!member.premiumSince` / `!member.premiumSince`. Any other arg → `false`. |
| `JoinDate.<op>.<dur>` | `JoinDateNamespace` | 20 | `compareNumeric(op, Date.now() − member.joinedAt, parseDuration(dur))`. `joinedAt == null` → `false`. |
| `AccountAge.<op>.<dur>` | `AccountAgeNamespace` | 30 | Same ops/units; age derived from the member's snowflake (`snowflakeToTimestamp(member.user.id)`), no API call. |
| `Time.hour.<a>-<b>` / `Time.day.<a>-<b>` | `TimeNamespace` | 20 | Process-local clock — see quirks below. |

Argument consumption differs per namespace (know this before inventing IDs with extra segments):

- `Role`/`User`/`Channel`: `args.pop()` — the **last** segment is the ID; leading segments are
  ignored entirely (`Role.anything.123` still checks role `123`).
- `Permission`/`Boost`: `args[0]` — the **first** segment only.
- `JoinDate`/`AccountAge`: destructure `[op, durationStr]` positionally; extra segments ignored.
- `Time`: destructure `[subtype, range]`; range split on `-`, both ends `parseInt`ed.

#### Helpers

- **`parseDuration(value): number | null`** — regex `^(\d+)(d|h|m|s)$` only: non-negative
  integers with unit `d`ay/`h`our/`m`inute/`s`econd, converted via `dayjs.duration`
  (`dayjs.extend(duration)` runs at module load). No weeks/years/ms, no floats, no compound
  (`1d12h` fails), no sign → all return `null`, which callers turn into `false`.
- **`compareNumeric(op, actual, threshold)`** — `gte`/`lte`/`gt`/`lt`/`eq` (exact, lowercase);
  anything else → `false`.
- **`snowflakeToTimestamp(snowflake)`** — `Number((BigInt(id) >> 22n) + 1420070400000n)`
  (Discord epoch). Malformed IDs would throw `BigInt` conversion — in practice `member.user.id`
  is always a snowflake.

#### `Time` quirks (read before authoring `Time.*` rules)

- **Process-local time.** `hour` uses `dayjs().hour()`, `day` uses `new Date().getDay()` — both
  in the *bot process's* local timezone (OS/`TZ` env), **not** Discord, not UTC, not the
  member's timezone. Deploying to a host in another timezone silently shifts all `Time` rules.
  (Older comments in the file claimed UTC/ISO behaviour; the code is local time — trust the code.)
- **Hour: start-inclusive, end-exclusive.** `Time.hour.09-17` matches 09:00–16:59. If
  `start > end` the range wraps midnight: `22-06` ⇔ `hour >= 22 || hour < 6`. If `start == end`,
  the predicate `>= start && < end` is never true — a zero-length/“always” hour range cannot be
  expressed this way.
- **Day: both ends inclusive, Sun=1 … Sat=7.** `Time.day.1-5` = Sunday–Thursday. Computed as
  `getDay() + 1` (JS `getDay()`: Sun=0…Sat=6). Wrapping also supported: `6-2` ⇔ Fri,Sat,Sun,Mon,Tue
  (`current >= start || current <= end`). `start == end` matches exactly that one weekday.
- Malformed ranges (`Time.hour.abc`, missing `-`) degrade to `NaN` comparisons → `false`, no throw.

---

## 7. Resolution algorithm — `PermissionsManager`

Entry points: `resolve(path, perms, member, channel, cache?) → Promise<ResolutionResult>`,
plus the lower-level `resolveSubjects` / `resolveMeta` / `getMemberMeta` (§7.1, §8).
All are `async` except `resolveMeta` (synchronous, pure).

### 7.1 `resolveSubjects` — who matches

```ts
async resolveSubjects(perms, member, channel, cache?): Promise<string[]>
```

1. Cache lookup (below). On miss:
2. `Promise.all` over **every ID in `perms.activeIds`** — all resolvers run in parallel;
   each returns its full resolver ID or `null`.
3. Unregistered namespace → warn + `null` (§6.2). Resolver throw → whole call rejects (§6.2).
4. Matched IDs (order = `activeIds` Set insertion order filtered) are stored in the cache and returned.

**`SubjectCache`** — `Map<string, string[]>`, key `"${permsId}:${memberId}:${channelId}"`:

```ts
const permsIds = new WeakMap<object, number>();  // Permissions object → stable small int
let nextPermsId = 1;
cacheKey = `${getPermsId(perms)}:${member.id}:${channel.id}`
```

- *Why the `permsId` scope matters:* the key is namespaced by the **identity of the `Permissions`
  instance** (via `WeakMap`, so IDs don't leak and a garbage-collected instance's number is never
  reused while the WeakMap… — numbers are monotonic per process). Two guilds have distinct
  `Permissions` objects ⇒ distinct `permsId`s ⇒ **one cache `Map` can safely be shared across
  guilds, members and channels** without cross-contamination. It also means `/permissões setar`'s
  instance swap automatically invalidates old entries (new object, new ID).
- *Intended lifetime is still per-request:* pass a fresh `new Map()` per interaction/message
  handling and thread it through every `resolve`/`resolveSubjects`/`getMemberMeta` call in that
  request (as `/ajuda` and `/permissões avaliar` do). Sharing is *safe* but stale-prone over long
  lifetimes: role changes mid-request, `Time.*` hour boundaries, and resolver inputs that change
  would all be frozen at first evaluation. The cached array is returned by reference — don't mutate it.
- Cache stores only the *matched subjects* list. There is no memoisation of per-path results or
  meta; `resolve` re-walks the tree and re-sorts each call (cheap), and `resolveMeta` re-merges.
- No in-flight deduplication: two concurrent `resolveSubjects` calls with the same cache before
  either completes both run the resolvers (the cache is only written after `Promise.all` settles).
  Correct, just potentially duplicated work under `Promise.all` fan-out (e.g. `/ajuda` filtering
  dozens of commands — resolvers there are mostly cache/role checks, so this is acceptable).

### 7.2 `collectMatches` — walking the tree for a path

`resolve()` first calls `resolveSubjects`, builds a `Set` of matched IDs, then walks:

```
segments = path.split(".")
current = perms.permissions          // root branch
matches = []; pathFound = false

for depth, segment in segments:
    if !current || isEndNode(current): break          // ran past a leaf / off the tree
    wildcard = current.get("*")
    if wildcard is a LEAF:                              // §3.2
        pathFound = true
        collect matches from wildcard at specificity = depth
    next = current.get(segment)
    if !next: break
    if isEndNode(next):                                 // exact leaf
        pathFound = true
        collect matches from next at specificity = depth + 1
        break
    current = next
return pathFound ? matches : null
```

`collectMatches` returns `null` ⇒ caller reports **`unknown`**; returns `[]` ⇒ **`abstained`**;
non-empty ⇒ proceed to ranking. `collectEntryMatches` appends one `Match`
`{resolverId, effect, weight: getEffectiveWeight(id), specificity}` per entry in the leaf's
`allow`/`deny` whose ID is in the subject set (a subject listed in both lists on the same leaf
produces two matches).

Specificity, concretely, for path `Commands.prune` (depths 0,1):

| Source | Specificity |
|---|---|
| Root `*` leaf (depth 0 wildcard) | 0 |
| `Commands.*` leaf (depth 1 wildcard) | 1 |
| Exact `Commands.prune` leaf | 2 (= depth+1) |

General rule: **exact leaf at depth `d` scores `d+1`; a wildcard leaf encountered while walking
at depth `d` scores `d`.** Deeper = more specific, and exact always beats the wildcard at its own
level. Two consequences worth memorising:

- An exact-path rule on `Commands.prune` **always outranks** any `Commands.*` wildcard rule for
  that path, regardless of weights (§7.3 ranks specificity first).
- A path that exists only as a *branch* (e.g. resolving `Commands` when `Commands.prune` exists
  but no `Commands` leaf and no wildcard) is **`unknown`** — `pathFound` is only set by leaves.
  Likewise resolving `Commands.prune.extra` stops at the `prune` leaf (exact match, break);
  trailing segments beyond a leaf are ignored.

### 7.3 Ranking matches into a verdict

```ts
matches.sort((a, b) =>
    b.specificity - a.specificity ||                                   // 1. specificity DESC
    b.weight - a.weight ||                                             // 2. effective weight DESC
    (a.effect === "deny" && b.effect === "allow" ? -1 : 1))            // 3. deny beats allow
winner = matches[0]
status = winner.effect === "allow" ? "granted" : "denied"
meta = resolveMeta(perms, matches.map(m => m.resolverId))              // ALL matches, §8
```

Precedence: **specificity → effective weight → deny-wins-tie**. Note `meta` is merged from
*every* match on the path, not just the winner — a losing deny rule's meta still lands in the
result (§8.1).

⚠ **Known caveat — asymmetric tie-break comparator.** The third term returns `-1` only for
`(deny, allow)` and `1` for everything else, including same-effect pairs (`allow,allow` and
`deny,deny` should return `0`) and the reversed `(allow, deny)` pair is handled only because
`1` happens to mean "b after a". For *mixed-effect* pairs at equal specificity+weight the
comparator is effectively correct (deny sorts first from both orderings). For *same-effect*
pairs it violates the sort contract (claims `a > b` and `b > a` simultaneously), so the relative
order of equal-ranked same-effect matches is implementation-defined. In practice the winner's
*effect* — the only thing `status` depends on — is usually still correct; what can shuffle is which same-effect match sits at index 0,
which matters only if future code inspects `matches[0].resolverId`. Don't build on match order
beyond the winner's effect; if you fix the comparator, make it
`(a.effect === b.effect ? 0 : a.effect === "deny" ? -1 : 1)` and check the meta-merge expectations (§8.1 is order-independent only where weights differ).

### 7.4 `unknown` vs `abstained` — from the manager's side

| | `unknown` | `abstained` |
|---|---|---|
| Tree state | No exact leaf **and** no wildcard leaf on the walk | Exact or wildcard leaf found (`pathFound`) |
| Matches | — (`collectMatches` → `null`) | Zero subjects matched any entry (`[]`) |
| `meta` | `{}` | `{}` |
| Caller meaning | “Nobody configured this path.” | “Configured, but only for subjects you aren't.” |
| Fallback applied | Caller-specific (§9) | **Same caller-specific fallback** |

From a *caller's* perspective the two are usually indistinguishable — both mean "the manager has
no verdict for you". The distinction exists for diagnostics (`/permissões avaliar`, `/ajuda`
debug embed) and for callers that *want* to treat "unconfigured" differently from
"configured-but-not-for-you" (none of the built-in callers do).

---

## 8. Meta system

### 8.1 Types and merge semantics

```ts
export type MetaValue = string | number | boolean;
export interface MetaMap { [key: string]: MetaValue | undefined }
export interface ResolverConfig { weight?: number; meta?: MetaMap }   // per resolver ID
```

`meta` is a flat scalar bag attached to a **resolver ID** (in `resolverConfigs`), not to a path
or a rule. Merge rules:

- **`resolveMeta(perms, matchedIds)`** (sync): map each ID to `{meta, effectiveWeight}`, sort
  **ascending** by weight, `Object.assign` in order — so **higher weight overwrites lower**,
  last-write wins per key. IDs without config contribute `{}`. Duplicate IDs (e.g. a subject
  matching via both wildcard and exact leaf, or in both allow and deny) are merged repeatedly —
  harmless (same values re-assigned).
- **`resolve(path, …)`** merges meta from **all matches on that path** (winners and losers
  alike, §7.3), using the same ascending-weight merge.
- **`getMemberMeta(perms, member, channel, cache?)`** = `resolveSubjects` + `resolveMeta` over
  **all** of the member's active subjects — path-independent. Exposed as
  **`User.getMeta(channel)`** (`classes/structs/User.ts`), which passes no cache, so each call
  re-evaluates subjects (thread your own `SubjectCache` via `getMemberMeta` if calling repeatedly
  in one request).

Design constraint to internalise: **meta travels with the subject, not the path.** If
`Role.111` carries `{cooldown: 30}`, then *every* path on which `Role.111` is a matching entry
inherits `cooldown: 30` into that path's `resolve()` meta, and `getMemberMeta` includes it even
if no path is ever queried. There is no per-(subject,path) meta. For path-scoped data, model it
as separate subjects (e.g. distinct resolver IDs per feature) or resolve the specific path and
read its merged meta.

Practical uses: feature flags (`{betaAccess: true}`), cooldown seconds (`{cooldown: 30}` —
higher-weight subjects override with their own cooldown via §8.1 merge), display strings,
limits. Consumers read e.g.:

```ts
const { status, meta } = await client.permissionHandler.resolve("Feature.X", guild.permissionOverrides, member, channel, cache);
const cooldownMs = typeof meta.cooldown === "number" ? meta.cooldown * 1000 : 0;
```

Values are typed `string | number | boolean`; the YAML layer accepts anything nested, but
`Object.assign` would copy nested objects by reference and scalar-typed consumers would choke —
keep meta flat. `setar` validation does not check meta/weight shapes at all (§10.1).

---

## 9. Per-caller fallback table (CRITICAL)

The manager returns `granted`/`denied`/`unknown`/`abstained`. **`granted` and `denied` are
hard verdicts everywhere** (bypass / block). `unknown` and `abstained` are both "no opinion for
this member" and each caller decides the default:

| Caller | Path(s) | `granted` | `denied` | `unknown` / `abstained` (fallback) |
|---|---|---|---|---|
| Text dispatcher (`defaults/events/messageCreate.ts`, `runCommand`) | `Commands.<command.name>` (canonical name) | Run — **bypasses** all `Command.permissions` Discord flags | Block, even for flag-holders | Require **all** flags in `Command.permissions` (if the list is empty/omitted: run freely) |
| `/configurações` handler (`defaults/commands/settings.ts`) | `Setting.<setting.id>` | Proceed — **bypasses** `setting.permission` | Block | Require `setting.permission` **if declared**; no declared permission ⇒ proceed |
| `/configurações` autocomplete | `Setting.<setting.id>` | Offer the setting | **Never offer** (even if member holds the Discord flag) | Offer iff member holds `setting.permission \|\| Administrator` |
| `/ajuda` `canSee()` (`defaults/commands/help.ts`) | `Help.Commands.<name>`, `Help.Module.<name>` | Visible | **Hidden** | Visible |
| `permissionComputeProfile` (`util/permissionCompute.ts`) | arbitrary node | `true` | `false` | `!!(basePermission && member.permissions.has(basePermission))` — no base ⇒ **`false`** (fail-closed) |
| Slash commands generally (`interactionCreate.ts`) | — (no dispatcher resolution) | — | — | Discord `setDefaultMemberPermissions` at registration + whatever the handler resolves itself (§9.5) |

`unknown` vs `abstained` for callers: identical treatment in **every** row above. The distinction
is diagnostic only (§7.4). If you write a new caller, you must consciously pick a fallback for
both — the type system will not force the choice (status is a plain string union; ignoring a case
is a silent default).

### 9.1 Text dispatcher — `Commands.*`

In `runCommand(commandName, message, args)` (also the sanctioned way to invoke a text command on
a member's behalf — it goes through this same gate):

```ts
const computed = await permissionHandler.resolve(`Commands.${command.name}`, …);
if (command.permissions && (computed.status === "unknown" || computed.status === "abstained")) {
    const missing = command.permissions.filter(p => !message.member.permissions.has(p));
    if (missing.length) return message.reply(noPermission);
}
if (computed.status === "denied") return message.reply(noPermission);
// granted, or unknown/abstained with all flags held (or no flags declared) → run
```

- Resolved **once per invocation**, using the **canonical** `command.name` — aliases share one
  rule (`k!prune` and `k!p` both check `Commands.prune`).
- `granted` bypasses the declared flags entirely: a rule can *promote* a member above their
  Discord flags. `denied` blocks even `Administrator`s.
- Flags are **guild-level** `member.permissions` (effective permissions incl. roles), and
  *all* declared flags are required.
- `Command.permissions` (bigint[] Discord flags) is declared in the command constructor
  (`types.d.ts` `CommandConstructor.permissions`). New text commands: declare it; the dispatcher
  handles the rest. Do **not** re-implement flag checks inside text-command `func`s.

### 9.2 `/configurações` — `Setting.*`

Handler (after locating the setting by name/scope, before `setting.condition` and the editor):

```ts
const overrides = await permissionHandler.resolve(`Setting.${setting.id}`, guild.permissionOverrides, member, channel);
if (overrides.status === "denied") → block
if (overrides.status === "unknown" || overrides.status === "abstained") {
    if (setting.permission && !member.permissions.has(setting.permission)) → block
}
// granted → skip the flag check entirely; undefined setting.permission → no gate on fallback path
```

Autocomplete mirrors this with one asymmetry worth knowing: on the fallback path it requires
`setting.permission || PermissionsBitField.Flags.Administrator` (so a permission-less setting is
offered only to admins in autocomplete, even though the handler itself would let anyone who
types the exact name through). And `denied` settings are excluded from autocomplete
unconditionally — the handler would block them anyway, this just stops leaking their existence.
Note autocomplete resolves per-candidate with **no shared `SubjectCache`** (one `resolve` per
setting — each re-runs subjects; acceptable for a bounded settings list, but don't copy the
pattern into hot fan-out loops).

`setting.permission` is the Discord flag bigint declared in `BaseSettingStructure`
(`settings/Setting.ts`); `Setting.<id>` uses the setting's globally-unique `id`, **not** its
display `name`.

### 9.3 `/ajuda` — `Help.*` (visibility ≠ execution)

```ts
async function canSee(path, client, guild, member, channel, cache): Promise<boolean> {
    const result = await permissionHandler.resolve(path, guild.permissionOverrides, member, channel, cache);
    if (result.status === 'denied')  return false;
    if (result.status === 'granted') return true;
    return true; // unknown/abstained → visible by default
}
```

- Paths: `Help.Commands.<name>` (per command, both in browse filtering and direct lookup and
  autocomplete) and `Help.Module.<name>` (per module). A single shared `SubjectCache` is threaded
  through the whole interaction.
- `Help.*` controls **only whether `/ajuda` shows the thing**. Execution rights are separately
  governed by `Commands.<name>` in the text dispatcher (or the handler, for slash). Hiding a
  command from help does not disable it, and showing it does not grant it. Name your paths
  accordingly — conflating the two is a classic footgun.
- The per-command 🔒 Permissões button (`buildPermissionEmbed`) is a *debug* view: it resolves
  `Commands.<name>` (not `Help.*`), lists active subjects, who allowed/denied, merged meta, and
  all configured rules for that path (`getEndNode`, non-strict — wildcard leaf shown when no
  exact leaf exists, §3.3).

### 9.4 `permissionComputeProfile` — boolean policy helper

```ts
export async function permissionComputeProfile(
    node: string, user: User, channel: TextChannel, basePermission?: PermissionResolvable,
): Promise<boolean> {
    const res = await user.client.permissionHandler.resolve(node, user.guild.permissionOverrides, user.member, channel);
    if (res.status === "granted") return true;
    if (res.status === "denied")  return false;
    return !!(basePermission && user.member.permissions.has(basePermission));
}
```

The fail-closed variant: with no `basePermission`, `unknown`/`abstained` ⇒ `false`. Use it when
you want "explicit guild overrides win, otherwise require this Discord flag" as a one-liner from
code that already has a framework `User` (e.g. `Moderation.staffActivity` with
`PermissionFlagsBits.Administrator` fallback). It passes **no** `SubjectCache` — one resolution
per call. No framework-internal call sites; it exists for module feature policies (§11.2).

### 9.5 Slash commands — no dispatcher gate

`defaults/events/interactionCreate.ts` chat-input branch: lookup → disabled check → module check →
`command.func(...)`. **It never calls `permissionHandler.resolve`.** The only automatic gate is
Discord's own: `.setDefaultMemberPermissions(...)` on the builder, evaluated by Discord at
registration/invocation time. Consequences:

- A `Commands.<slashName>` rule in `/permissões` has **no effect** on a slash command unless the
  handler resolves it. (It *would* affect a text command with the same canonical name via §9.1.)
- Feature policies in slash handlers must resolve explicitly, e.g.
  `resolve("Moderation.AllowBypass.Ban", guild.permissionOverrides, member, channel)` and branch
  on all four statuses (or use `permissionComputeProfile` for the boolean shape). Existing
  module policies can use paths such as `Moderation.*`, `Projects.CanCreate`, and `economy.manage`.
- Out-of-channel checks (voice events, ticks) pass `VoidChannel` (`util/settingConditions.ts`)
  cast as `TextChannel` so `Channel.*` resolvers simply don't match instead of crashing.
- `/ajuda`'s slash autocomplete additionally filters by the command's
  `default_member_permissions` — that's a help-visibility filter, not an execution gate.

---

## 10. `/permissões` UI — `defaults/commands/permissions.ts`

Global slash command (`global: true`), `.setDefaultMemberPermissions(Administrator)`. That
Discord-level gate in the builder **is** the entire authorisation for these subcommands (per
§9.5, the dispatcher adds nothing). Full-replacement semantics throughout: every `setar` replaces
the guild's whole rule set (§5.3).

### 10.1 `setar` — upload & replace

Required attachment option `permissão`. Steps, in order:

1. Attachment present? Else `Anexo inválido`.
2. `attachment.contentType?.includes('text/plain')`? Else `Anexo deve ser um arquivo de texto`.
   (Runs **before** download — a `application/octet-stream` upload is rejected unread.)
3. Download: `axios.get(attachment.url)` → `raw`; any failure → `null` → `Não foi possível ler o anexo`.
   `typeof raw !== 'string'` is also rejected (axios may hand back parsed objects for some
   content types — the try/catch around `yaml.parse` would not save you from a non-string, hence
   the explicit check).
4. Parse: `tryParseYAML(raw)` (exported; returns `null` on parse throw). Requires
   `parsed.overrides` to be an array, else `YAML inválido: esperado overrides: []`.
5. **Validate all entries up-front, before touching any state:** filter for `!o.id ||
   !Array.isArray(o.allow) || !Array.isArray(o.deny)`; if any → reply listing offenders
   (`• <id ?? '(sem id)'>`). Nothing else is validated at this layer: `weight`/`meta` shapes,
   path-string-ness of `allow`/`deny` elements, resolver existence, and duplicate IDs all pass
   through to `compileOverrides` unchecked (a non-string path will throw inside compilation —
   uncaught here, surfacing as the dispatcher's generic error reply).
6. `perms = compileOverrides(parsed.overrides, logger)`; then the save flow of §5.3
   (assign both `guild.data` fields → `await guild.data.save()` → swap in-memory `Permissions`
   with a fresh instance → on error restore `previous`, log, reply `Erro ao salvar permissões`).
7. `client.guildHandler.invalidateCache(guild.id)`, reply with counts:
   `` `${perms.activeIds.size} resolvers ativos, ${parsed.overrides.length} overrides compilados` ``
   — remember `perms.activeIds` here is the *compiler's* set (§4.1 caveat): config-only subjects
   are **not** counted in that number, though they work after the rebuild in step 6.

### 10.2 `listar` — export

`decompilePermissions(guild.permissionOverrides.permissions, guild.permissionOverrides.resolverConfigs)`
→ if empty, `Nenhum override configurado.`; else ephemeral reply with an `overrides.yaml`
attachment (`yaml.stringify({ overrides })`). This is the file admins edit and re-upload via
`setar` — the round-trip preserves semantics (§4.2) but may re-group/re-order entries.

### 10.3 `avaliar` — debug one member

Options: required user `membro`, optional string `caminho`, optional channel `canal`
(default: current channel). `deferReply({ephemeral: true})` first. Fetches the member
(`interaction.guild.members.fetch`); not found → `Membro não encontrado no servidor.`

With one shared `new Map()` cache for the whole evaluation:

1. `subjects = resolveSubjects(...)` → embed field “Resolvers ativos (N)” (each ID bullet-listed,
   or `_Nenhum resolver ativo…_`).
2. `meta = resolveMeta(...)` over those subjects → “Meta mesclada” field (`formatMeta`: `` • `k`: `v` ``, or `_Sem meta_`).
3. If `caminho` given: `result = resolve(caminho, …)` → “Verificação de caminho” field with
   status emoji/label and, if non-empty, “Meta herdada” from *that path's* matches:

   | Status | Emoji | Label (current code) |
   |---|---|---|
   | `granted` | ✅ | `Permitido` |
   | `denied` | ❌ | `Negado` |
   | `unknown` | ❓ | `Caminho desconhecido (não registrado na árvore)` |
   | `abstained` | ⬜ | `Sem regra correspondente` |

Embed title `Avaliação de permissões — <displayName>`, thumbnail = avatar, footer = channel name,
colour green-ish if any subjects else red-ish.

⚠ **Label history:** this embed's `abstained` label used to read “padrão: negar” (“default: deny”) — wrong, since fallbacks are caller-specific (§9). The current source reads `Sem regra correspondente` (neutral, matching `/ajuda`'s debug embed). If you
see “abstained ⇒ deny” claimed anywhere, it's stale. The `unknown`/`abstained` *semantics*
(§7.4) are unchanged regardless of label text.

#### Worked YAML example

```yaml
overrides:
  - id: "Role.111111111111111111"          # staff role
    weight: 80                             # beats Role default (50) and Channel default (20)
    meta: { cooldown: 30, staff: true }
    allow: ["Commands.*"]                  # wildcard LEAF under Commands (§3.2)
    deny: []

  - id: "Channel.222222222222222222"        # a locked-down channel
    weight: 60
    allow: []
    deny: ["Commands.prune"]

  - id: "User.333333333333333333"           # one specific person
    meta: { cooldown: 5 }                  # no explicit weight → User default (100) applies
    allow: ["Commands.prune"]
    deny: []
```

Compiles to (abridged):

```
resolverConfigs:
  Role.111…    → { weight: 80,       meta: { cooldown: 30, staff: true } }
  Channel.222… → { weight: 60,       meta: undefined }
  User.333…    → { weight: undefined, meta: { cooldown: 5 } }

Commands ─┬─ *     → { allow: [Role.111…],               deny: [] }
          └─ prune → { allow: [User.333…],               deny: [Channel.222…] }
```

#### Worked resolution trace — `Commands.prune` for the specific user, in the locked-down channel

Member: has role `111…`, is user `333…`, evaluating in channel `222…`. Text command `k!prune`
whose `Command.permissions` requires `ManageMessages` (which this member lacks).

1. **Subjects** (`resolveSubjects`, parallel): `Role.111…` ✓ (role held), `Channel.222…` ✓
   (context channel), `User.333…` ✓ (member id). All three active.
2. **Walk** (`collectMatches`, path `Commands.prune`):
   - Depth 0 (`Commands`): root `*` — none. Descend into `Commands` branch.
   - Depth 1 (`prune`): wildcard `Commands.*` leaf exists → match `Role.111…` **allow**,
     specificity **1**, effective weight **80**. Then exact `prune` leaf → `User.333…` **allow**
     specificity **2**, weight **100** (namespace default, no YAML weight); `Channel.222…`
     **deny**, specificity **2**, weight **60**.
3. **Rank**: specificity first — both exact-leaf matches (2) beat the wildcard (1), regardless
   of the wildcard's weight 80. Within specificity 2: weight 100 (allow) > 60 (deny) ⇒ winner =
   `User.333…` allow.
4. **Verdict**: `{status: "granted", meta: …}`. Meta merges **all** matches ascending by weight:
   Channel (60, `{}`) → Role (80, `{cooldown: 30, staff: true}`) → User (100, `{cooldown: 5}`)
   ⇒ `{cooldown: 5, staff: true}`. Note the *losing* wildcard/deny rules still contribute meta,
   and the winner's `cooldown: 5` overwrites the staff `30`.
5. **Caller** (text dispatcher, §9.1): `granted` ⇒ command runs, **bypassing** the missing
   `ManageMessages` flag.

Counterfactuals that pin down the precedence rules:

- Remove the `User.333…` rule: exact deny (specificity 2, weight 60) still beats wildcard allow
  (specificity 1, weight 80) ⇒ `denied`; dispatcher blocks despite staff role/flags.
  *Specificity dominates weight.*
- Member is staff+in-channel but **not** user `333…`, path `Commands.ban` (no rule anywhere):
  walk finds no `Commands.ban` leaf and — wait, `Commands.*` exists, so `pathFound` is true via
  the wildcard with `Role.111…` allow matching ⇒ `granted` at specificity 1. (To see `unknown`,
  query e.g. `HasAnything.prune`: no leaf, no wildcard root ⇒ `unknown` ⇒ dispatcher falls back
  to `Command.permissions`.)
- Member matches **no** subject, path `Commands.prune`: leaves exist (`pathFound`) but zero
  matches ⇒ `abstained` ⇒ dispatcher *also* falls back to `Command.permissions`. Same caller
  outcome as `unknown`, different diagnosis (§7.4).

---

## 11. Authoring guide for agents

### 11.1 Adding a new resolver

1. **Write the function** with the exact signature
   `(args: string[], member: GuildMember, channel: TextChannel, client: ExtendedClient) => Promise<boolean>`
   (`ResolverFn`). Validate args first and `return false` on anything malformed — never throw
   (§6.2: a throw rejects every concurrent resolution). Catch internal failures → `false`.
2. **Register it in the owning module's initializer**, before any rule can reference it:
   ```ts
   client.permissionHandler.registerResolver("ProjectRole", ProjectRoleNamespace, 50);
   ```
   Pick an unused, case-exact namespace name — re-registration silently overwrites (§6.1).
3. **Choose a default weight** on the existing scale (guidance, not a rule): `100` = exact individual
   (`User`), `50` = role-like bundles (`Role`, `ProjectRole`), `40` = Discord-flag-derived (`Permission`),
   `30` = intrinsic account/member attributes (`Boost`, `AccountAge`), `20` = weak/contextual
   (`Channel`, `JoinDate`, `Time`). Weight only breaks ties *at equal specificity* (§7.3), and
   orders meta merges (§8.1) — it does not outrank a more specific path rule. Per-guild YAML
   `weight` overrides your default per full ID (§6.3).
4. **Mind arg consumption.** Decide and document whether you read `args[0]`, `args.pop()`, or
   positional destructuring; remember args cannot contain dots (§6.2). The `pop()` idiom in the
   built-ins mutates only the local `args` array — safe, but don't rely on `args` afterwards.
5. Rules referencing the new namespace can now be authored in `/permissões` YAML immediately;
   no reload needed for guilds already loaded (registry is consulted per resolution).

### 11.2 Checking a permission in new code — path naming conventions

| Path prefix | Use for | Gated automatically? |
|---|---|---|
| `Commands.<command.name>` | Text-command execution. Canonical command name, **not** alias, not display name. | Yes — text dispatcher (§9.1). For slash commands: **no** (§9.5); resolve manually if you want the same path to mean something. |
| `Setting.<setting.id>` | Editing a setting via `/configurações`. Uses the setting's globally-unique `id`, not its `name`. | Yes — editor handler + autocomplete (§9.2). Don't re-check inside the setting's `run()`. |
| `Help.Commands.<name>` / `Help.Module.<name>` | `/ajuda` visibility only. | Yes — `canSee` (§9.3). Never use as an execution gate. |
| `<Feature>.<subpath>` (free-form, e.g. `Moderation.AllowBypass.Ban`, `Projects.CanCreate`, `economy.manage`) | Module feature policies. Choose a stable dotted name owned by your feature; document its fallback. | No — resolve in the handler/`interfacer` and branch on all four statuses, or use `permissionComputeProfile` (§9.4) for the boolean shape. |

Standard recipe for a manual check:

```ts
const cache = new Map<string, string[]>(); // fresh per request; thread through all resolves below
const { status, meta } = await client.permissionHandler.resolve(
    "MyFeature.DoThing", guild.permissionOverrides, member, channel, cache);
switch (status) {
    case "granted": /* … */ break;
    case "denied":  /* hard block */ break;
    default:        /* unknown | abstained — your chosen fallback, e.g. a Discord flag check */ break;
}
```

Rules of thumb:

- **Decide the `unknown`/`abstained` fallback explicitly** and write it down next to the path
  (fail-open for visibility/cosmetic gates like `/ajuda`; fail-closed or flag-based for
  destructive actions). "`abstained` means deny" is **not** a framework default (§9).
- Use a **shared `SubjectCache`** when resolving multiple paths (or subjects+meta) for the same
  member+channel in one request — otherwise each `resolve` re-runs every active resolver.
  A bare `new Map()` per request is the intended pattern; cross-guild sharing is safe (§7.1)
  but cross-*request* sharing goes stale.
- Need meta across all of a member's subjects (not per-path)? `profile.getMeta(channel)` /
  `getMemberMeta(...)` (§8.1). Need meta for one path? Read `resolve(...).meta`.
- For text commands, just declare `Command.permissions` and let the dispatcher (§9.1) do it —
  declaring `Commands.<name>` rules in YAML is the admin's job, not the command author's.

### 11.3 Common mistakes

1. **Branch wildcards.** Authoring `Commands.*.prune` (or hoping `Commands.*` is a subtree)
   instead of the wildcard **leaf** `Commands.*`. Branch `*` is ignored by resolution (§3.2).
2. **Expecting the dispatcher to gate slash commands.** It doesn't (§9.5). A `Commands.foo` YAML
   rule does nothing to `/foo` unless the handler resolves it. Conversely `.setDefaultMemberPermissions`
   is Discord's gate only — it knows nothing about YAML rules.
3. **Weight misunderstandings.** (a) YAML `weight` is per **full resolver ID**, stored once in
   `resolverConfigs` — duplicate YAML entries for the same ID overwrite each other's config
   (last wins, §4.1); group by ID. (b) Weight never beats specificity (§7.3) — raising a
   wildcard's weight above an exact deny's does nothing. (c) `weight: 0` is honoured as an
   explicit override, not treated as “unset” (§6.3).
4. **Mutating the tree without rebuilding.** `perms.set(...)` / direct `Map` edits don't update
   `activeIds` or `resolverConfigs`; `resolveSubjects` iterates the stale set (§3.3). Persist via
   the §5.3 flow (compile → save → **new `Permissions`** → `invalidateCache`) or construct a fresh
   instance.
5. **Cache misuse.** (a) No cache at all in fan-out loops (re-runs all resolvers per path).
   (b) One long-lived cache across requests/interactions (stale roles/time). Fresh per request;
   sharing across guilds is fine (§7.1).
6. **Case mismatches.** Namespace keys, tree keys, and paths are all case-sensitive exact
   strings: register `ProjectRole` ⇔ YAML `ProjectRole.…`; path `Commands.prune` ≠ `commands.prune`; dispatcher
   uses canonical `command.name` verbatim.
7. **Confusing `Help.*` with execution rights** (§9.3) — visibility ≠ permission.
8. **Treating `abstained` as deny** (or `unknown` as error). Both mean “no verdict for you”;
   the fallback is the caller's (§9). `/permissões avaliar` exists precisely to distinguish them.
9. **Dots in resolver args** (§6.2) and **throwing resolvers** (§6.2) — both silent-ish until debugged.
10. **Editing DB fields directly.** `guild.data.permissionsOverrides` is the *encoded entry-array*
    shape (§5.1), not the tree. Write through `compileOverrides` + `parseToDatabase` + save +
    rebuild (§5.3), or just use `/permissões`.

---

## 12. Known caveats (consolidated)

1. **Tie-break comparator asymmetry** (§7.3): returns `1` for same-effect pairs at equal
   specificity+weight (contract-violating; winner's effect usually still right). Don't depend on
   `matches[0]` identity or raw match order.
2. **Config-only `activeIds`** (§4.1): `compileOverrides` omits subjects that have only
   `weight`/`meta` (empty allow+deny) from the returned object's `activeIds`, and `/permissões
   setar`'s success count undercounts them. The rebuilt `Permissions` used at runtime
   re-derives `activeIds` as tree ∪ config-keys (§3.3), so persisted config-only subjects *do*
   evaluate after save/reload; `decompilePermissions` also preserves them (§4.2). Only direct
   consumers of the compiler's return value (and the reply count) see the gap.
3. **`Time.*` semantics** (§6.4): process-local timezone (host/`TZ`-dependent), hour
   end-exclusive with midnight wrap (`start == end` ⇒ never), day Sun=1…Sat=7 both-inclusive
   with wrap (`start == end` ⇒ that single day). Malformed ranges silently never match.
4. **`/permissões avaliar` abstained label** (§10.3): an older shipped “padrão: negar” label
   implied abstained⇒deny; current code labels it
   neutrally (`Sem regra correspondente`). Semantics were always caller-specific (§9) — if any
   doc/comment says otherwise, it's stale.
5. **Legacy `get()` ≠ resolution walk** (§3.3): `Permissions.get` (nearest-wildcard fallback,
   unchecked `*` cast) is *not* how `resolve` traverses. Debug embeds that use `getEndNode`
   non-strictly will show wildcard-leaf rules when no exact leaf exists — know which view you're
   looking at.
6. **Destructive `set()`** (§3.3): setting a leaf at a key that currently holds a branch `Map`
   discards the subtree. The compiler's strict-lookup guard (§4.1) prevents this in the normal
   upload path; hand-rolled `set` calls don't have that protection.
7. **Resolver robustness is the resolver's problem** (§6.2): throwing resolvers reject the whole
   `Promise.all`; channels arrive cast to `TextChannel` even when voice; no per-resolver timeout.
8. **No cross-request caching** (§7.1): the `Guild`'s in-memory `Permissions` is the cache;
   subject evaluation is re-run per request (mitigated by `SubjectCache` within a request).
   `Time.*` results therefore track the clock naturally across requests.

---

## 13. Quick reference — API surface

```ts
// Registry (client.permissionHandler, PermissionsManager)
registerResolver(name, fn, defaultWeight = 0): void        // silent overwrite; modules call in init
listResolvers(): string[]

// Resolution
resolve(path, perms, member, channel, cache?)
    : Promise<{status: "granted"|"denied"|"unknown"|"abstained", meta: MetaMap}>
resolveSubjects(perms, member, channel, cache?): Promise<string[]>   // matched resolver IDs
resolveMeta(perms, matchedIds): MetaMap                              // sync; ascending-weight merge
getMemberMeta(perms, member, channel, cache?): Promise<MetaMap>      // subjects + meta, path-free
// profile.getMeta(channel)  ==  getMemberMeta(guild.permissionOverrides, member, channel)

// Tree (classes/structs/Permissions.ts)
new Permissions(logger, tree, resolverConfigs?)           // derives activeIds = tree IDs ∪ config keys
perms.set(path, {allow, deny})                            // write leaf (overwrites branch!); activeIds stale
perms.get(path, strict?)                                  // legacy nearest-wildcard lookup
perms.getEndNode(path, strict?)                           // leaf or undefined
perms.getOrCreatePath(path)                               // branch Map at end of path

// Compilation (util/PermissionCompilation.ts)
compileOverrides(overrides: OverrideConfig[], logger): Permissions
decompilePermissions(tree, resolverConfigs): OverrideConfig[]

// Boolean helper (util/permissionCompute.ts)
permissionComputeProfile(node, user, channel, basePermission?): Promise<boolean>
  // granted→true · denied→false · else !!(basePermission && member.permissions.has(basePermission))

// SubjectCache: fresh Map per request, e.g. const cache = new Map<string, string[]>()
//   key = `${permsObjectId}:${memberId}:${channelId}` — safe to share across guilds, stale across time.
```
