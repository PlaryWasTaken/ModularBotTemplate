# 03 — Interactive views (`MessageView`, `InteractionView`, `ViewRouter`)

Deep reference for the framework's interactive-message system: how a Discord
message with buttons/selects becomes an `EventEmitter`, how component
interactions are routed back to exactly one view instance, and how the stock
components (`PaginatorComponent`, `EmbedCreatorComponent`) are built on top.

| File | Export | Role |
| --- | --- | --- |
| `util/MessageView.ts` | `MessageView`, `CreateView`, `CreateViewFromInteraction`, `CreateViewFromMessage` | View over an already-sent (or to-be-sent) plain channel message. No ephemeral support. |
| `util/InteractionView.ts` | `InteractionView` (class only) | View whose first `update()` *is* the interaction reply. Supports ephemeral replies and modals. The framework's UI backbone (settings editor, `/ajuda`). |
| `util/ViewRouter.ts` | `ViewRouter` | Page-stack navigation over any view (`AnyView`). |
| `util/components/PaginatorComponent.ts` | `createPaginator(view, pages, flags?, controlStyle?)` | Previous/select/next pagination over `AnyView`. |
| `util/components/EmbedCreatorComponent.ts` | `EmbedCreator(view, filter, options?)` | Full interactive embed editor over `AnyView`. |
| `util/stringRelated.ts` | `genRandomHexId()` | `Math.floor(Math.random() * 16777215).toString(16)` — 1–6 hex chars, no padding. Used for view ids. |
| `types.d.ts` | `AnyView`, `MessageViewUpdate` | Shared contract every component programs against. |

> **Legacy note:** `util/classes/EmbedMenu.ts` was **removed** (with the
> `automod` module, its last consumer, and `embedMenuAskForString`).
> Do not resurrect it — new interactive UI is built with these views.

---

## 1. Why views exist

Discord component interactions are stateless: a button click arrives as a fresh
`interactionCreate` on the client, with nothing tying it back to your command
invocation except `interaction.message.id` and `interaction.customId`. Without
a framework layer, every interactive command hand-rolls:

- a collector/listener that matches clicks to *its* message,
- a scoping token so two live instances of the same UI (or a view and its
  clone) don't both react to the same click,
- rendering of the next state (edit the message) plus acknowledgement of the
  component interaction (`deferUpdate()` / `reply()`) inside Discord's ~3s
  window,
- cleanup: stop listening, stop the timer, when the flow finishes, times out,
  or the host message is deleted.

A *view* is that layer, once: each view owns one message, registers
client-level listeners, namespaces its components' `customId`s with a random
view id, emits one event per click, and re-renders the message via `update()`.

---

## 2. Core routing scheme

Everything rests on string surgery on `customId`. Three rules:

### 2.1 Suffixing on render — `addRandomIdToButtons`

Both view classes duplicate the same helper. Every `update(view)` (when
`view.components` is present) maps each row/component and rewrites its
`customId`:

```ts
const split = customId.split("-")
const viewId = split.pop()
if (viewId === id) return component          // already suffixed for this view
component.setCustomId(customId + '-' + id)   // append -<viewId>
```

Consequences worth internalising:

- **Mutation:** the `ActionRowBuilder`s you pass in are mutated in place
  (`setComponents`, `component.setCustomId`). The same objects land in
  `latestUpdate`. Build fresh builders per render (the idiomatic consumers,
  e.g. `defaults/commands/help.ts`, construct new rows inside each handler).
  Reusing one row across two *different* views/clones accumulates suffixes:
  `nextPage-<idA>-<idB>`, because the guard only skips when the last segment
  already equals the current view's id.
- Rendering twice through the *same* view is safe: second pass sees its own id
  as the last segment and leaves the `customId` alone.
- It assumes every component has a `custom_id` (`(component.toJSON() as any).custom_id.split(...)`).
  Link buttons have no `custom_id` — don't put them in rows passed to `update()`.

### 2.2 Parsing on click — first / middle / last

The client-level `interactionCreate` listener (registered per view, §3) does:

```ts
if ((interaction as any).message?.id === this.msgId) {
    const split = (interaction as any).customId.split("-")
    const id = split.shift()                 // FIRST segment  = event name
    if (this.extraFilter(interaction)) {
        if (this.timeout) this.timeout.refresh()
        const viewId = split.pop()           // LAST segment   = view id
        if (/* viewId mismatch */) return    // silently ignore
        super.emit(id, interaction, split)   // MIDDLE segments = args[]
        super.emit("any", interaction)
    }
}
```

So a rendered `customId` is:

```
<event>[-<arg1>-<arg2>-…]-<viewId>
│       │                 │
│       │                 └─ last segment: scoped routing token (genRandomHexId,
│       │                    or a ViewRouter snowflake page id, §8)
│       └─ middle segments: opaque string args, delivered as ONE array (§7)
└─ first segment: the EventEmitter event name
```

Example: button `nextPageSelect-2` rendered through a view →
`nextPageSelect-2-<viewId>` on Discord → click emits
`view.emit("nextPageSelect", interaction, ["2"])`
(`defaults/commands/help.ts:489` parses `args[0]`).

### 2.3 The mismatch check differs — pre-rendered buttons

| | Guard | `customId` with **no** suffix (plain `"main"`) |
| --- | --- | --- |
| `MessageView` | `if (viewId && viewId !== this.viewId) return` | `split` after `shift()` is `[]`; `pop()` → `undefined` (falsy) → **event fires anyway** |
| `InteractionView` | `if (viewId !== this.viewId) return` | `undefined !== this.viewId` → **silently dropped** |

