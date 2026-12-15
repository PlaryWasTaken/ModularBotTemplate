import {
    ActionRowBuilder,
    EmbedBuilder,
    Guild as DiscordGuild,
    GuildMember,
    StringSelectMenuBuilder,
    StringSelectMenuInteraction
} from "discord.js";
import {InteractionView} from "../../util/InteractionView";
import {BaseSettingStructure, Setting} from "../Setting";
import {ExtendedClient} from "../../types";

export type OptionSettingValue = {
    optionId: string;
    value: unknown;
}

type OptionSettingStructure = BaseSettingStructure & {
    options: Setting<any>[]
}

function createLogger(view: InteractionView) {
    return view.client.logger.child({
        service: `OptionSettingFile`,
        hexColor: '#ddffda'
    })
}

/*
 * `clone()` on the built-in types rebuilds the setting from its (shared) structure, so hooks
 * assigned to the prototype instance afterwards (e.g. `condition` via `createDependencies`, or a
 * custom `parse`/`parseToDatabase`) would be lost on the clone. Copy them over, like the
 * prototypes they came from. Class-defined hooks already exist on the clone and are re-assigned
 * with the same function, which is harmless.
 */
function copySettingHooks(source: Setting<any>, target: Setting<any>) {
    if (source.save) target.save = source.save
    if (source.load) target.load = source.load
    if (source.parse) target.parse = source.parse
    if (source.parseToDatabase) target.parseToDatabase = source.parseToDatabase
    if (source.parseToField) target.parseToField = source.parseToField
    if (source.formatValue) target.formatValue = source.formatValue
    if (source.condition) target.condition = source.condition
}

function formatFallbackValue(value: unknown): string {
    if (value === undefined || value === null) return 'Não definido'
    if (typeof value === 'object') return JSON.stringify(value) ?? String(value)
    return String(value)
}

/**
 * Meta-setting (like `complex`/`arr`): holds 2+ alternative sub-settings, possibly of different
 * types. The editor shows a select menu with one entry per option; picking one runs that
 * option's own editor, and the saved value is `{ optionId, value }` — the sub-setting's `id`
 * plus whatever its editor returned. Encoding/decoding round-trips through the picked
 * option's `parseToDatabase`/`parse` hooks when it has them.
 */
export class OptionSettingFile implements Setting<OptionSettingValue> {
    public type = 'option';
    public complex = true;
    public name: string;
    public description: string;
    public permission?: bigint;
    public structure: OptionSettingStructure;
    public value?: OptionSettingValue;
    public id: string;
    public options: Setting<any>[];
    constructor(setting: OptionSettingStructure, value?: OptionSettingValue) {
        this.name = setting.name;
        this.description = setting.description;
        this.permission = setting.permission;
        this.structure = setting;
        this.value = value;
        this.id = setting.id;
        this.options = setting.options;
    }

    public run(view: InteractionView): Promise<OptionSettingValue> {
        return new Promise(async (resolve, reject) => {
            if (!this.options?.length) return reject(`OptionSettingFile ${this.name} has no options`)

            let visibleOptions = this.options
            if (visibleOptions.length > 25) {
                createLogger(view).warning(`OptionSettingFile ${this.name} has more than 25 options, this is not supported by discord.js`)
                visibleOptions = visibleOptions.slice(0, 25)
            }

            const embed = new EmbedBuilder()
                .setTitle(`Configurar ${this.name}`)
                .setFields([
                    {
                        name: 'Descrição',
                        value: `${this.description}`,
                    },
                    {
                        name: 'Valor atual',
                        value: this.parseToField(this.value as OptionSettingValue),
                    }
                ])
                .setColor(this.structure.color as `#${string}` ?? `#ffffff`)

            const selectMenu = new StringSelectMenuBuilder()
                .setMaxValues(1)
                .setMinValues(1)
                .setPlaceholder('Selecione uma opção')
                .setCustomId('select')
                .addOptions(visibleOptions.map(option => {
                    return {
                        label: option.name,
                        value: option.id
                    }
                }))
            const row = new ActionRowBuilder<StringSelectMenuBuilder>()
                .setComponents([selectMenu])

            await view.update({
                embeds: [embed],
                components: [row]
            })

            let settled = false

            view.on('select', async (i: StringSelectMenuInteraction) => {
                const option = this.options.find(option => option.id === i.values[0])
                if (!option) return
                await i.deferUpdate()

                const clonedView = view.clone()
                const subSetting = option.clone()
                copySettingHooks(option, subSetting)
                if (this.value?.optionId === option.id) subSetting.value = this.value.value

                let result: unknown
                try {
                    result = await subSetting.run(clonedView)
                } catch {
                    result = undefined
                }
                clonedView.destroy()

                if (settled) return

                // Sub-editor cancelled (rejected, or resolved `undefined` like ChannelSettingFile
                // does on timeout): go back to the option selection, mirroring ArraySetting.
                // `undefined` is checked explicitly so falsy values such as `false`/`0` from a
                // Boolean/Number option are still saved.
                if (result === undefined) {
                    await view.update({
                        embeds: [embed],
                        components: [row]
                    })
                    return
                }

                settled = true
                this.value = {optionId: option.id, value: result}

                const embedSuccess = new EmbedBuilder()
                    .setTitle(`Configuração de ${this.name} concluída`)
                    .setColor('#ffffff')
                    .setDescription('A configuração foi alterada com sucesso!')
                await view.update({
                    embeds: [embedSuccess],
                    components: []
                })
                view.destroy()
                resolve(this.value)
            })

            view.on('end', async (reason: string) => {
                if (reason !== 'time' || settled) return
                settled = true
                const embedTimeout = new EmbedBuilder()
                    .setTitle(`Configurar ${this.name}`)
                    .setDescription('Tempo esgotado')
                    .setColor(`#ffffff`)
                await view.update({
                    embeds: [embedTimeout],
                    components: []
                })
                resolve(this.value as OptionSettingValue)
            })
        })
    }

    public parseToDatabase(value: OptionSettingValue): unknown {
        if (!value || typeof value !== 'object' || !value.optionId) return value
        const option = this.options?.find(option => option.id === value.optionId)
        if (!option) return value
        return {
            optionId: value.optionId,
            value: option.parseToDatabase ? option.parseToDatabase(value.value) : value.value
        }
    }

    public async parse(config: any, client: ExtendedClient, guildData: any, guild: DiscordGuild, user?: GuildMember): Promise<OptionSettingValue> {
        if (!config || typeof config !== 'object' || !config.optionId) return config
        const option = this.options?.find(option => option.id === config.optionId)
        if (!option) return config
        return {
            optionId: config.optionId,
            value: option.parse ? await option.parse(config.value, client, guildData, guild, user) : config.value
        }
    }

    public parseToField(value: OptionSettingValue): string {
        if (!value || !value.optionId) return 'Não definido'
        const option = this.options?.find(option => option.id === value.optionId)
        if (!option) return `${value.optionId}: ${formatFallbackValue(value.value)}`
        let display: string
        if (option.parseToField) {
            try {
                display = option.parseToField(value.value)
            } catch {
                display = formatFallbackValue(value.value)
            }
        } else {
            display = formatFallbackValue(value.value)
        }
        return `${option.name}: ${display}`
    }

    clone(): OptionSettingFile {
        return new OptionSettingFile(this.structure, this.value)
    }
}
