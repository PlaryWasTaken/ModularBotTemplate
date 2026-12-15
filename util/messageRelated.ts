import {
    Collection,
    GuildTextBasedChannel,
    Message
} from "discord.js";


export function waitForOneMessage<T extends boolean = false>(
    {
        channel,
        time = 60000,
        filter,
        errorOnNotCollected = false as T
    }: {
        channel: GuildTextBasedChannel,
        time?: number,
        filter?: (msg: Message) => boolean,
        errorOnNotCollected?: T
    }
): Promise<T extends true ? Message : (Message | undefined)> {
    return new Promise((resolve, reject) => {
        const collector = channel.createMessageCollector({
            filter,
            time: time,
        });
        collector.on('collect', (message) => {
            collector.stop()
            resolve(message)
        })
        collector.on('end', (collected, reason) => {
            if (reason === 'time') {
                if (errorOnNotCollected) {
                    reject('noMessages')
                } else {
                    resolve(undefined as T extends true ? never : (Message | undefined))
                }
            }
        })
    })
}

export function getAllChannelMessages(channel: GuildTextBasedChannel) {
    return new Promise<Collection<string, Message>>(async (resolve, reject) => {
        const messages = new Collection<string, Message>()
        let lastCount = 100
        while (lastCount === 100) {
            await channel.messages.fetch({
                limit: 100,
                before: messages.last()?.id
            }).then((fetched) => {
                if (fetched.size === 0) {
                    resolve(messages)
                }
                fetched.forEach((msg) => {
                    messages.set(msg.id, msg)
                })
                lastCount = fetched.size
            }).catch((err) => {
                reject(err)
            })
        }
        resolve(messages)
    })
}
export function getChannelMessages(channel: GuildTextBasedChannel, number: number) {
    return new Promise<Collection<string, Message<true>>>(async (res, reject) => {
        const messages = new Collection<string, Message>()
        let total = number
        while (total > 0) {
            const limit = Math.min(100, total)
            let fetched: Collection<string, Message<true>>
            try {
                fetched = await channel.messages.fetch({
                    limit,
                    before: messages.last()?.id
                }) as Collection<string, Message<true>>
            } catch (err) {
                reject(err)
                return
            }
            fetched.forEach((msg) => {
                messages.set(msg.id, msg)
            })
            total -= fetched.size
            if (fetched.size < limit) break
        }
        res(messages as Collection<string, Message<true>>)
    })
}