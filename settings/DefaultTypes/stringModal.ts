import {StringSettingFile} from "./string";
import {Setting} from "../Setting";

/**
 * String editor backed by a Discord modal. This is now the same implementation
 * as StringSettingFile (which also uses a modal), kept as a subclass so existing
 * constructions/clones keep their class identity and constructor signature.
 */
export class StringModalSettingFile extends StringSettingFile {
    clone(): Setting<string> {
        return new StringModalSettingFile(this.structure, this.value)
    }
}
