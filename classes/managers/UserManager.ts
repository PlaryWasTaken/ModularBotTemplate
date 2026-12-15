import User from '../structs/User'
import {DbSetting, ExtendedClient} from "../../types";
import Guild from "../structs/Guild";
import {Collection, Guild as discordGuild, GuildMember} from "discord.js";
import {Logger} from "winston";
import {Setting} from "../../settings/Setting";
import { StopWatch } from '@slime/stopwatch';
import {HydratedDocument} from "mongoose";
import {Hour} from "../../util/timeConstants";

const cacheKey = (id: string, guild: string) => `${id}:${guild}`

class TTLUserCache extends Collection<string, User> {
    constructor() {
        super();
        setInterval(() => this.cleanup(), 3 * Hour).unref?.();
    }
    cleanup() {
        super.clear()
    }
    invalidate(id: string, guild: string) {
        super.delete(cacheKey(id, guild))
    }
}

async function getGuilds(client: ExtendedClient, guilds: Array<string>): Promise<Array<Guild>> {
    const guildArray: Guild[] = []
    for (const guild of guilds) {
        if (guildArray.find((guildObj) => guildObj.guild.id === guild)) continue
        guildArray.push(await client.guildHandler.fetchOrCreate(guild))
    }
    return guildArray
}
async function getAllSettings (client: ExtendedClient, userData: any, guild: discordGuild, logger: Logger, user: GuildMember) {
    const settings = client.modules.map((module) => module.userSettings).flat()
    const settingsMap = new Collection<string, Setting<unknown>>()
    const stopWatch = new StopWatch()
    for (const originalSetting of settings) {
        const setting = originalSetting.clone();

        setting.save = originalSetting.save
        setting.load = originalSetting.load
        setting.parse = originalSetting.parse
        setting.parseToDatabase = originalSetting.parseToDatabase
        setting.condition = originalSetting.condition
        setting.formatValue = originalSetting.formatValue
        // Capture the prototype default before load/parse/raw assignment overwrites it (display-only 'Padrão').
        setting.defaultValue = setting.value


        const settingData = userData.settings.get(setting.id) as DbSetting
        // Loading bypasses default loading and parsing steps,
        // Should only be used with settings that have a customized save flow that saves to elsewhere than the normal settings table
        stopWatch.startTimer()
        if (setting.load) {
            setting.value = await setting.load(guild, userData, user)
            settingsMap.set(setting.id, setting)
            continue
        }
        if (settingData != null) {
            if (setting.parse) {
                try {
                    setting.value = await setting.parse(settingData, client, userData, guild, user)
                } catch (e) {
                    logger.error(`Failed to parse setting ${setting.id} for user ${user.id} in guild ${guild.id}`, {
                        error: e,
                        setting: setting,
                        guild: {
                            id: guild.id,
                            name: guild.name
                        }
                    })
                }
            } else {
                setting.value = settingData
            }
        }
        stopWatch.stopTimer()
        logger.debug(`Loaded setting ${setting.id} in ${stopWatch.getTimeElapsedInMs}ms for ${user.id}. Load present: ${!!setting.load}, Parse present: ${!!setting.parse}, Has data ${!!settingData}`)
        settingsMap.set(setting.id, setting)
        stopWatch.reset()
    }
    return settingsMap
}
type FetchOptions = {
    cacheOnly: boolean
}
export default class UserManager {
    private readonly client: ExtendedClient;
    private readonly logger: Logger;
    private cache: TTLUserCache
    constructor(client: ExtendedClient, logger: Logger) {
        this.client = client
        this.logger = logger
        this.cache = new TTLUserCache()
    }
    fetchFromCache(id: string, guild: string): User | undefined {
        const key = cacheKey(id, guild)
        if (this.cache.has(key)) {
            this.logger.debug(`Fetched from cache user ${id}`)
            return this.cache.get(key) as User
        }
        return undefined
    }
    overrideCacheEntry(id: string, guild: string, user: User): void {
        this.cache.set(cacheKey(id, guild), user)
    }
    async fetch(id: string, guild: string, options?: FetchOptions): Promise<User> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})
        const key = cacheKey(id, guild)
        return this.client.globalLock.acquire(key, async () => {
            if (this.cache.has(key)) {
                this.logger.debug(`Fetched from cache user ${id}`)
                return this.cache.get(key) as User
            }
            if (options?.cacheOnly) throw "No cached member!"
            const userProfile = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
            if (!userProfile) throw 'No user profile!'
            const guildObj = await this.client.guildHandler.fetchOrCreate(guild).catch(() => {})
            if (!guildObj) throw 'No guild found with the id!'
            const member = await guildObj.guild.members.fetch(id).catch(() => {
            })
            if (!member) throw 'No member!'
            const fetchedUser = new User(this.client, member,guildObj, await getAllSettings(this.client, userProfile, guildObj.guild, this.logger, member), userProfile)
            this.cache.set(key, fetchedUser)
            return fetchedUser
        })
    }

    async fetchOrCreate(id: string, guild: string): Promise<User> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})
        const key = cacheKey(id, guild)
        return this.client.globalLock.acquire(key, async () => {
            if (this.cache.has(key)) {
                this.logger.debug(`Fetched from cache user ${id}`)
                return this.cache.get(key) as User
            }
            this.logger.debug(`Fetching user ${id} from guild ${guild}`)
            let userProfile = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
            const guildObj = await this.client.guildHandler.fetchOrCreate(guild).catch(() => {
            })
            if (!guildObj) throw 'No guild!'
            let created = false
            if (!userProfile) {
                const profile = await this.client.defaultModels.user.create({
                    id: id,
                    guildId: guild
                })
                await profile.save()
                created = true
                userProfile = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
            }
            // this.logger.debug(`Created user profile if it didn't exist` )
            const member = await guildObj.guild.members.fetch(id).catch(() => {
            })
            if (!member) {
                if (created) await this.client.defaultModels.user.findOneAndDelete({id: id, guildId: guild})
                throw 'No member!'
            }
            this.logger.debug(`Fetched user ${id} from guild ${guild}`)
            const fetchedUser = new User(this.client, member, guildObj, await getAllSettings(this.client, userProfile, guildObj.guild, this.logger, member), userProfile)
            this.cache.set(key, fetchedUser)
            return fetchedUser
        })
    }

    async delete(id: string, guild: string) {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})

        const userProfile = await this.client.defaultModels.user.findOneAndDelete({id: id, guildId: guild})
        this.cache.invalidate(id, guild)
        if (!userProfile) throw 'No user profile!'
        return userProfile
    }

    async create(id: string, guild: string): Promise<User> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})
        const key = cacheKey(id, guild)
        return this.client.globalLock.acquire(key, async () => {
            const userTest = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
            if (userTest) throw 'User already exists!'
            const userProfile = await this.client.defaultModels.user.create({
                id: id,
                guildId: guild
            })
            await userProfile.save()
            const guildObj = await this.client.guildHandler.fetchOrCreate(guild).catch(() => {})
            if (!guildObj) throw 'No guild!'
            const member = await guildObj.guild.members.fetch(id).catch(() => {
            })
            if (!member) throw 'No member!'
            const fetchedUser = new User(this.client, member,guildObj, await getAllSettings(this.client, userProfile, guildObj.guild, this.logger, member), userProfile)
            this.cache.set(key, fetchedUser)
            return fetchedUser
        })
    }

    async findOrCreateProfile(id: string, guild: string): Promise<HydratedDocument<any>> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})

        let userProfile = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
        if (!userProfile) {
            const profile = await this.client.defaultModels.user.create({
                id: id,
                guildId: guild
            })
            await profile.save()
            userProfile = await this.client.defaultModels.user.findOne({id: id, guildId: guild})
        }
        return userProfile
    }
    async fetchDocumentsFromDB(filter: any): Promise<Array<HydratedDocument<any>>> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})

        const userProfiles = await this.client.defaultModels.user.find(filter)
        if (!userProfiles || userProfiles.length === 0) throw 'No user profiles!'

        return userProfiles
    }

    async findByKV(filter: any): Promise<Array<User>> {
        if (this.client.globalLock.isBusy('fullyReady')) await this.client.globalLock.acquire('fullyReady', () => {})
        return this.client.globalLock.acquire(`multiFind`, async () => {
            const userProfiles = await this.client.defaultModels.user.find(filter)
            if (!userProfiles || userProfiles.length === 0) throw 'No user profiles!'
            const guilds = userProfiles.map((profile: any) => profile.guildId)
            const guildArray = await getGuilds(this.client, guilds)
            const userIdsByGuild = new Map<string, string[]>()
            userProfiles.forEach((profile: any) => {
                userIdsByGuild.set(profile.guildId, [...(userIdsByGuild.get(profile.guildId) || []), profile.id])
            })
            const usersByGuild = new Map<string, Collection<string, GuildMember> | GuildMember>()
            for (const guild of guildArray) {
                const ids = userIdsByGuild.get(guild.guild.id)
                const members = await guild.guild.members.fetch({user: ids}).catch(() => {
                })
                if (!members) continue
                usersByGuild.set(guild.guild.id, members)
            }
            const userArray: User[] = []
            for (const guild of guildArray) {
                const members = usersByGuild.get(guild.guild.id) as Collection<string, GuildMember> | GuildMember | undefined
                if (members instanceof Collection) {
                    for (const member of members.values()) {
                        const data = userProfiles.find((profile: User) => profile.id === member.id && (profile as any).guildId === (member.guild?.id ?? guild.guild.id))
                        userArray.push(new User(this.client, member, guild, await getAllSettings(this.client, data, guild.guild, this.logger, member), data))
                    }
                } else if (members instanceof GuildMember) {
                    const data = userProfiles.find((profile: User) => profile.id === members.id && (profile as any).guildId === (members.guild?.id ?? guild.guild.id))
                    userArray.push(new User(this.client, members, guild, await getAllSettings(this.client, data, guild.guild, this.logger, members), data))
                }
            }
            return userArray
        })
    }

    clearCache() {
        this.cache.cleanup()
    }
    clearUserFromCache(id: string, guild: string) {
        this.cache.invalidate(id, guild)
    }
}
