import {Event} from "../../types";

export const event:Event<"guildMemberUpdate"> = {
    event: 'guildMemberUpdate',
    func: (client, logger, oldMember, newMember) => {
        const addedRoles = newMember.roles.cache.filter(r => !oldMember.roles.cache.has(r.id));
        addedRoles.forEach(role => client.emit('roleAdded', newMember, role));
        const removedRoles = oldMember.roles.cache.filter(r => !newMember.roles.cache.has(r.id));
        removedRoles.forEach(role => client.emit('roleRemoved', newMember, role));
        if (newMember.guild.roles.premiumSubscriberRole) {
            if (!oldMember.roles.cache.has(newMember.guild.roles.premiumSubscriberRole.id) && newMember.roles.cache.has(newMember.guild.roles.premiumSubscriberRole.id)) {
                client.emit('newBoosterMember', newMember);
            }
        }
    }
}