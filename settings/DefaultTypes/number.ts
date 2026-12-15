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

export type NumberSettingStructure = BaseSettingStructure & {
    /** Minimum accepted value (inclusive). */
    min?: number;
    /** Maximum accepted value (inclusive). */
    max?: number;
    /** Require an integer value. Defaults to true (the previous parseInt-based editor truncated fractions). */
    integer?: boolean;
}

const truncate = (text: string, max: number) => text.length > max ? text.slice(0, max) : text

// Accepts pt-BR decimal comma as well as a dot. Rejects trailing junk, empty input,
// scientific notation and hex — all of which the old bare parseInt silently misread.
const NUMBER_PATTERN = /^-?\d+([.,]\d+)?$/

export class NumberSettingFile implements Setting<number> {
    public type = 'number';
    public complex = false;
    public name: string;
    public description: string;
    public permission?: bigint;
    public structure: NumberSettingStructure;
    public value?: number;
    public id: string;
    constructor(setting: NumberSettingStructure, value?: number) {
        this.name = setting.name;
        this.description = setting.description;
        this.permission = setting.permission;
        this.structure = setting;
        this.value = value;
        this.id = setting.id;
    }

    public run(view: InteractionView): Promise<number> {
        return new Promise(async (resolve) => {
            const currentValue = this.value as number
            let settled = false
            const settle = (value: number) => {
                if (settled) return
                settled = true
                resolve(value)
            }
            // Settle with the current value (no change) if the view ends (timeout/deletion)
            // before a modal is submitted or cancelled. The old channel-capture editor had
            // no end handler before clicking Definir, so that path hung until /configurações gave up.
            view.once('end', () => settle(currentValue))

            const integer = this.structure.integer ?? true
            const min = this.structure.min
            const max = this.structure.max
            const rangeText = min !== undefined && max !== undefined
                ? ` entre ${min} e ${max}`
                : min !== undefined
                    ? ` no mínimo ${min}`
                    : max !== undefined
                        ? ` no máximo ${max}`
                        : ''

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
                    valueLabel: 'Valor numérico atual',
                    footer: footer ?? null
                })
                await view.update({
                    embeds: [embed],
                    components: [makeButtons()]
                })
            }

            const renderSuccess = async (number: number) => {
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
                            value: `${this.value ?? 'Não definido'}`,
                            inline: true
                        },
                        {
                            name: 'Novo valor',
                            value: `${number}`,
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
                            name: 'Valor numérico atual',
                            value: `${this.value ?? 'Não definido'}`,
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
                const textInput = new TextInputBuilder()
                    .setCustomId("configText")
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMinLength(1)
                    .setMaxLength(100)
                    .setPlaceholder(rangeText ? `Digite um número${rangeText}` : 'Digite um número')
                if (this.value !== undefined && Number.isFinite(this.value) && `${this.value}`.length <= 100) {
                    textInput.setValue(`${this.value}`)
                }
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
                const raw = i.fields.getTextInputValue("configText").trim()
                const shown = truncate(raw, 100)

                const reject = async (message: string) => {
                    await i.reply({
                        content: truncate(message, 2000),
                        flags: MessageFlags.Ephemeral
                    }).catch(() => undefined)
                    await renderEditor(message).catch(() => undefined)
                }

                if (raw === '') {
                    await reject(`Você precisa enviar um número${integer ? ' inteiro' : ''}${rangeText}.`)
                    return
                }
                if (!NUMBER_PATTERN.test(raw)) {
                    await reject(`Deve ser um número${integer ? ' inteiro' : ''}${rangeText} — você enviou "${shown}"`)
                    return
                }
                const hasFraction = /[.,]/.test(raw)
                if (integer && hasFraction) {
                    await reject(`Deve ser um número inteiro${rangeText} — você enviou "${shown}"`)
                    return
                }
                const number = Number(raw.replace(',', '.'))
                if (!Number.isFinite(number) || (integer && !Number.isSafeInteger(number))) {
                    await reject(`Número inválido ou grande demais${rangeText} — você enviou "${shown}"`)
                    return
                }
                if (min !== undefined && number < min) {
                    await reject(`Deve ser um número${integer ? ' inteiro' : ''}${rangeText} — você enviou "${shown}"`)
                    return
                }
                if (max !== undefined && number > max) {
                    await reject(`Deve ser um número${integer ? ' inteiro' : ''}${rangeText} — você enviou "${shown}"`)
                    return
                }

                // Ack the modal submit exactly once (ephemerally, without claiming the
                // value was saved yet — persistence is owned by the caller in settings.ts).
                await i.deferReply({flags: MessageFlags.Ephemeral}).catch(() => undefined)
                await renderSuccess(number).catch(() => undefined)
                settle(number)
                view.destroy()
            })
        })
    }
    clone(): Setting<number> {
        return new NumberSettingFile(this.structure, this.value)
    }

}
