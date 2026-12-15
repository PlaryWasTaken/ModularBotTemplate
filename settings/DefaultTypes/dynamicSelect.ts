import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    EmbedBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuInteraction
} from "discord.js";
import {InteractionView} from "../../util/InteractionView";
import {BaseSettingStructure, buildSettingEmbed, formatSettingValue, Setting} from "../Setting";
import User from "../../classes/structs/User";

type SelectSettingStructure = BaseSettingStructure & {
    max?: number
    min?: number
    style?: "StringSelectMenu" | "Button"
    id: string,
    getFn: (user: User) => Promise<string[]>
}
function createLogger(view: InteractionView) {
    return view.client.logger.child({
        service: `SelectSetting`,
        hexColor: '#ddffda'
    })
}

function chunkArr<T>(arr: T[], size: number): T[][] {
    const chunkedArr: T[][] = [];
    let index = 0;
    while (index < arr.length) {
        chunkedArr.push(arr.slice(index, size + index));
        index += size;
    }
    return chunkedArr;
}

export class DynamicSelectSetting implements Setting<string[]> {
    public type = 'dynamicSelect';
    public complex = false;
    public name: string;
    public description: string;
    public permission?: bigint;
    public structure: SelectSettingStructure;
    public value?: string[];
    public getFn: (user: User) => Promise<string[]>
    public max: number
    public min: number
    public style: "StringSelectMenu" | "Button" = "StringSelectMenu"
    public id: string;
    public options: string[] = []
    constructor(setting: SelectSettingStructure, value?: string[]) {
        this.name = setting.name;
        this.description = setting.description;
        this.permission = setting.permission;
        this.structure = setting;
        this.value = value;

        this.getFn = setting.getFn
        this.max = setting.max ?? 1
        this.min = setting.min ?? 1
        this.style = setting.style ?? "StringSelectMenu"
        this.id = setting.id
    }

    // Empty selections render 'Não definido' (formatSettingValue also guards this);
    // the old `join(', ') ?? 'Não definido'` rendered a blank field for [].
    public formatValue(value: string[]): string {
        return value.length ? value.join(', ') : 'Não definido'
    }

    public run(view: InteractionView): Promise<string[]> {
        return new Promise(async (resolve) => {
            const user = await view.client.profileHandler.fetchOrCreate(view.interaction.user.id, view.interaction.guildId as string)
            this.options = await this.getFn(user)
            if (this.style === "StringSelectMenu") {
                const embed = buildSettingEmbed(this)
                const buttons = new ActionRowBuilder<ButtonBuilder>()
                    .setComponents([
                        new ButtonBuilder()
                            .setCustomId('set')
                            .setLabel('Definir')
                            .setStyle(ButtonStyle.Primary)
                    ])
                await view.update({
                    embeds: [embed],
                    components: [buttons]
                })
                view.on('set', async (i: ButtonInteraction) => {
                    await i.deferUpdate()
                    const embed = new EmbedBuilder()
                        .setTitle(`Configurar ${this.name}`)
                        .setFields([
                            {
                                name: 'Descrição',
                                value: `${this.description}`,
                            },
                            {
                                name: 'Valor atual',
                                value: `${formatSettingValue(this, this.value)}`,
                            }
                        ])
                        .setColor(`#ffffff`)
                    if (this.options.length > 25) {
                        createLogger(view).warning(`SelectSetting ${this.name} has more than 25 options, this is not supported by discord.js`)
                        this.options = this.options.slice(0, 24)
                    }
                    const selectMenu = new StringSelectMenuBuilder()
                        .setMaxValues(this.max > this.options.length ? this.options.length : this.max)
                        .setMinValues(this.min > this.options.length ? this.options.length : this.min)
                        .setPlaceholder('Selecione um valor')
                        .setCustomId('select')
                        .addOptions(this.options.map(option => {
                            return {
                                label: option,
                                value: option
                            }
                        }))
                    const row = new ActionRowBuilder<StringSelectMenuBuilder>()
                        .setComponents([selectMenu])
                    await view.update({
                        embeds: [embed],
                        components: [row]
                    })
                    view.on('select', async (i: StringSelectMenuInteraction) => {
                        await i.deferUpdate()
                        this.value = i.values
                        const embed = new EmbedBuilder()
                            .setTitle(`Configurar ${this.name}`)
                            .setFields([
                                {
                                    name: 'Descrição',
                                    value: `${this.description}`,
                                },
                                {
                                    name: 'Valor atual',
                                    value: `${formatSettingValue(this, this.value)}`,
                                }
                            ])
                            .setColor(`#ffffff`)
                        await view.update({
                            embeds: [embed],
                            components: []
                        })
                        view.destroy()
                        resolve(this.value)
                    })

                })
            } else if (this.style === "Button") {
                if (this.options.length > 20) {
                    createLogger(view).warning(`SelectSetting ${this.name} has more than 20 options and is in Button mode, this is not supported by discord.js`)
                    this.options = this.options.slice(0, 19)
                }
                if (this.max > 1) {
                    createLogger(view).warning(`SelectSetting ${this.name} has more than 1 max and is in Button mode, this is not supported and will be set to 1`)
                    this.max = 1
                }
                if (this.min > 1) {
                    createLogger(view).warning(`SelectSetting ${this.name} has more than 1 min and is in Button mode, this is not supported and will be set to 1`)
                    this.min = 1
                }
                const embed = buildSettingEmbed(this)
                const buttons = new ActionRowBuilder<ButtonBuilder>()
                    .setComponents([
                        new ButtonBuilder()
                            .setCustomId('set')
                            .setLabel('Definir')
                            .setStyle(ButtonStyle.Primary)
                    ])
                await view.update({
                    embeds: [embed],
                    components: [buttons]
                })
                view.on('set', async (i: ButtonInteraction) => {
                    await i.deferUpdate()
                    const embed = new EmbedBuilder()
                        .setTitle(`Configurar ${this.name}`)
                        .setFields([
                            {
                                name: 'Descrição',
                                value: `${this.description}`,
                            },
                            {
                                name: 'Valor atual',
                                value: `${formatSettingValue(this, this.value)}`,
                            }
                        ])
                        .setColor(`#ffffff`)
                    const chunkedOptions = chunkArr(this.options, 5)
                    const rows = chunkedOptions.map((value) => {
                        return new ActionRowBuilder<ButtonBuilder>().setComponents(value.map(option => {
                            return new ButtonBuilder()
                                .setCustomId(option)
                                .setLabel(option)
                                .setStyle(ButtonStyle.Primary)
                        }))
                    })
                    await view.update({
                        embeds: [embed],
                        components: rows
                    })
                    view.once('any', async (i: ButtonInteraction) => {
                        await i.deferUpdate()
                        const value = i.customId.split('-')[0]
                        this.value = [value]
                        const embed = new EmbedBuilder()
                            .setTitle(`Configurar ${this.name}`)
                            .setFields([
                                {
                                    name: 'Descrição',
                                    value: `${this.description}`,
                                },
                                {
                                    name: 'Valor atual',
                                    value: `${formatSettingValue(this, this.value)}`,
                                }
                            ])
                            .setColor(this.structure.color as `#${string}` ?? `#ffffff`)
                        await view.update({
                            embeds: [embed],
                            components: []
                        })
                        view.destroy()
                        resolve(this.value)
                    })
                })
            }
        })
    }
    clone() {
        return new DynamicSelectSetting(this.structure, this.value)
    }
}