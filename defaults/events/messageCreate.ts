import {Event} from '../../types'
import {GuildMember, Message, TextChannel} from "discord.js";
import {Client} from "../../index";

const prefix: string = 'k!';


/**
 * Outcome of a `runCommand` dispatch. The text-command path ignores this; callers
 * acting on someone's behalf use it to report what
 * actually happened instead of assuming success.
 * - `executed`: permission checks passed and the command was dispatched (and, when
 *   `awaitCompletion` is set, ran to completion without throwing).
 * - `denied`: permission resolution or Discord flags blocked it (message already sent).
 * - `not_found` / `disabled` / `unavailable`: no command, temp-disabled, or missing module.
 * - `error`: only with `awaitCompletion` — the command function threw/rejected.
 */
export type RunCommandOutcome =
    | {status: 'executed'}
    | {status: 'denied'}
    | {status: 'not_found'}
    | {status: 'disabled'}
    | {status: 'unavailable'}
    | {status: 'error', error: unknown};

export async function runCommand(
    commandName: string,
    message: Message<true>,
    args: string[],
    options?: {awaitCompletion?: boolean},
): Promise<RunCommandOutcome> {

    Client.logger.info(`Command received: ${commandName}`);
    if (!commandName) return {status: 'not_found'};
    const command = Client.commands.text.get(commandName);
    Client.logger.info(`Command found: ${command?.name}`);
    if (!command) return {status: 'not_found'};
    if (!command.logger) command.logger = Client.logger.child({fallback: true});
    if (!command.module) return {status: 'unavailable'};
    if (command.disabled) {
        await message.reply('Este comando está desativado temporariamente');
        return {status: 'disabled'};
    }
    const module = Client.modules.get(command.module);
    if (!module) return {status: 'unavailable'};

    const guild = await Client.guildHandler.fetchOrCreate(message.guild.id);
    const computed = await Client.permissionHandler.resolve(`Commands.${command.name}`, guild.permissionOverrides, message.member as GuildMember, message.channel as TextChannel);
    const noPermission = `Você não tem permissão para usar este comando`

    if (command.permissions && (computed.status === "unknown" || computed.status === "abstained")) {
        const missingPermissions = command.permissions.filter(perm => !message.member?.permissions.has(perm));
        if (missingPermissions.length > 0) {
            await message.reply(noPermission);
            return {status: 'denied'};
        }
    }
    if (computed.status === "denied") {
        await message.reply(noPermission);
        return {status: 'denied'};
    }
    Client.logger.info(`Command executed: ${command.name}`, {
        command: {
            name: command.name,
            module: command.module,
            typedName: commandName
        },
        guild: {
            name: message.guild.name,
            id: message.guild.id
        },
        user: {
            name: message.author.username,
            id: message.author.id
        }
    })
    const invocation = {
        client: Client,
        message: message,
        args: args,
        profile: await Client.profileHandler.fetchOrCreate(message.author.id, message.guild.id),
        logger: command.logger,
        guild: guild,
        interfacer: module.interfacer,
        usedName: commandName
    };
    if (!options?.awaitCompletion) {
        // Fire-and-forget: the historic text-dispatch behavior. Completion and async
        // failures are intentionally not observed on this path.
        command.func(invocation);
        return {status: 'executed'};
    }
    try {
        await command.func(invocation);
        return {status: 'executed'};
    } catch (error) {
        Client.logger.error(`Command ${command.name} failed during awaited dispatch`, {error});
        return {status: 'error', error};
    }
}

export const event: Event<"messageCreate"> = {
    event: 'messageCreate',
    func: async (_client, _logger, message) => {
        if (message.author.bot) return;
        if (!message.inGuild()) return
        if (message.content.startsWith(prefix)) {
            const args = message.content.slice(prefix.length).trim().split(/ +/);
            const commandName = args.shift()?.toLowerCase() as string;
            return await runCommand(commandName, message, args);
        }
    }
}