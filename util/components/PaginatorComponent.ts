// noinspection JSUnusedGlobalSymbols

import {AnyView} from "../../types";
import {
    ActionRowBuilder,
    BaseMessageOptions,
    ButtonBuilder, ButtonInteraction,
    ButtonStyle, StringSelectMenuBuilder, StringSelectMenuInteraction
} from "discord.js";
import {EventEmitter} from "events";
import {Awaitable} from "@discordjs/util";

export type Page = BaseMessageOptions & { hasControls?: boolean }

export enum PaginatorFlags {
    Wrap = 1 << 0,
    AutoInit = 1 << 1,
    RemoveSelect = 1 << 2,
    RemovePrevious = 1 << 3,
    RemoveNext = 1 << 4,
}
export type PageUpdateFn = (page: Page) => Awaitable<Page>
export type ControlStyle = Partial<{
    previousButton: ButtonBuilder,
    nextButton: ButtonBuilder,
    selectButton: ButtonBuilder
}>
// type DeepWriteable<T> = { -readonly [P in keyof T]: DeepWriteable<T[P]> };        // Unused
export async function createPaginator(view: AnyView, pages: Page[], flags?: PaginatorFlags[], controlStyle?: ControlStyle) {
    const paginator = new PaginatorComponent(view, pages, flags, undefined, controlStyle);
    if (flags?.includes(PaginatorFlags.AutoInit)) await paginator.init();
    return paginator;
}
class PaginatorComponent extends EventEmitter {
    public currentPage: number;
    public totalPages: number;
    public view: AnyView;
    public pages: Page[];
    public readonly flags: PaginatorFlags[];
    private buttons: [ButtonBuilder, ButtonBuilder, ButtonBuilder] = [
        new ButtonBuilder()
            .setCustomId("previousPage")
            .setLabel("Anterior")
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId("selectPage")
            .setLabel("Selecionar")
            .setEmoji("🔍")
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId("nextPage")
            .setLabel("Próximo")
            .setStyle(ButtonStyle.Primary)
    ]
    private pageUpdate?: PageUpdateFn;

