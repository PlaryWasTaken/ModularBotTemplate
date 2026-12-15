import {InteractionView} from "../util/InteractionView";
import {Awaitable} from "@discordjs/util";
import Guild from "../classes/structs/Guild";
import {EmbedBuilder, Guild as DiscordGuild, GuildMember} from "discord.js";
import {ExtendedClient} from "../types";
import User from "../classes/structs/User";
import {BooleanSettingFile} from "./DefaultTypes/boolean";



export function defaultSaveMethod(client: ExtendedClient, entity: Guild | User, setting: Setting<unknown>) {
    const result = setting.value
    return client.settingsHandler.setSetting(entity, setting.id, setting.parseToDatabase ? setting.parseToDatabase(result) : result);
}
/**
 * Modifies the condition for a setting to be modifiable to depend on a boolean setting being set to true.
 *
 * When the dependency is false, the dependent setting's in-memory `value` is also nullified on the
 * entity's loaded clone (`guild.settings` / `user.settings`), so runtime readers see `undefined`.
 * This is deliberately **in-memory only**: the stored DB value is untouched and is restored on the
 * next settings reload / cache invalidation (e.g. when the dependency is toggled back on through
 * `/configurações`, which invalidates the guild cache). Note the nullification happens when the
 * condition is evaluated (editor flow / autocomplete), not continuously.
 */
export function createDependencies<T>(dependency: BooleanSettingFile, settings: Setting<T>[]) {
    for (const setting of settings) {
        const oldCondition = setting.condition;
        setting.condition = async (guild: Guild, user: User) => {
            const dependencyOn = !!guild.settings.get(dependency.id)?.value;
            if (!dependencyOn) {
                const guildClone = guild.settings.get(setting.id);
                if (guildClone) guildClone.value = undefined;
                const userClone = user?.settings.get(setting.id);
                if (userClone) userClone.value = undefined;
            }
            return dependencyOn && (oldCondition ? await oldCondition(guild, user) : true);
        };
    }
}

export type SettingValue = string | number | boolean | object | undefined;

export type BaseSettingStructure = {
    name: string;
    description: string;
    permission?: bigint;
    id: string;
    color?: string;
}

export interface Setting<T> {
    /*
     * User Defined Settings
     */

    /*
     * The name of the setting
     */
    name: string;
    /*
     * The description of the setting
     */
    description: string;
    /*
     * Permission needed to modify the setting
     */
    permission?: bigint;

    value?: T;

    id: string;

    /* Optional module provenance, attached by the module loader (see moduleHandler); used for autocomplete labels/search. */
    moduleName?: string;
    moduleDisplayName?: string;


    /*
     * Type Defined Settings
     */

    /*
     * The type of the setting
     */
    type: string;
    /*
     * Whether the setting needs to be parsed in a specific way, using the parse function, or if it can be parsed normally
     */
    complex?: boolean;
    /*
     * Run the type and return setting value
     * Shouldn't be overridden
     */
    run: (view: InteractionView) => Awaitable<T>;
    /*
     * Parse a value to a string to be used in an array type field
     * Can be overridden
     */
    parseToField?: (value: T) => string;
    /*
     * Format a value for display in the standard editor header (Valor atual/Padrão).
     * Optional: buildSettingEmbed falls back to parseToField, then a generic formatter.
     */
    formatValue?: (value: T) => string;
    /*
     * The prototype (constructor) value, captured by the managers before the stored
     * value overwrites `value` at load. Display-only: shown as 'Padrão' when it
     * differs from the current value. Never used to synthesize a current value.
     */
    defaultValue?: T;
    /*
     * Parse a value to a string to be saved in the database
     * Can be overridden
     */
    save?: (guild: Guild, value: T, user?: User) => Awaitable<boolean>;
    /*
     * Load a value from the database to be used in instantiating the setting
     * Can be overridden
     */
    load?: (guild: DiscordGuild, guildData: any, user?: GuildMember) => Awaitable<T>;
    /*
     * Parse a value from the database to be used in instantiating the setting
     * Can be overridden
     */
    parse?: (config: any, client: ExtendedClient, guildData: any, guild: DiscordGuild, user?: GuildMember) => Awaitable<T>;

    parseToDatabase?: (value: T) => unknown;

    clone: () => Setting<T>;

    condition?: (guild: Guild, user: User) => Awaitable<boolean>;
}

const truncateField = (text: string, max: number) => text.length > max ? text.slice(0, max - 1) + '…' : text;

/*
 * Format a setting value for display: formatValue ?? parseToField ?? generic fallback.
 * Nullish/empty values render as 'Não definido' — checked explicitly (never `value || …`)
 * so legitimate 0/false values are not conflated with unset. parseToField implementations
 * in the built-in types dereference the value, so they are only called with a present value
 * and are wrapped in try/catch.
 */
export function formatSettingValue<T>(setting: Setting<T>, value: T | undefined): string {
    if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) return 'Não definido';
    try {
        const formatted = setting.formatValue?.(value)
            ?? setting.parseToField?.(value)
            ?? (Array.isArray(value)
                ? value.join(', ')
                : typeof value === 'object'
                    ? JSON.stringify(value) ?? String(value)
                    : String(value));
        return formatted ? formatted : 'Não definido';
    } catch {
        try {
            return String(value);
        } catch {
            return 'Não definido';
        }
    }
}

/*
 * Standard editor header embed: Descrição / Valor atual, plus a Padrão field when a
 * loader-captured defaultValue differs from the current value. Enforces Discord embed
 * limits (title 256, field values 1024, footer 2048) since InteractionView.update()
 * swallows API errors silently. Editors with bespoke previews (arr/complex/embed)
 * do not use this; module updateFn/override customization keeps precedence there.
 */
export function buildSettingEmbed<T>(
    setting: Setting<T> & { structure?: { color?: string } },
    opts?: { footer?: string | null; valueLabel?: string; value?: T; description?: string; showDefault?: boolean }
): EmbedBuilder {
    const currentValue = opts?.value !== undefined ? opts.value : setting.value;
    const currentText = truncateField(formatSettingValue(setting, currentValue), 1024);
    const fields = [
        {name: 'Descrição', value: truncateField(opts?.description || setting.description || 'Sem descrição', 1024)},
        {name: opts?.valueLabel ?? 'Valor atual', value: currentText}
    ];
    if (opts?.showDefault !== false && setting.defaultValue !== undefined) {
        const defaultText = truncateField(formatSettingValue(setting, setting.defaultValue), 1024);
        if (defaultText !== currentText) fields.push({name: 'Padrão', value: defaultText});
    }
    const color = setting.structure?.color;
    const embed = new EmbedBuilder()
        .setTitle(truncateField(`Configurar ${setting.name}`, 256))
        .setFields(fields)
        .setColor(color && /^#[0-9a-fA-F]{6}$/.test(color) ? color as `#${string}` : '#ffffff');
    if (opts?.footer) embed.setFooter({text: truncateField(opts.footer, 2048)});
    return embed;
}