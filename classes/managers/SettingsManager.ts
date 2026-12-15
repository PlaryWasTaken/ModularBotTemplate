import {ExtendedClient} from "../../types";
import {Logger} from "winston";
import Guild from "../structs/Guild";
import User from "../structs/User";
type EncodedJSON = string // Just to make typings easier to read
export default class SettingsManager {
    private readonly client: ExtendedClient;
    private readonly logger: Logger;


    constructor(client: ExtendedClient, logger: Logger) {
        this.client = client
        this.logger = logger
        if (!client) {
            throw new Error('Client is not defined')
        }
    }

    /**
     * Save to database, also updates the object.
     *
     * Note on the in-memory value: on success `settingObj.value` is set to `value` as passed in —
     * i.e. the **database-encoded** form (post-`parseToDatabase`, as applied by `defaultSaveMethod`),
     * NOT the runtime form. For complex setting types (role/member/channel/embed/array/…) the
     * in-memory `value` therefore holds the encoded representation (e.g. a raw id string) until the
     * entity is reloaded and `parse` runs again. Callers must not assume `value` matches the
     * resolved runtime type after this call. Do not "fix" this by parsing here: parsing needs
     * client/guild/member context this method does not have.
     */
    async setSetting(entity: Guild | User, setting: string, value: unknown): Promise<boolean> {
        const settingObj = entity.settings.get(setting)
        if (!settingObj) return false

        const stored = entity.data.settings
        const previousValue = stored.get(setting)
        const path = `settings.${setting}`
        const wasModified = entity.data.isDirectModified(path)
        if (value === undefined) stored.delete(setting)
        else stored.set(setting, value)
        entity.data.markModified(path)
        try {
            await entity.data.save()
        } catch (error) {
            if (previousValue === undefined) stored.delete(setting)
            else stored.set(setting, previousValue)
            if (!wasModified) entity.data.unmarkModified(path)
            throw error
        }

        settingObj.value = value
        if (entity instanceof User) this.client.profileHandler.clearUserFromCache(entity.id, entity.guild.id)
        else this.client.guildHandler.invalidateCache(entity.id)
        return true
    }


}