    constructor(view: AnyView, pages: Page[], flags?: PaginatorFlags[], pageUpdate?: PageUpdateFn, controlStyle?: ControlStyle) {
        super();
        this.view = view;
        this.totalPages = pages.length;
        this.pages = pages;
        this.flags = flags ?? [PaginatorFlags.Wrap];
        this.currentPage = 0;
        if (controlStyle) {
            if (controlStyle.previousButton) this.buttons[0] = controlStyle.previousButton;
            if (controlStyle.selectButton) this.buttons[1] = controlStyle.selectButton;
            if (controlStyle.nextButton) this.buttons[2] = controlStyle.nextButton;
        }
        this.view.on('nextPage', this.nextPageInteraction.bind(this));
        this.view.on('previousPage', this.previousPageInteraction.bind(this));
        this.view.on('selectPage', this.selectPageInteraction.bind(this));
        this.view.on('selectPageMenu', this.selectPageMenuInteraction.bind(this));
    }
    private addPaginationControls(page: Page) {
        if (page.hasControls) return page;
        page.hasControls = true;
        const components = page.components ?? []

        const buttons = [...this.buttons].filter((_, index) => {
            if (index === 0 && this.flags.includes(PaginatorFlags.RemovePrevious)) return false;
            if (index === 1 && this.flags.includes(PaginatorFlags.RemoveSelect)) return false;
            if (index === 2 && this.flags.includes(PaginatorFlags.RemoveNext)) return false;
            return true;
        });
        const row = new ActionRowBuilder<any>()
            .setComponents(buttons);
        // @ts-ignore
        components.push(row)
        // @ts-ignore
        page.components = components;
        return page
    }
    private async updateView(page: number, options?: {withSelect?: boolean}) {
        const pageData = this.pageUpdate ? await this.pageUpdate(this.pages[page]) : this.pages[page];
        if (!pageData) return;
        // Derive the count from pages itself: callers may replace `pages`
        // wholesale (see arr.ts), leaving `totalPages` stale.
        const totalPages = this.pages.length;
        const showSelect = !!options?.withSelect
            && totalPages > 1
            && !this.flags.includes(PaginatorFlags.RemoveSelect);
        if (!showSelect) {
            await this.view.update(this.addPaginationControls(pageData))
            return;
        }
        // Render on a shallow copy so the select row never leaks into the
        // stored page (which later previous/next renders would reuse).
        const copy: Page = {...pageData, components: [...(pageData.components ?? [])]};
        const controlled = this.addPaginationControls(copy);
        const components = [...(controlled.components ?? [])] as any[];
        // Discord allows at most 5 action rows; skip the menu if full.
        if (components.length >= 5) {
            await this.view.update(controlled);
            return;
        }
        const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>()
            .setComponents([this.buildPageSelectMenu(totalPages)]);
        // Insert above the pagination-controls row (appended last by
        // addPaginationControls); fall back to appending if there is none.
        if (components.length > 0) components.splice(components.length - 1, 0, selectRow);
        else components.push(selectRow);
        await this.view.update({...controlled, components});
    }
    private pageLabel(index: number): string {
        const embed: any = (this.pages[index]?.embeds as any)?.[0];
        // EmbedBuilder stores its title under `.data`; APIEmbed uses `.title`.
        const title: unknown = embed?.data?.title ?? embed?.title;
        const label = typeof title === 'string' && title ? `${index + 1}: ${title}` : `Página ${index + 1}`;
        return label.slice(0, 100);
    }
    private buildPageSelectMenu(totalPages: number) {
        // Discord caps a select menu at 25 options.
        const count = Math.min(totalPages, 25);
        return new StringSelectMenuBuilder()
            .setCustomId('selectPageMenu')
            .setPlaceholder('Selecione uma página')
            .addOptions(Array.from({length: count}, (_, index) => ({
                label: this.pageLabel(index),
                value: String(index),
                default: index === this.currentPage
            })));
    }
    private async nextPageInteraction(interaction: ButtonInteraction) {
        if (this.currentPage + 1 < this.totalPages) {
            this.currentPage++;
            await interaction.deferUpdate()
            await this.updateView(this.currentPage);
        } else if (this.flags.includes(PaginatorFlags.Wrap)) {
            this.currentPage = 0;
            await interaction.deferUpdate()
            await this.updateView(this.currentPage);
        } else {
            await interaction.reply({content: "Você está na última página", ephemeral: true})
        }
    }
    private async selectPageInteraction(interaction: ButtonInteraction) {
        await interaction.deferUpdate()
        // updateView degrades to a normal render when there is a single
        // page or PaginatorFlags.RemoveSelect is set.
        await this.updateView(this.currentPage, {withSelect: true});
    }
    private async selectPageMenuInteraction(interaction: StringSelectMenuInteraction) {
        const index = parseInt(interaction.values?.[0] ?? '', 10);
        await interaction.deferUpdate()
        if (Number.isNaN(index) || index < 0 || index >= this.pages.length) {
            await this.updateView(this.currentPage);
            return;
        }
        this.currentPage = index;
        // Normal render: pagination controls only, select menu removed.
        await this.updateView(this.currentPage);
    }
    private async previousPageInteraction(interaction: ButtonInteraction) {
        if (this.currentPage - 1 >= 0) {
            this.currentPage--;
            await interaction.deferUpdate()
            await this.updateView(this.currentPage);
        } else if (this.flags.includes(PaginatorFlags.Wrap)) {
            this.currentPage = this.totalPages - 1;
            await interaction.deferUpdate()
            await this.updateView(this.currentPage);
        } else {
            await interaction.reply({content: "Você está na primeira página", ephemeral: true})
        }
    }
    public setUpdateFunction(fn: PageUpdateFn) {
        this.pageUpdate = fn;
        return this;
    }
    public async alterPage(page: number, newPage: Page) {
        if (page < 0 || page >= this.totalPages) return;
        this.pages[page] = newPage;
        if (this.currentPage === page) await this.updateView(page);
    }
    public async nextPage() {
        if (this.currentPage + 1 < this.totalPages) {
            this.currentPage++;
            await this.updateView(this.currentPage);
        }
    }
    public async init() {
        await this.updateView(this.currentPage);
        this.view.refreshTimeout();
    }
    public async previousPage() {
        if (this.currentPage - 1 >= 0) {
            this.currentPage--;
            await this.updateView(this.currentPage);
        }
    }
    public async setPage(page: number) {
        if (page < 0 || page >= this.totalPages) return;
        this.currentPage = page;
        await this.updateView(this.currentPage);
    }
}