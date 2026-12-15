# Discord Bot Framework

This TypeScript framework builds on discord.js and Mongoose. It provides a
module loader, text and slash command dispatch, resolver-based permissions,
interactive settings and views, and per-guild and per-user persistence.

## Quick start

Use Node.js LTS and a reachable MongoDB instance. Create a Discord application
and enable the privileged gateway intents used by [the entry point](index.ts).
Create a local `.env` in the repository root:

```dotenv
DISCORD_TOKEN=<your bot token>
MONGODB_SRV=<your MongoDB connection string>
DEBUG=true
```

`DEBUG=true` is optional and enables debug logging. Keep `.env` and local npm
credentials out of version control.

From the repository root, run:

```sh
npm install
npm run startDev
```

Add feature modules as directories under `modules/`. Each module declares its
entry point and optional commands, events, and schemas in `manifest.json`.
Install any dependencies your own modules import. Runtime paths are relative
to the working directory, so run the bot from the repo root in development and
from `dist/` after compilation.

## Scripts

| Script | Behavior |
| --- | --- |
| `startDev` | Runs the TypeScript entry point with `ts-node`. |
| `start` | Builds the project, then runs the compiled entry point from `dist/`. |
| `build` | Generates user augmentations, installs dependencies, clears `dist/`, and compiles TypeScript. |
| `buildCoolify` | Runs the standard build. |
| `generate:user-augments` | Scans module declarations and generates the `modules/types.d.ts` barrel. |
| `postbuild` | Copies runtime JSON, text files, and `.env` into `dist/` after compilation. |

For a local type check, run the installed project compiler with `--noEmit`.
Keep `dist/` out of version control because the build can copy local credentials there.

## Repo layout

| Path | Purpose |
| --- | --- |
| [index.ts](index.ts) | Starts Discord and MongoDB, initializes managers, and loads modules. |
| [handlers/](handlers/) | Module, command, and event loaders. |
| [defaults/](defaults/) | Built-in commands, Discord event dispatch, and permission resolvers. |
| [classes/](classes/) | Managers, command classes, and guild and user entities. |
| [settings/](settings/) | Setting definitions and editors for supported data types. |
| [util/](util/) | Interactive views, components, permission helpers, and other utilities. |
| [types.d.ts](types.d.ts) | Shared client, manifest, command, event, and module contracts. |
| [scripts/](scripts/) | Build cleanup and user augmentation generation. |
| [modules/](modules/) | Local feature modules and example source. |
| [DOCS/](DOCS/README.md) | Startup, lifecycle, and API guides. |

## Writing a module in 60 seconds

Create `modules/ping/manifest.json`:

```json
{
  "name": "Ping",
  "description": "A simple response command",
  "version": "1.0.0",
  "color": "#5865F2",
  "initFile": "index.ts",
  "commandsFolder": "commands"
}
```

Create `modules/ping/index.ts` with a CommonJS initializer:

```ts
module.exports = async () => ({});
```

Create `modules/ping/commands/ping.ts`:

```ts
import Command from "../../../classes/structs/Command";

export default new Command({
    name: "ping",
    aliases: [],
    description: "Check that the bot responds",
    howToUse: "ping",
    func: async ({ message }) => {
        await message.reply("Pong!");
    }
});
```

Restart the bot and run `k!ping` in a server. Declare any Discord permission
flags required of the caller in `Command.permissions`. The dispatcher checks
the canonical `Commands.<name>` rule, including when callers use aliases.

See the [module and command guide](DOCS/02-modules-commands-events.md) for slash
commands, events, schema contributions, and the initializer contract. The
[startup guide](DOCS/01-startup.md) explains readiness and initializer rules.
Use the [permissions guide](DOCS/04-permissions.md) and
[settings guide](DOCS/05-settings.md) when adding those features.

## Development notes

The implementation and [types.d.ts](types.d.ts) define the framework contract.
See [AGENTS.md](AGENTS.md) for the project’s working conventions and entry
points for common changes.
