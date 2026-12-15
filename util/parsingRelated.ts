import {RecursiveMap} from "../types";


export function parseToDatabase<T>(map: RecursiveMap<T>): [string, T][] {
    const built = [] as [string, T][]
    for (const [key, value] of map.entries()) {
        // @ts-ignore
        if (value instanceof Map) built.push([key, parseToDatabase(value)])
        else built.push([key, value])
    }
    return built
}

export function parseFromDatabase<T>(array: [string, T][]): RecursiveMap<T> {
    const built = new Map()
    for (const [key, value] of array) {
        if (value instanceof Array) built.set(key, parseFromDatabase(value))
        else built.set(key, value)
    }
    return built
}
export function stripUserMention(args: string[]): string[] {
    if (args.length && /^<@!?\d+>$/.test(args[0])) {
        return args.slice(1)
    }
    return [...args]
}
export function isolateDuplicates<T>(array: T[], key?: keyof T): T[] {
    const counts = new Map<unknown, number>()
    for (const item of array) {
        const k = key ? item[key] : item
        counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    return array.filter(item => (counts.get(key ? item[key] : item) ?? 0) > 1)
}