Practical consequence: buttons rendered **before** a view wraps a message
(e.g. `CreateViewFromMessage` over a message somebody else sent with plain
ids) keep working in `MessageView` **only if the id is a single segment**
(`"main"` → event `main`, args `[]`). A pre-rendered `"editField-3"` has last
segment `"3"` ≠ view id, so even `MessageView` ignores it until the component
is re-rendered through `update()` (which appends the suffix). In
`InteractionView` there is no rescue at all: unsuffixed buttons never route.
That is why manually `interaction.reply()`-ing with components *before*
wrapping in an `InteractionView` produces dead buttons (§12).

Note the ordering inside the filter block: the timeout is refreshed **before**
the view-id check, so any filtered-in interaction on the same message id
refreshes this view's timer even when the click carries a *clone's* suffix and
is then dropped.

---

## 3. Lifecycle: listeners, timeouts, cleanup

Every view instance registers exactly two client listeners:

```ts
this.client.on("interactionCreate", this.interactionListener)
this.client.on("messageDelete", this.messageDeleteListener)
```

- `interactionListener` — §2.2. The outer guard is
  `interaction.message?.id === this.msgId`: clicks on other messages are
  ignored in O(1) (well, per live view). `msgId` is the sent message's id
  (`"0"` sentinel until known, §6).
- `messageDeleteListener` — if the deleted message is this view's,
  `emit("deleted", deleted)` then `destroy("deleted")` (which emits `"end"`
  with reason `"deleted"`).

**Lifecycle event is `"deleted"`, not `"delete"`.** On host-message deletion
the view emits `"deleted"` (payload: the deleted `Message`) *before* `"end"`,
while listeners are still attached. ⚠ `"delete"` is the **button-customId
namespace**, not a lifecycle event: a button with customId `delete-<index>`
emits `view` event `"delete"` with `(interaction, args)` via §2.2 routing —
those handlers are legitimate and untouched. Never use `"delete"` for
lifecycle handling (it will not fire on message deletion, and would receive a
`ButtonInteraction`, not a `Message`, on such button clicks); use `"deleted"`
for the deleted message, or `"end"` and check the reason (`"deleted"`).

`destroy(reason?)` is the single cleanup path (also the timeout path):

```ts
if (this.timeout) clearTimeout(this.timeout)
super.emit("end", reason || "destroy")
this.removeAllListeners()
this.client.removeListener("interactionCreate", this.interactionListener)
this.client.removeListener("messageDelete", this.messageDeleteListener)
```

- Reasons in practice: `'time'` (timeout fired), `'deleted'` (host message
  deleted), `'destroy'` (explicit `destroy()`/router destroy), or any custom
  string you pass.
- `destroy()` is idempotent-ish (removing absent listeners is a no-op) but
  **re-emits `"end"` on every call** — consumers guard with `once('end', …)`
  or a settled flag.
- After destroy, `update()` still works (it just edits the message / replies
  via the stored interaction). This is load-bearing: the settings editor's
  timeout handler runs *inside* `"end"` handling and calls `view.update(...)`
  to stamp `Tempo esgotado` (§6.4). Destroy only detaches routing + timer.

### Timeout mechanics (both classes)

- Default **60 000 ms**. Passing `timeout: 0` disables the timer entirely
  (constructor skips `setTimeout`; `refreshTimeout()` becomes a no-op).
- `setTimeout(ms)` — public method (shadows nothing; call it explicitly):
  clears any existing timer, arms `destroy('time')`, returns the
  `NodeJS.Timeout`.
- `refreshTimeout()` — `timeout.refresh()` if armed. Called automatically on
  every accepted interaction (§2.2) and by `PaginatorComponent.init()`.
- `setExtraFilter(fn)` / `setId(id)` — replace the filter / view id, return
  `true`. `setId` is how `ViewRouter` re-scopes components per page (§8);
  `setMsgId` is `protected` and used by `clone()`/parent propagation.

---

## 4. Shared contract: `AnyView` / `MessageViewUpdate`

```ts
// types.d.ts
type MessageViewUpdate = BaseMessageOptions
type AnyView = MessageView | InteractionView
```

`MessageViewUpdate` is literally discord.js `BaseMessageOptions`
(`content`, `embeds`, `components`, `files`, …) — anything you could pass to
`message.edit()` / `interaction.reply()`.

Components in `util/components/` and `ViewRouter` program against `AnyView`
only. The surface they rely on:

| Member | `MessageView` | `InteractionView` |
| --- | --- | --- |
| `update(view): Promise<boolean>` | edits `this.message` | `reply` once → `editReply` (§6.2) |
| `clone()` | same message, new view id (§5.4) | same interaction, new view id, parent link (§6.3) |
| `destroy(reason?)`, `setTimeout(ms)`, `refreshTimeout()` | ✓ | ✓ |
| `on(event, handler)` (EventEmitter) | ✓ | ✓ |
| `Channel`, `Id` getters | ✓ | ✓ |
| `latestUpdate` | seeded from the wrapped message | seeded `{content: "No content yet defined"}` |
| `Message` getter | ✓ (`this.message`) | — |
| `Interaction` getter | — | ✓ (`this.interaction`) |
| `showModal(i, modal)` | — | ✓ (§6.3) |

So code typed `AnyView` must not touch `.Message`, `.Interaction`, or
`showModal` — those are class-specific. `latestUpdate` is assigned the exact
object passed to `update()` *before* the edit/reply is attempted, so a failed
render still updates `latestUpdate` (and its components' `customId`s, mutated
in place).

---

## 5. `MessageView` — plain channel messages

### 5.1 Factories (use these; the header says "do not use the class directly")

