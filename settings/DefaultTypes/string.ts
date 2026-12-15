import {
    ActionRowBuilder,
    ButtonBuilder,
    EmbedBuilder,
    ButtonStyle,
    ButtonInteraction,
    ModalBuilder,
    LabelBuilder,
    TextInputBuilder,
    TextInputStyle,
    ModalSubmitInteraction,
    MessageFlags
} from "discord.js";
import {InteractionView} from "../../util/InteractionView";
import {BaseSettingStructure, buildSettingEmbed, Setting} from "../Setting";
import {FuckDiscordJSReallyFuckThem} from "../../types";




export type StringSettingStructure = BaseSettingStructure & {
    filter?: {
        fn: (value: string) => boolean;
        error: string;
        footer?: string;
    }
    /** Use a single-line (Short) text input instead of the default Paragraph input. */
    short?: boolean;
    /** Maximum input length, capped at Discord's 4000-char limit. Defaults to 4000. */
    maxLength?: number;
    /** Allow submitting an empty value (resolves with ''). Defaults to false. */
    allowEmpty?: boolean;
    /** Optional placeholder shown in the modal input. */
    placeholder?: string;
}

const truncate = (text: string, max: number) => text.length > max ? text.slice(0, max) : text

export class StringSettingFile implements Setting<string> {
    public type = 'string';
    public complex = false;
    public name: string;
    public description: string;
    public permission?: bigint;
    public structure: StringSettingStructure;
    public value?: string;
    public id: string;
    public filter?: {
        fn: (value: string) => boolean;
        error: string;
        footer?: string;
    }
    constructor(setting: StringSettingStructure, value?: string) {
        this.name = setting.name;
        this.description = setting.description;
        this.permission = setting.permission;
        this.structure = setting;
        this.value = value;
        this.id = setting.id;

        this.filter = setting.filter
    }

    // Preserve the legacy display rule; empty/unset is handled by formatSettingValue.
    public formatValue(value: string): string {
        return value.length > 1000 ? 'Texto não possivel de visualizar' : value
    }

    public run(view: InteractionView): Promise<string> {
        return new Promise(async (resolve) => {
            const currentValue = this.value as string
            let settled = false
            const settle = (value: string) => {
                if (settled) return
                settled = true
                resolve(value)
            }
            // Settle with the current value (no change) if the view ends (timeout/deletion)
            // before a modal is submitted or cancelled, so no path hangs.
            view.once('end', () => settle(currentValue))

            const displayValue = (value?: string) => (value?.length ?? 0) > 1000 ? `Texto não possivel de visualizar` : value ?? 'Não definido'
            const valueText = displayValue(this.value)

            const makeButtons = () => new ActionRowBuilder<ButtonBuilder>()
                .setComponents([
                    new ButtonBuilder()
                        .setCustomId('set')
                        .setLabel('Definir')
                        .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                        .setCustomId('cancel')
                        .setLabel('Cancelar')
                        .setStyle(ButtonStyle.Secondary)
                ])

            const renderEditor = async (footer?: string) => {
                const embed = buildSettingEmbed(this, {
                    footer: footer !== undefined ? footer : (this.filter?.footer ?? null)
                })
                await view.update({
                    embeds: [embed],
                    components: [makeButtons()]
                })
            }

            const renderSuccess = async (value: string) => {
                const embed = new EmbedBuilder()
                    .setTitle(`Configurar ${this.name}`)
                    .setFields([
                        {
                            name: 'Descrição',
                            value: `${this.description}`,
                            inline: false
                        },
                        {
                            name: 'Valor anterior',
                            value: valueText,
                            inline: true
                        },
                        {
                            name: 'Novo valor',
                            value: displayValue(value),
                            inline: true
                        }
                    ])
                    .setColor(`#ffffff`)
                await view.update({
                    embeds: [embed],
                    components: []
                })
            }

            await renderEditor()

            view.on('cancel', async (i: FuckDiscordJSReallyFuckThem<ButtonInteraction>) => {
                if (settled) return
                await i.deferUpdate().catch(() => undefined)
                const embed = new EmbedBuilder()
                    .setTitle(`Configurar ${this.name}`)
                    .setFields([
                        {
                            name: 'Descrição',
                            value: `${this.description}`,
                        },
                        {
                            name: 'Valor atual',
                            value: valueText,
                        }
                    ])
                    .setColor(`#ffffff`)
                    .setFooter({text: 'Edição cancelada'})
                await view.update({
                    embeds: [embed],
                    components: []
                }).catch(() => undefined)
                settle(currentValue)
                view.destroy()
            })

            view.on('set', async (i: FuckDiscordJSReallyFuckThem<ButtonInteraction>) => {
                if (settled) return
                const allowEmpty = !!this.structure.allowEmpty
                const rawMaxLength = this.structure.maxLength
                const maxLength = rawMaxLength !== undefined && Number.isFinite(rawMaxLength)
                    ? Math.min(4000, Math.max(1, Math.floor(rawMaxLength)))
                    : 4000
                const textInput = new TextInputBuilder()
                    .setCustomId("configText")
                    .setStyle(this.structure.short ? TextInputStyle.Short : TextInputStyle.Paragraph)
                    .setRequired(!allowEmpty)
                    .setMinLength(allowEmpty ? 0 : 1)
                    .setMaxLength(maxLength)
                if (this.structure.placeholder) textInput.setPlaceholder(truncate(this.structure.placeholder, 100))
                if (this.value && this.value.length <= maxLength) textInput.setValue(this.value)
                const label = new LabelBuilder()
                    .setLabel(truncate(this.name, 45))
                    .setTextInputComponent(textInput)
                const description = truncate(this.description, 90)
                if (description) label.setDescription(description)
                const modal = new ModalBuilder()
                    .setCustomId("abc")
                    .setTitle(truncate(`Editando ${this.name}`, 45))
                    .setLabelComponents(label)
                await view.showModal(i, modal)
            })

            view.on('abc', async (i: ModalSubmitInteraction) => {
                if (settled) return
                const value = i.fields.getTextInputValue("configText")
                const allowEmpty = !!this.structure.allowEmpty

                if (!allowEmpty && value === '') {
                    await i.reply({
                        content: 'Você precisa enviar um valor.',
                        flags: MessageFlags.Ephemeral
                    }).catch(() => undefined)
                    await renderEditor('Você precisa enviar um valor.')
                    return
                }

                // An explicitly allowed empty value resolves as '' without running the filter,
                // so settings that permit clearing can actually be cleared.
                if (!(allowEmpty && value === '') && this.filter && !this.filter.fn(value)) {
                    await i.reply({
                        content: truncate(this.filter.error, 2000),
                        flags: MessageFlags.Ephemeral
                    }).catch(() => undefined)
                    await renderEditor(this.filter.error)
                    return
                }

                // Ack the modal submit exactly once (ephemerally, without claiming the
                // value was saved yet — persistence is owned by the caller in settings.ts).
                await i.deferReply({flags: MessageFlags.Ephemeral}).catch(() => undefined)
                await renderSuccess(value).catch(() => undefined)
                settle(value)
                view.destroy()
            })
        })
    }
    clone(): Setting<string> {
        return new StringSettingFile(this.structure, this.value)
    }
}
