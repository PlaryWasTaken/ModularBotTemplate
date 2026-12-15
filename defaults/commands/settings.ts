import SlashCommand from "../../classes/structs/SlashCommand";
import {
    SlashCommandBuilder,
    PermissionsBitField,
    GuildTextBasedChannel, GuildMember, TextChannel, MessageFlags
} from "discord.js";
import fuse from "fuse.js";
import {InteractionView} from "../../util/InteractionView";
import {defaultSaveMethod, Setting} from "../../settings/Setting";
import User from "../../classes/structs/User";
import {ExtendedClient} from "../../types";


export async function saveSetting(setting: Setting<unknown>, result: unknown, profile: User, isGuild: boolean, client: ExtendedClient): Promise<boolean> {
    const previousValue = setting.value
    const value = result ?? undefined
    setting.value = value
    if (isGuild) client.guildHandler.invalidateCache(profile.guild.id)
    try {
        const saved = setting.save
            ? await setting.save(profile.guild, result, isGuild ? undefined : profile)
            : await defaultSaveMethod(client, isGuild ? profile.guild : profile, setting)
        if (!saved) {
            setting.value = previousValue
            return false
        }
    } catch (error) {
        setting.value = previousValue
        throw error
    }

    setting.value = value
    client.emit(`settings.update.${setting.id}`, setting, profile)
    return true
}
export default new SlashCommand({
    data: new SlashCommandBuilder()
        .setName('configurações')
        .setDescription(`Mostra todas as configurações do servidor`)
        .addStringOption(option =>
            option
                .setName('configuração')
                .setDescription('Nome da configuração para pesquisar')
                .setRequired(true)
                .setAutocomplete(true)
        ),
    func: async ({interaction, client, logger, guild, profile}) => {
        if (!interaction.inGuild()) return interaction.reply({
            content: 'Este comando só pode ser usado em servidores',
            ephemeral: true
        });
        // Autocomplete encodes the scope and setting id (`guild:<id>` / `user:<id>`) so a guild
        // and a user setting sharing a name stay unambiguous. Plain names (e.g. programmatic
        // invocation) fall back to the legacy both-collections name lookup.
        const requestedSetting = interaction.options.getString('configuração') ?? '';
        const scopedIdOrName = requestedSetting.startsWith('guild:') ? requestedSetting.slice('guild:'.length)
            : requestedSetting.startsWith('user:') ? requestedSetting.slice('user:'.length)
            : requestedSetting;
        const guildSetting = requestedSetting.startsWith('user:') ? undefined
            : guild.settings.get(scopedIdOrName) ?? guild.settings.find(setting => setting.id === scopedIdOrName)
                ?? guild.settings.find(setting => setting.name === scopedIdOrName);
        const userSetting = requestedSetting.startsWith('guild:') ? undefined
            : profile.settings.get(scopedIdOrName) ?? profile.settings.find(setting => setting.id === scopedIdOrName)
                ?? profile.settings.find(setting => setting.name === scopedIdOrName);
        if (guildSetting && userSetting) {
            logger.crit(`Setting ${interaction.options.getString('configuração')} found in both guild and user settings, this is SUPER wrong`)
            return interaction.reply({
                content: 'Configuração encontrada em guild e usuário, isso não deveria acontecer, por favor, contate o desenvolvedor',
                ephemeral: true
            });
        }
        if (!guildSetting && !userSetting ) return interaction.reply({content: 'Configuração não encontrada.. :(', ephemeral: true});
        const setting = (guildSetting || userSetting) as Setting<unknown>

        const overrides = await client.permissionHandler.resolve(`Setting.${setting.id}`, guild.permissionOverrides, interaction.member as GuildMember, interaction.channel as TextChannel);
        if (overrides.status === "denied") {
            return interaction.reply({
                content: `Você não tem permissão para mudar essa configuração`,
                flags: MessageFlags.Ephemeral
            })
        }
        if (overrides.status === "unknown" || overrides.status === "abstained") {
            if (setting.permission && !profile.member.permissions.has(setting.permission)) return interaction.reply({
                content: 'Você não tem permissão para mudar essa configuração',
                flags: MessageFlags.Ephemeral
            });
        }
        if (setting.condition && !(await setting.condition(guild, profile))) return interaction.reply({
            content: 'Essa configuração não está disponível no momento para você',
            flags: MessageFlags.Ephemeral
        });

        const view = new InteractionView(interaction, interaction.channel as GuildTextBasedChannel, client, {
            filter: (i) => i.user.id === interaction.user.id,
            timeout: 4 * 60 * 1000
        })
        view.once('end', (reason) => {
            if (reason !== 'time') return
            view.update({
                embeds: [],
                components: [],
                content: 'Tempo esgotado'
            })
        })
        const result = await setting.run(view);
        await saveSetting(setting, result, profile, !!guildSetting, client);
    },
    global: true,
    autoCompleteFunc: async ({interaction, guild, profile, client}) => {
        if (!interaction.inGuild()) return interaction.respond([{
            name: 'Este comando só pode ser usado em servidores',
            value: 'null'
        }]);


        function normalizeSearch(value: unknown) {
            return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ')
        }

        async function testCondition(setting: Setting<unknown>) {
            if (setting.condition) {
                return await setting.condition(guild, profile)
            } else {
                return true
            }
        }

        // Guild/user settings are clones (see GuildManager/UserManager), which drop the
        // moduleName/moduleDisplayName attached by the loader, so re-derive provenance from
        // the originals on client.modules, keyed by scope + setting id.
        const provenanceByScopeId = new Map<string, {moduleName?: string, moduleDisplayName?: string}>()
        for (const mod of client.modules?.values() ?? []) {
            // Mirror /ajuda (defaults/commands/help.ts): interfacer.publicName || module name.
            const displayName = mod.interfacer?.publicName || (mod.data as {displayName?: string} | undefined)?.displayName || mod.name
            for (const setting of mod.settings ?? []) provenanceByScopeId.set(`guild:${setting.id}`, {
                moduleName: setting.moduleName ?? mod.name,
                moduleDisplayName: displayName ?? setting.moduleDisplayName
            })
            for (const setting of mod.userSettings ?? []) provenanceByScopeId.set(`user:${setting.id}`, {
                moduleName: setting.moduleName ?? mod.name,
                moduleDisplayName: displayName ?? setting.moduleDisplayName
            })
        }

        function buildLabel(scope: 'guild' | 'user', moduleDisplayName: string | undefined, name: string) {
            const scopeLabel = scope === 'guild' ? 'Servidor' : 'Usuário'
            const prefix = moduleDisplayName ? `[${scopeLabel} • ${moduleDisplayName}] ` : `[${scopeLabel}] `
            // Discord caps autocomplete labels at 100 chars; truncate the setting name, keep the prefix.
            return prefix.length >= 100 ? prefix.slice(0, 100) : prefix + name.slice(0, 100 - prefix.length)
        }

        const candidates = [
            ...[...guild.settings.values()].map(setting => ({setting, scope: 'guild' as const})),
            ...[...profile.settings.values()].map(setting => ({setting, scope: 'user' as const}))
        ]

        // Conditions run concurrently; a throwing condition excludes only that setting.
        const conditionResults = await Promise.allSettled(candidates.map(candidate => testCondition(candidate.setting)))
        const conditioned = candidates.filter((_candidate, index) => {
            const result = conditionResults[index]
            return result?.status === 'fulfilled' && result.value
        }).map(candidate => {
            const provenance = provenanceByScopeId.get(`${candidate.scope}:${candidate.setting.id}`)
                ?? {moduleName: candidate.setting.moduleName, moduleDisplayName: candidate.setting.moduleDisplayName}
            return {
                ...candidate,
                moduleName: provenance.moduleName,
                moduleDisplayName: provenance.moduleDisplayName,
                displayName: buildLabel(candidate.scope, provenance.moduleDisplayName, candidate.setting.name),
                permission: candidate.scope === 'user'
                    ? candidate.setting.permission || PermissionsBitField.Flags.SendMessages
                    : candidate.setting.permission,
                configValue: `${candidate.scope}:${candidate.setting.id}`,
                searchName: normalizeSearch(candidate.setting.name),
                searchDescription: normalizeSearch(candidate.setting.description),
                searchId: normalizeSearch(candidate.setting.id),
                searchModule: normalizeSearch(`${provenance.moduleName ?? ''} ${provenance.moduleDisplayName ?? ''}`)
            }
        })

        // Resolvers run concurrently (results keep candidate order); a throwing resolver
        // degrades that setting to the unknown/abstained fallback below, not to nothing.
        const resolveResults = await Promise.allSettled(conditioned.map(setting => client.permissionHandler.resolve(
            `Setting.${setting.setting.id}`, guild.permissionOverrides, interaction.member as GuildMember, interaction.channel as TextChannel)))
        const allowedSettings = conditioned.filter((setting, index) => {
            const result = resolveResults[index]
            const overrides = result?.status === 'fulfilled' ? result.value : undefined
            if (overrides?.status === "granted") return true
            // A denied setting must never be offered, even if the member holds the Discord flag
            // (the command handler would block it anyway — this only leaked its existence).
            if (overrides?.status === "denied") return false

            return typeof interaction.member.permissions !== 'string' &&
                interaction.member.permissions.has(setting.permission || PermissionsBitField.Flags.Administrator)
        })

        const query = interaction.options.getString('configuração') ?? ''
        const normalizedQuery = normalizeSearch(query)
        let settings: typeof allowedSettings
        if (!normalizedQuery) {
            settings = [...allowedSettings].sort((a, b) =>
                (a.scope === b.scope ? 0 : a.scope === 'guild' ? -1 : 1) ||
                (a.moduleDisplayName ?? a.moduleName ?? '').localeCompare(b.moduleDisplayName ?? b.moduleName ?? '', 'pt-BR') ||
                a.setting.name.localeCompare(b.setting.name, 'pt-BR')
            ).slice(0, 25)
        } else {
            const search = new fuse(allowedSettings, {
                keys: [
                    {name: 'searchName', weight: 3},
                    {name: 'searchId', weight: 2},
                    {name: 'searchModule', weight: 1},
                    {name: 'searchDescription', weight: 1}
                ],
                threshold: 0.35,
                ignoreLocation: true,
                findAllMatches: true
            })
            settings = search.search(normalizedQuery, {limit: 25}).map(result => result.item)
        }


        await interaction.respond(settings.map(setting => {
            return {
                name: `${setting.displayName}`,
                value: setting.configValue
            }
        })).catch(() => {})
    }
})