| Factory | Signature | When |
| --- | --- | --- |
| `CreateView` | `(channel, client, view, options?)` | Fresh message: `channel.send(view)` then wraps the sent message. Default choice for text-command flows. |
| `CreateViewFromMessage` | `(message, client, options?)` | A message already exists (sent by game logic, a giveaway draw, `message.reply`, …). Wraps it; nothing is sent. Pre-rendered single-segment button ids keep routing (§2.3). |
| `CreateViewFromInteraction` | `(interaction, client, view, options?)` | Compatibility path: `interaction.reply({...view, fetchReply: true})` then wraps. Header: *"Not recommended since there exists the interaction view"*. Quirk: if the interaction is not repliable the returned promise **never settles** (no resolve/reject branch); if `interaction.channel` is null it rejects `'Interaction channel not found'`. |

`options` for all three: `{ filter?: (interaction: RepliableInteraction) => boolean }`
(the `ExtraOptions` type). No ephemeral option exists — header comment:
*"No support for ephemeral messages since they have a completely different way
of updating with discord.js."*

### 5.2 Constructor

```ts
new MessageView(message, channel, client, filter?, timeout?)
```

- `msgId = message.id`; `latestUpdate` seeded from the message's current
  `embeds`, `components`, `content`, `files` (attachments as array).
- `viewId = genRandomHexId()` (field initializer — every instance, including
  clones, gets a fresh one unless `setId` overrides).
- Timeout: unless `timeout === 0`, arms `timeout || 60000`; records
  `timeoutMs = timeout ?? null` for `clone()`.
- Registers the two client listeners (§3).

### 5.3 Getters & `update()`

- `Channel` → channel (cast `GuildTextBasedChannel`), `Message` → wrapped
  message, `Id` → `msgId`.
- `update(view): Promise<boolean>` — suffixes components (§2.1), stores
  `latestUpdate`, then `this.message.edit(view)`. Resolves `true` on success,
  `false` on **any** edit error (swallowed, not logged, never rejects).
  Callers that care check the boolean; most don't.

### 5.4 `clone()` semantics

```ts
const cloned = new MessageView(this.message, this.channel, this.client,
                               this.extraFilter, this.timeoutMs ?? undefined)
cloned.setMsgId(this.msgId)
```

- **Shared message:** same `Message` object, channel, client, `msgId`, and
  the same `extraFilter` function reference.
- **Fresh routing identity:** constructor generates a *new* `viewId`, so
  components rendered through the clone carry the clone's suffix and the
  original view silently ignores those clicks (and vice versa) — §2.2.
  This is the sanctioned way to run a sub-flow on the same message without
  the parent's handlers firing: `EmbedCreator` and `waitForUserInput` both
  clone before taking over the message (§10.3, §11).
- **Timeout quirks:** a custom `timeoutMs` (e.g. 120 000) is preserved. But an
  original `timeout: 0` (disabled) records `timeoutMs = null`, so the clone
  is constructed with `undefined` → **re-arms the 60 s default**. A
  never-replied/disabled timer does not survive cloning as disabled.
- `latestUpdate` is *not* inherited from the parent instance — the clone
  re-seeds it from `this.message` in its constructor.
- Clones are independent listeners on the client: each must be `destroy()`ed
  (or it lives until its own timeout/deletion). Destroying a clone never
  destroys the parent.

---

## 6. `InteractionView` — interaction replies, ephemeral, modals

There is **no factory** in `InteractionView.ts` (despite the header comment
saying "use the CreateView function"); idiomatic consumers construct the class
directly — `defaults/commands/help.ts:389`, `defaults/commands/settings.ts:91`,
every `settings/DefaultTypes/*`. Follow them.

### 6.1 Constructor

```ts
new InteractionView(interaction, channel, client,
                    { ephemeral?, filter?, timeout? }?, parent?)
```

