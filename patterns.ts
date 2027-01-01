/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { FluxEvents } from "@vencord/discord-types";

/** Text and patterns the core matches against channels, bot messages and Discord's code. */
export const PATTERNS = {
    /** Both bots mark their create channels with this in the name. */
    creatorMarker: "➕",
    /** A mention of the given user in message content, with or without the old nickname form. */
    mention: (userId: string) => new RegExp(`<@!?${userId}>`),

    /** A user ID on its own or as a mention, as typed into a command. */
    userInput: /^\s*(?:<@!?)?(\d{17,20})>?\s*$/,

    /** Kinds of IDs the profile scanner can find. Server plugins pick the ones that matter on their server. */
    idKinds: {
        /**
         * "DisplayName#1234567": a 2 to 16 character display name (Unicode letters allowed), "#", then a number,
         * usually 7 digits but shorter on old accounts ("f a t a l i t y#386"). Names may use full-width characters
         * like "＠" ("＠Masst3Runn3Rツ#9842636"). Checked against the profiles of 89 people in voice on both servers.
         */
        activision: {
            label: "Activision ID",
            // The patterns limit the name to 2 to 16 characters and the number to 3 to 9 digits where the ID clearly
            // stands on its own. In running text it takes 5 to 9, since "Name#1234" there is more likely an old Discord tag.
            patterns: [
                /** After a separator like "Activision: " or "/", where the name may contain spaces ("bist gut genuuug#3506506"). */
                /[:|=>/`"'„“\-–][^\S\n]*(?<id>[\p{L}\p{N}\uFF01-\uFF5E][\p{L}\p{N}\uFF01-\uFF5E _.-]{0,14}[\p{L}\p{N}\uFF01-\uFF5E_.-]#\d{3,9})(?!\d)/gu,
                /** An ID alone on its line, like a pronouns field holding just the ID. The name may contain spaces too. */
                /^[^\S\n]*(?<id>[\p{L}\p{N}\uFF01-\uFF5E][\p{L}\p{N}\uFF01-\uFF5E _.-]{0,14}[\p{L}\p{N}\uFF01-\uFF5E_.-]#\d{3,9})[^\S\n]*$/gmu,
                /** Anywhere else, without spaces in the name. */
                /(?<![\p{L}\p{N}\uFF01-\uFF5E_.#-])(?<id>[\p{L}\p{N}\uFF01-\uFF5E][\p{L}\p{N}\uFF01-\uFF5E_.-]{1,15}#\d{5,9})(?!\d)/gu,
                /**
                 * Old accounts have no number at all, so a plain name counts only after a label like "Activision ID: Name",
                 * "CoD name = 'Name'" or "Ingame:" followed by the name on the next line, and only if the name ends the line.
                 * "CoD" and "Call of Duty" need "ID", "Name", "Tag" or "Account" after them, since "CoD: Warzone" is a game mode.
                 */
                /(?<![\p{L}\p{N}])(?:(?:activision|acti|atvi|in-?game)(?:[^\S\n]*[-_]?[^\S\n]*(?:id|name|tag|account|acc))?|(?:cod|call of duty)[^\S\n]*[-_]?[^\S\n]*(?:id|name|tag|account|acc))[^\S\n]*[:=|>\u2013-]+[^\S\n]*(?:\n[^\S\n]*)?["'\u201E\u201C`]?(?<id>[\p{L}\p{N}\uFF01-\uFF5E][\p{L}\p{N}\uFF01-\uFF5E _.-]{0,14}[\p{L}\p{N}\uFF01-\uFF5E_.-])["'\u201C`]?[^\S\n]*$/gimu
            ]
        }
    },

    /** Discord context menus the plugins add to. */
    contextMenus: {
        channel: "channel-context",
        guild: "guild-context",
        guildHeader: "guild-header-popout",
        user: "user-context"
    },

    /** The submenu that holds everything these plugins add to a menu. */
    submenu: { id: "vc-tempvoice", label: "TempVoiceChannels" },
    /** With more plugins than this in it, the toolbox gives each its own submenu. */
    toolboxInlineMax: 5,

    /** Discord interaction type for using a button or select on a bot's message. */
    componentInteraction: 3,
    /** Discord interaction type for submitting a bot's form. */
    modalSubmitInteraction: 5,
    /** Optional plugin with a clipboard copy that works while Discord isn't focused. */
    nativeUtils: "NativeUtils",
    /** Discord's "too many requests" status; the error body carries `retry_after` in seconds. */
    rateLimitedStatus: 429,
    /** Longest rate limit wait before one retry; longer ones fail, since the form wait times out after 15 s. */
    maxRateLimitWaitMs: 10_000,
    /** Extra wait on top of `retry_after`, so the retry doesn't land right at the limit's edge. */
    rateLimitPaddingMs: 250,

    /** Message flag of a bot's "thinking" placeholder; the real reply follows as an update. */
    loadingFlag: 128,
    /** Pause between two automatic bans, so their clicks don't hit Discord's interaction rate limit. */
    banGapMs: 3000,
    /** How often someone is tried while you're in a channel, so a ban that never works doesn't click forever as they rejoin. */
    maxBanAttempts: 3,
    /** Where the channels the bot said you created are stored, and how many. */
    ownChannelsKey: "TempVoiceChannels_ownChannels",
    maxOwnChannels: 20,
    /** Where the people banned for missing roles are stored, by channel. */
    roleBansKey: "TempVoiceChannels_roleBans",
    /** Where the log shown in the channels' chats is stored, and how many lines of it per channel. */
    chatLogKey: "TempVoiceChannels_chatLog",
    maxLogEntries: 50,
    /** Discord's "not found" status, e.g. for a user ID that doesn't exist. */
    notFoundStatus: 404,

    /** How many recent messages to load when looking for a bot's message in a channel. */
    messageFetchLimit: 50,
    /** Fired when you join, move or disconnect from voice; held back while your own channel is made rejoinable. */
    voiceChannelSelect: "VOICE_CHANNEL_SELECT" satisfies FluxEvents,
    /** The longest a leave is held back before you leave anyway. */
    leaveTimeoutMs: 12_000,
    /** How long to wait for the bot to move you into a channel you asked to create. */
    createTimeoutMs: 20_000,

    /** Discord message component types the plugins read or fill in. */
    componentTypes: {
        actionRow: 1,
        button: 2,
        stringSelect: 3,
        textInput: 4,
        userSelect: 5,
        mentionableSelect: 7,
        section: 9,
        textDisplay: 10,
        thumbnail: 11,
        mediaGallery: 12,
        file: 13,
        separator: 14,
        container: 17,
        label: 18
    },

    /** Discord events the plugins listen for or send. The flux handler key VOICE_STATE_UPDATES has to stay a literal. */
    events: {
        messageCreate: "MESSAGE_CREATE" satisfies FluxEvents,
        /** A bot panel can arrive new, get edited, or come in with a batch of loaded messages. */
        panelChanged: ["MESSAGE_CREATE", "MESSAGE_UPDATE", "LOAD_MESSAGES_SUCCESS"] satisfies FluxEvents[],
        /** A bot's reply to a click, or the update that fills in its "thinking" placeholder. */
        botReplied: ["MESSAGE_CREATE", "MESSAGE_UPDATE"] satisfies FluxEvents[],
        messageArrived: ["MESSAGE_CREATE", "LOAD_MESSAGES_SUCCESS"] satisfies FluxEvents[],
        channelUpdated: ["CHANNEL_UPDATES"] satisfies FluxEvents[],
        /** Starts and stops Discord sending changes of certain members, and asks for their current data once. */
        watchMembers: "GUILD_SUBSCRIPTIONS_MEMBERS_ADD" satisfies FluxEvents,
        unwatchMembers: "GUILD_SUBSCRIPTIONS_MEMBERS_REMOVE" satisfies FluxEvents,
        requestMembers: "GUILD_MEMBERS_REQUEST" satisfies FluxEvents,
        /** ComponentDispatch event that scrolls the open chat to the newest message. */
        scrollToPresent: "SCROLLTO_PRESENT"
    },

    webpack: {
        /** Discord's function that sends a message component click (button, select) to a bot. */
        executeComponent: ["unarchiveThreadIfNecessary", "MESSAGE_COMPONENT"],
        /** Discord's function that works out anyone's permissions in a channel. */
        computePermissions: [".getCurrentUser()", ".computeLurkerPermissionsAllowList()"],
        /** The module that opens a bot's form when the bot answers a click with one. */
        modalManagerFind: '"interaction_iframe_modal"',
        modalCreateHandler: /INTERACTION_MODAL_CREATE:(\i)=>\{/
    }
};
