import { UltraMinimumProfile } from "./profile.types";

export const MESSAGE_ACCESS = ["everyone", "selected", "nobody"] as const;
export type MessageAccess = (typeof MESSAGE_ACCESS)[number];

/** "message": can message you. "group": can add you to a group. */
export type MessagePermission = "message" | "group";

export type MessageSettings = {
    messageAccess: MessageAccess;
    groupAccess: MessageAccess;
    /** The people picked when the setting is "selected". */
    messageUsers: UltraMinimumProfile[];
    groupUsers: UltraMinimumProfile[];
};

export type MessageSettingsUpdate = {
    messageAccess?: MessageAccess;
    groupAccess?: MessageAccess;
    messageUsers?: string[];
    groupUsers?: string[];
};