- `latestUpdate` seeded `{ content: "No content yet defined" }`
  (consumed by `ViewRouter`'s default base route, §8).
- `msgId` seeded from `(interaction as any)?.message?.id` **if present** —
  i.e. when constructed/cloned while associated with an existing message
  (component interaction) the listener is live immediately. For a fresh slash
  interaction it's the `"0"` sentinel and becomes live after the first
  `update()` reply (§6.2).
- `ephemeral`: only copied when truthy (`if (extendedOptions?.ephemeral)`),
  so omitting it and passing `false` are indistinguishable — default public.
- `filter` → `extraFilter` (default `() => true`, §12 checklist).
- Timer: unless `timeout === 0`, arms `timeout || 60000`.
- `parent` (5th arg) is internal — only `clone()` passes it (§6.3).

Getters: `Channel`, `Interaction`, `Id` (= current `msgId`, `"0"` before the
first reply). `setTimeout` / `refreshTimeout` / `setId` / `setExtraFilter` /
`destroy` behave exactly as in §3.

### 6.2 `update()` — reply-then-editReply flow

```ts
if (this.interaction.replied) {
    await this.interaction.editReply(view)        // subsequent renders
} else {
    await this.interaction.reply({ ...view,
        fetchReply: true, ephemeral: this.options.ephemeral })  // first render
    this.msgId = msg.id
    if (this.parent) this.parent.setMsgId(msg.id)
}
```

- Resolves `Promise<boolean>`; failures resolve `false` (the reply branch
  `console.log`s the error; the `editReply` branch swallows silently).
  `latestUpdate = view` is stored before either branch runs.
- `fetchReply: true` is forced *after* spreading your view, and `ephemeral` is
  forced to the constructor option — setting `ephemeral` inside the
  `update()` payload has no effect on the first reply.
- **First-render bookkeeping is the point:** the returned message's id is
  recorded as `msgId` (activating this view's `interactionCreate` listener)
  and, for a clone, propagated to its parent via `parent.setMsgId(...)` so
  the parent also starts routing — but clicks carry the *clone's* suffix, so
  the parent's strict check drops them (§2.3). Each view only ever receives
  clicks for components it rendered itself.
- Because `replied` is checked on the shared interaction object, a clone of
  an already-replied parent goes straight to `editReply`.

### 6.3 `showModal()` and `clone()`

```ts
showModal(interaction: ButtonInteraction | StringSelectMenuInteraction, modal: ModalBuilder)
```

- Throws the string `"No customID"` when `modal.data.custom_id` is unset —
  **always** `setCustomId(...)` on the modal first. (The throw happens inside
  an async `Promise` executor; in practice treat a missing id as "the submit
  handler will never fire and the modal never shows".)
- Suffixes the modal's id with `-<viewId>` and calls
  `interaction.showModal(modal)`. A modal counts as the interaction
  acknowledgement, so the button handler must call `showModal` *instead of*
  `deferUpdate()`. On submit, the modal interaction carries `customId`
  `"<id>-<viewId>"`, passes the §2.2 parse, and emits event `<id>` —
  consumers listen `view.on('abc', async (i: ModalSubmitInteraction) => …)`
  with a handler name matching the *unsuffixed* modal id
  (`settings/DefaultTypes/stringModal.ts:92`, modal built at `:175-189`).
- `clone()`:
  ```ts
  new InteractionView(this.interaction, this.channel, this.client,
      { ephemeral: this.options.ephemeral, filter: this.extraFilter }, this)
  cloned.setMsgId(this.msgId)
  ```
  New `viewId`; **timeout is not carried over** — the clone always gets the
  60 s default (the options object has no `timeout` key). The `parent` link
  is what makes §6.2's `setMsgId` propagation work. Used heavily by settings:
  `arr.ts` clones the view to run a child editor on the same message, then
  `cloned.destroy()`s it and re-renders the parent (§11).

### 6.4 Timeout behaviour in consumers — the `Tempo esgotado` pattern

Views do nothing visible on timeout by themselves; `destroy('time')` just
emits `"end"` with `'time'`. Consumers stamp the message themselves. Two
idioms in-tree:

```ts
// defaults/commands/settings.ts:95 — settings editor (4 min view)
view.once('end', (reason) => {
    if (reason !== 'time') return
    view.update({ embeds: [], components: [], content: 'Tempo esgotado' })
})
```

```ts
// settings/DefaultTypes/boolean.ts:87 — per-setting editor
view.on('end', async (reason: string) => {
    if (reason !== 'time') return
    await view.update({ embeds: [timedOutEmbed], components: [] })
    resolve(value)   // settle the flow's promise with the untouched value
})
```

Both work *after* destroy because `update()` doesn't check a destroyed flag
(§3). Note the settings shell attaches its `'end'` handler to the top-level
view before `setting.run(view)`; each `DefaultTypes` editor attaches its own
to the (possibly cloned) view it receives.

---

## 7. Handler signatures — what the args really are

Registration is plain `EventEmitter.on`. Emission (per accepted click):

| Event | Emitted as | Handler shape |
| --- | --- | --- |
| `<firstSegment>` | `emit(id, interaction, split)` where `split` is the leftover array after `shift()` + `pop()` | `(interaction, args: string[]) => …` — **one array argument**, not spread params. `args[0]` is the first middle segment. |
| `"any"` | `emit("any", interaction)` | `(interaction) => …` — **no args array at all**. |
| `"end"` | `emit(reason \|\| "destroy")` from `destroy()` | `(reason: string) => …` |
| `"deleted"` | `emit("deleted", deletedMessage)` before `destroy("deleted")` / `"end"` (§3) | `(deletedMessage: Message) => …` — lifecycle only, on host-message deletion. ⚠ `"delete"` is **not** this event: it is the button-customId namespace (`delete-<index>` → `(interaction, args)`, row above) and must not be used for lifecycle handling. |

Worked examples from `defaults/commands/help.ts`:

```ts
view.on('nextPageSelect', (i: ButtonInteraction, args: string[]) =>
    goToPage(i, parseInt(args[0])))                       // "nextPageSelect-2-<id>"
view.on('viewPerms', async (i: ButtonInteraction, args: string[]) => {
    const [type, name] = args[0].split(':')               // "viewPerms-text:prune-<id>"
    …
})
view.on('main', async i => { … })                         // "main-<id>", args === []
```

And `"any"` from `settings/DefaultTypes/boolean.ts:64` (toggle on any click):

```ts
view.on('any', async (i: ButtonInteraction) => { await i.deferUpdate(); … })
```

### Acknowledgement convention — `deferUpdate()` or reply, always

The view's `update()` edits the host message via `message.edit()` /
`editReply()` on the *original* interaction — that does **not** acknowledge
the component interaction that was just clicked. Discord expects an ack
within ~3 s or the user sees a failed interaction. Every in-tree handler
therefore starts with one of:

- `await i.deferUpdate()` — then `view.update(...)` renders the next state
  (the overwhelmingly common pattern; see `help.ts`, `PaginatorComponent`
  handlers, `EmbedCreatorComponent` handlers);
- `await i.reply({…, ephemeral: true})` — for side messages that don't change
  the view (paginator at-bound notices, `EmbedCreator` export);
- `await view.showModal(i, modal)` — opens a modal as the ack (§6.3).

Ordering caveats: named handlers run **before** `"any"` handlers on the same
click (two synchronous emits), and `EventEmitter` does not await async
handlers — if both a named handler and an `"any"` handler call `deferUpdate()`,
the second throws (already acknowledged) as an unhandled rejection. Pick one
acknowledgement owner per click.

---

## 8. `ViewRouter` — page-stack navigation over an `AnyView`

`util/ViewRouter.ts`. Wraps one view and adds browser-like back/forward pages.
No framework consumers in-tree; it is module-facing infrastructure.

```ts
new ViewRouter(logger, view, baseRouteFn?)
```

- Keeps a Winston child logger (`service: 'ViewRouter'`).
- `namedRoutes` starts with `"/"` → `baseRouteFn ?? (() => view.latestUpdate)`.
- Calls `forwardEvents(view, this)` (§8.1) and registers
  `view.on("returnPage", async () => { await this.pop() })` — note this
  internal handler receives but **ignores the interaction**: it does not
  `deferUpdate()`; `pop()` re-rendering the message is the only ack-adjacent
  action, so a `returnPage` click can still surface as unacknowledged unless
  something else acks it.

### 8.1 `forwardEvents` — emit monkey-patching

```ts
function forwardEvents(forwarder, forwarded) {
    const forwarderEmit = forwarder.emit
    forwarder.emit = function (eventName, ...args) {
        forwarded.emit.apply(forwarded, [eventName, ...args])  // router first
        forwarderEmit.apply(forwarder, [eventName, ...args])   // then the view
        return true
    }
}
```

Implications:

- **Router listeners run before the view's own listeners** for the same event,
  and an exception in a router listener prevents the view's handlers from
  running at all.
- `emit` always returns `true`, breaking the `EventEmitter` contract
  (callers checking "did anyone listen?" are misled).
- The patch lives on the instance forever. `router.destroy()` only calls
  `view.destroy()` — it does not unpatch. Wrapping the same view in a second
  router **chains** patches (events forward twice, through both routers).
- Because every `view.emit` (including `"end"` from `destroy`) is forwarded,
  `router.on('end', …)` works. The commented-out `setView()` in the source is
  there precisely because swapping views would need re-patching + re-binding
  the `returnPage` listener — don't try to swap `router.view` ad hoc.

### 8.2 Stack model

```ts
type Page = { style: MessageViewUpdate, id: string }   // stack: Page[]
```

- `push(update)` — `id = snowflaker.nextHexId()` (note: longer than
  `genRandomHexId`, taller customId budget); pushes `{style: update, id}`,
  then `view.setId(id)` so the subsequent `update()` suffixes components with
  the **page id**; appends forced rows (§8.3); `await view.update(update)`;
  returns `id`. Mutates your `update.components`.
- `pop()` — pops the top page; if none, returns `undefined`. If the stack is
  now empty, returns the **popped page's id and renders nothing** (the
  message keeps showing the popped page, still routed to this view).
  Otherwise `view.setId(top.id)` and `await view.update(top.style)` —
  re-renders the **new top** (this was fixed; older notes claiming it
  re-rendered the popped page are stale). Returns `top.id`.
- `pushToNamed(route, context)` — looks up `namedRoutes[route]` (logs an
  error and returns if missing), computes `viewFn(context)`, then
  **`clearStack()`** and `push(...)`. Named routes are roots: pushing one
  discards all unnamed stack history, so a later `pop()` has nowhere to go.
- `addNamedRoute(name, viewFn)` — registers
  `(context: Record<string, any>) => MessageViewUpdate`.
- `clearStack()` — `this.stack = []` (no render). `update(u)`/`destroy()` —
  thin delegates to the wrapped view.

### 8.3 Forced rows — `setRows(rows)`

`setRows` **replaces** `forcedRows` (not append). Every `push()` appends them:
`update.components = [...update.components, ...forcedRows]`, or assigns
`forcedRows` when the page has no components — the classic use is a permanent
"← Voltar / returnPage" row on every page (pair it with the constructor's
built-in `returnPage` → `pop()` wiring). They are baked into the stored page
`style` at push time (and those row objects get suffix-mutated per §2.1), so
changing `setRows` later only affects future pushes.

---

## 9. `PaginatorComponent` — `createPaginator`

`util/components/PaginatorComponent.ts` (class not exported).

```ts
await createPaginator(view, pages, flags?, controlStyle?)  // → PaginatorComponent
createPaginator(view, pages, [PaginatorFlags.Wrap, PaginatorFlags.AutoInit,
                              PaginatorFlags.RemoveSelect]) // as in arr.ts:149
```

`Page = BaseMessageOptions & { hasControls?: boolean }`.

### Flags (`PaginatorFlags`)

| Flag | Bit | Meaning |
| --- | --- | --- |
| `Wrap` | `1<<0` | Next on last page → page 0; previous on page 0 → last page. Without it, boundary clicks get an ephemeral `"Você está na última página"` / `"…primeira página"` reply. |
| `AutoInit` | `1<<1` | `createPaginator` awaits `paginator.init()` (renders page 0 + refreshes view timeout). |
| `RemoveSelect` | `1<<2` | No `selectPage` button; also suppresses the page-select menu entirely. |
| `RemovePrevious` | `1<<3` | No previous button. |
| `RemoveNext` | `1<<4` | No next button. |

Default when `flags` omitted: `[Wrap]`. `Remove*` filtering is
**non-destructive**: `addPaginationControls` filters a spread copy
`[...this.buttons]` per render, so toggling flags/rendering repeatedly never
shrinks the component's own button trio. `controlStyle` (`{previousButton?, nextButton?, selectButton?}`)
replaces individual default buttons wholesale.

Default buttons (PT-BR, all `Primary`): `previousPage` "Anterior",
`selectPage` "Selecionar" 🔍, `nextPage` "Próximo". The constructor binds
`view.on(nextPage|previousPage|selectPage|selectPageMenu, …)`.

### Rendering

- `updateView(page, {withSelect?})` — optionally runs the page through the
  `pageUpdate` fn (§9.1), then renders `addPaginationControls(pageData)`
  through `view.update()`.
- `addPaginationControls(page)` — **mutates the stored page once**:
  sets `page.hasControls = true`, pushes one controls row onto
  `page.components` (creating the array if needed). The `hasControls` guard
  prevents duplicate rows on later renders of the same page object.
- Page 0 **is reachable**: `previousPageInteraction` decrements when
  `currentPage - 1 >= 0` (page 1 → 0), wraps to last only from page 0, and
  `nextPageInteraction` wraps last → 0 under `Wrap`. Boundary replies are
  ephemeral `i.reply(...)` instead of deferring; success paths
  `deferUpdate()` *after* moving the index, then `updateView`.
- **Stale-count caveat:** interaction handlers and `setPage`/`alterPage`
  bounds use `this.totalPages`, captured from `pages.length` at construction.
  `updateView` separately derives the live `this.pages.length` for the select
  menu. Callers that replace `paginator.pages` wholesale (as `arr.ts` does on
  every edit) must be aware navigation bounds lag reality — `arr.ts` also
  passes `RemoveSelect`, sidestepping the menu path.

### The page-select menu

`selectPage` button → `deferUpdate()` → `updateView(current, {withSelect: true})`:

- Only when `totalPages > 1` and `RemoveSelect` is unset; otherwise degrades
  to a plain controls render.
- Renders on a **shallow copy** `{...pageData, components: [...components]}` —
  so the select row never leaks into the stored page that later
  previous/next renders reuse (the copy absorbs `addPaginationControls`).
- Inserts the menu row **above** the controls row (spliced before the last
  component); if the page already has ≥ 5 rows (Discord's max) the menu is
  skipped and the plain controlled render is used.
- `buildPageSelectMenu`: `customId: 'selectPageMenu'` (event name
  `selectPageMenu`, so §2.2 routing applies), placeholder "Selecione uma
  página", options capped at `min(totalPages, 25)` (Discord's select cap),
  label from the page's first embed title (`"<i+1>: <title>"`, falling back to
  `"Página <i+1>"`, truncated to 100 chars), value = stringified index,
  `default` on the current page.
- `selectPageMenuInteraction` — parses `values[0]`, `deferUpdate()`s, jumps
  to that index and re-renders **without** the menu; invalid/out-of-range
  values re-render the current page.

### 9.1 Public API

| Member | Behaviour |
| --- | --- |
| `init()` | `updateView(currentPage)` + `view.refreshTimeout()`. |
| `setUpdateFunction(fn)` | Registers `PageUpdateFn = (page) => Awaitable<Page>`; applied on **every** `updateView` before controls are added. Returns `this`. |
| `alterPage(page, newPage)` | Bounds-checked (vs `totalPages`); replaces `pages[page]`; re-renders only if it's the current page. |
| `setPage(page)` | Bounds-checked; sets `currentPage`, renders. This is how `arr.ts` refreshes after wholesale `paginator.pages = generatePages(...)`. |
| `nextPage()` / `previousPage()` | Programmatic (no interaction): move + render if in bounds. **No wrap** — no-ops at the ends, unlike the button handlers. |
| `currentPage`, `totalPages`, `pages`, `view`, `flags` | Public fields; `pages` is freely assignable (see stale-count caveat). |

---

## 10. `EmbedCreatorComponent` — interactive embed editor

`util/components/EmbedCreatorComponent.ts`; export
`EmbedCreator(view: AnyView, filter: (m: Message) => boolean, options?): Promise<EmbedBuilder>`.

```ts
type EmbedCreatorOptions = {
    shouldComplete?: boolean,   // show Finalizar + wait for it (§10.1)
    data?: APIEmbed,            // seed embed instead of the placeholder default
}
```

- It **clones your view immediately** (`const newView = view.clone()`) and
  does all rendering/handlers on the clone — the passed-in view's handlers
  never fire for these clicks (clone suffix, §5.4/§6.3). Your `filter` is a
  *message* filter for text capture (typically
  `m => m.author.id === view.Interaction.user.id`, see
  `settings/DefaultTypes/embed.ts:27`), separate from the view's interaction
  filter.
- Initial render: embed (from `options.data` or a PT-BR placeholder) +
  control rows; `content: ''`.
- **All UI text is hardcoded PT-BR** (button labels, questions, errors). There
  is no i18n hook — plan accordingly.

### 10.1 `shouldComplete` semantics

- `shouldComplete: true` → a third row with the `finish` "Finalizar" (Success)
  button is added, and the promise stays pending until it is clicked:
  handler `deferUpdate()`s, `destroy()`s the clone, resolves the live
  `EmbedBuilder`. This is the settings-embed flow (`embed.ts`).
- `shouldComplete` falsy → no finish row, and the promise **resolves
  immediately** after handlers are registered with the (still mutable) embed
  builder. The UI stays alive on the clone until its own timeout/deletion.

### 10.2 Sub-flow inventory (event names = unsuffixed customIds)

Top-level rows — row 1: `title`, `description`, `color`, `image`, `thumbnail`;
row 2: `field`, `footer`, `author`, `import` (Secondary), `export`
(Secondary); row 3 (`shouldComplete` only): `finish`.

| Flow | Click path | Notes |
| --- | --- | --- |
| Title / description | `title` / `description` → prompt → set | Text via `waitForUserInput` (§10.3). |
| Color | `color` → prompt | Must start with `#` and pass `resolveColor`; invalid → error embed + rows re-rendered, flow continues (no reject). |
| Image / thumbnail | `image` / `thumbnail` → prompt | Accepts a URL **or an uploaded attachment** (§10.3); validated by `setImage`/`setThumbnail` try/catch → error embed, continue. |
| Footer | `footer` → submenu `footerText` / `footerIcon` / `footerRemove` | Text prompt; icon prompt (preserves existing footer text); remove sets footer `null`. |
| Author | `author` → `authorName` / `authorIcon` / `authorRemove` | Mirrors footer; remove sets author `null`. |
| Fields | `field` → `addField` / `editField` / `removeField` (edit/remove shown only when fields exist) | `addField`: prompt name, then value. `removeField` → `deleteFieldSelect` (select of field names → `spliceFields(i,1)`). `editField` → `editFieldSelect` → buttons `editFieldName-<idx>`, `editFieldValue-<idx>`, `editFieldInline-<idx>`, `editFieldPosition-<idx>` — the textbook §2.2 mid-arg usage: handlers read `args[0]` (`(i, args) => parseInt(args[0])`). Position is 1-based prompt → remove-then-insert at `position-1`. |
| Import | `import` → prompt → `JSON.parse` → `new EmbedBuilder(json)` | Invalid JSON/embed → error embed, continue. |
| Export | `export` → ephemeral `i.reply` with the JSON code block | Uses `reply`, not `deferUpdate` — the ack is the ephemeral message. |
| Finish | `finish` → `deferUpdate`, clone `destroy()`, resolve | Only rendered under `shouldComplete`. |

Every sub-handler `deferUpdate()`s its click first, renders its prompt/submenu
through the clone, and after a successful edit re-renders
`{embeds: [embed], components: rows}`. Validation failures re-render the error
embed with the top-level rows and *return* (the editor survives).

### 10.3 `waitForUserInput` — text/attachment capture

Internal helper used by almost every sub-flow. It clones the passed view
**again**, renders the question (`components: []`), then opens
`channel.createMessageCollector({filter, time: 30_000})` on the view's channel:

- Message **with text content** → optionally deletes that message
  (`deleteCollected`, default on), stops the collector, resolves the content
  string. (The inner clone is *not* destroyed on this path — it expires on its
  own 60 s clone timer; all its ids are distinct, so it never steals clicks.)
- Message with **no text** (attachment-only) → stops, `destroy()`s the inner
  clone, resolves the first attachment's URL. Attachments are never deleted
  even under `deleteCollected` (deleting would remove the file from the
  server). A caption+image message resolves as *text*, image lost.
- Collector end (timeout) → destroys the inner clone, rejects with the reason.
  Callers `.catch(() => undefined)` and convert to the PT-BR
  `"Você não respondeu a tempo"` error embed, rejecting the whole
  `EmbedCreator` promise (mostly with whatever the error render returned) —
  i.e. **a single unanswered prompt kills the editor**, unlike validation
  errors which recover.

---

## 11. Idiomatic consumer walkthrough

`defaults/commands/help.ts` (slash `/ajuda`, browse mode) is the reference
`InteractionView` consumer:

```ts
const view = new InteractionView(interaction, interaction.channel as TextBasedChannel, client, {
    filter: i => i.user.id === interaction.user.id,          // invoker-only
})
await view.update({ embeds: [mainEmbed], components: [moduleSelectRow] })  // first update = the reply

view.on('moduleSelect', async i => { await i.deferUpdate(); …; await view.update({…}) })
view.on('nextPageSelect', (i, args) => goToPage(i, parseInt(args[0])))      // mid-arg
view.on('viewPerms', async (i, args) => { const [type, name] = args[0].split(':'); … })
```

Patterns to copy: construct the view **before** any reply; scope with a
`filter`; let the first `update()` be the interaction reply; `deferUpdate()`
first in every handler; build fresh rows per render; encode structured data
in the arg segment with `:` (not `-`, §12).

`settings/DefaultTypes/arr.ts` shows composition: it runs a
`createPaginator(view, …, [Wrap, AutoInit, RemoveSelect])`, and for
add/edit it `view.clone()`s, runs the child editor's `run(cloned)` against the
clone, `cloned.destroy()`s afterwards, mutates `paginator.pages`, then
`paginator.setPage(current)` to re-render — while the parent view's own
handlers (`select`, `confirm`, `add`, `remove`, `removeSelect`) stay live
because clicks on the clone carry the clone's suffix (§6.3).

---

## 12. Authoring guide

### 12.1 `MessageView` vs `InteractionView` — decision table

| Question | `InteractionView` | `MessageView` |
| --- | --- | --- |
| Flow starts from a slash/component interaction that hasn't replied yet | ✅ first `update()` replies | ❌ (would need `CreateViewFromInteraction` — discouraged) |
| Ephemeral reply needed | ✅ `{ephemeral: true}` | ❌ unsupported |
| Modal needed (`showModal`) | ✅ | ❌ |
| View handed to standalone `run(view)` functions (settings) | ✅ no message needed until first render | awkward |
| Flow starts from a text command / plain `channel.send` | works, but unnaturally | ✅ `CreateView` |
| UI must attach to an already-sent message (games, giveaways) | ❌ | ✅ `CreateViewFromMessage` |
| Tests/tools need the concrete `Message` | via `fetchReply` only | ✅ `view.Message` |

### 12.2 `customId` naming rules

1. **Event name = first segment, single token, no `-`.** `nextPageSelect`
   ✅; `next-page` emits event `next` — a classic silent bug.
2. **Args go in middle segments.** Join structured args with `:` (or similar),
   never `-` unless you intend multiple `args[]` entries:
   `viewPerms-text:prune` → `args[0].split(':')`. A hyphenated arg yields
   several entries and breaks the "already suffixed" guard only if rendered
   *without* the view (§2.1).
3. **Budget the 100-char Discord limit:** `<event>-<args>-<viewId>` must fit.
   `genRandomHexId()` is ≤ 6 chars; `ViewRouter` page ids are snowflake-hex
   (much longer) — keep router page customIds short.
4. **Suffix is appended by `update()` for you.** Author ids *unsuffixed*
   (`"confirm"`, not `"confirm-<something>"`); if you hardcode a trailing
   segment it will be parsed as args/view-id per §2.2/§2.3.
5. Select-menu values are **not** customId segments — they ride in
   `interaction.values`, independent of this scheme.

### 12.3 Checklist for every new view

- [ ] Construct the view **before** replying/sending its components; let
      `update()` (factory or first render) do the send/reply so ids get
      suffixed. Pre-rendered unsuffixed ids only survive in `MessageView`
      single-segment form (§2.3).
- [ ] Pass a `filter` scoping to the invoker —
      `i => i.user.id === interaction.user.id` (or message author). Default
      filter is `() => true`: **anyone** can click your buttons otherwise.
      A rejected click is silently ignored (no feedback to the clicker).
- [ ] Every handler acks: `deferUpdate()` (then `view.update()`), ephemeral
      `reply()`, or `showModal()` — exactly one ack owner per click (§7).
- [ ] Fresh `ActionRowBuilder`/`ButtonBuilder` objects per render; never
      reuse row objects across views/clones (`update()` mutates them, §2.1).
- [ ] `destroy()` on completion (clones included); rely on timeout only as a
      backstop.
- [ ] Handle `'end'` with `reason === 'time'` to stamp a timeout state
      (`Tempo esgotado` pattern, §6.4) and settle your promise there.
- [ ] Set an explicit `timeout` for long flows (settings editor uses 4 min);
      remember interactions auto-refresh it, and `InteractionView.clone()`
      resets it to 60 s (§6.3).
- [ ] Modals: `setCustomId("…")` before `showModal`, handler named by the
      unsuffixed id, no `deferUpdate()` in that handler (§6.3).
- [ ] Listen for lifecycle deletion as `'deleted'` (payload = deleted
      `Message`, emitted before `'end'`, §3) — never `'delete'`, which is the
      button-customId namespace (`delete-<index>`) and must not be used for
      lifecycle handling. Also don't put link buttons in `update()` rows (§2.1).

### 12.4 Common mistakes (observed)

1. **Manually replying before wrapping in `InteractionView`.**
   `interaction.reply({components})` first, then `new InteractionView(…)`
   → buttons carry unsuffixed ids, the strict check drops every click, and
   (because `replied` is now true) the first `update()` goes down the
   `editReply` path. Fix: construct the view first; first `update()` replies
   with suffixed ids and records `msgId`.
2. **No filter.** Default `() => true` means bystanders drive your UI.
   Always scope to the invoker (help, settings, embed builder all do).
3. **Reusing component row objects.** `addRandomIdToButtons` mutates builders
   in place; sharing rows between a parent view and its clone (or seeding
   `PaginatorComponent` pages whose components you later re-render elsewhere)
   accumulates `-<id>` suffixes and cross-wires routing. The paginator's
   shallow-copy render for the select menu (§9) exists because of exactly
   this leak.
4. **Modal mistakes.** Missing `customId` (→ `"No customID"` throw, no modal),
   `deferUpdate()` before `showModal` (Discord rejects showing a modal on an
   already-acknowledged interaction), or listening for the suffixed id
   instead of the bare one.
5. **Assuming `clone()` is a copy.** It is a *new identity on the same
   target*: new view id, (for `InteractionView`) reset 60 s timeout, (for
   `MessageView` with `timeout: 0`) timer re-armed. Handlers on the parent do
   not fire for clone-rendered components — by design.
6. **Forgetting to destroy.** Undestroyed views keep two client listeners
   each until timeout/deletion; in loops (per-prompts in `EmbedCreator`,
   per-element editors in `arr.ts`) destroy your clones explicitly.
7. **Hyphenated event names / overlong ids** — §12.2. Silent non-routing is
   the symptom; add a temporary `view.on('any', …)` log when debugging.
8. **Relying on `'delete'` for lifecycle** — `'delete'` is the
   button-customId namespace (`delete-<index>` → `(interaction, args)`, §3),
   not a lifecycle event. Use `'deleted'` (payload = deleted `Message`,
   emitted before `'end'`) or `'end'` + reason.
9. **Trusting `update()` success.** It resolves `false` on edit/reply errors
   (deleted message, expired token, row limits) and never rejects. Check the
   boolean when the render matters, and don't let a failed first `update()`
   leave `msgId === "0"` silently — the view simply never routes.
10. **Double-acking a click** via both a named handler and an `'any'`
    handler (§7).

### 12.5 Debugging quick reference

| Symptom | Likely cause |
| --- | --- |
| Clicks do nothing, no console error | Unsuffixed/pre-rendered ids hitting the strict check; hyphen in event name; filter rejecting; another clone owns the rendered suffix. Log `view.on('any')` + the raw `customId`. |
| Click works, Discord shows "interaction failed" | Handler never acked within ~3 s, or acked twice (named + `'any'`). |
| UI freezes / stops responding | View destroyed (timeout/deletion) or `msgId` never set because the first `update()` failed. Check the `update()` boolean and `'end'` reason. |
| Events fire on the wrong instance | Shared row objects across views (§2.1) or a `ViewRouter` chained patch (§8.1). |
| Timeout fires ~60 s after a clone starts a long sub-flow | `InteractionView.clone()` resets timeout to 60 s (§6.3) — call `clone.setTimeout(ms)`. |
