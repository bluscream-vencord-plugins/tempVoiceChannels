/*
 * Vencord, a Discord client mod
 * Copyright (c) 2027 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { sendBotMessage } from "@api/Commands";
import * as DataStore from "@api/DataStore";
import { Logger } from "@utils/Logger";
import { MessageStore, SnowflakeUtils } from "@webpack/common";

import { PATTERNS } from "./patterns";

const logger = new Logger("TempVoiceChannels");

interface LogEntry {
    /** Also the message's ID, made from `time`. */
    id: string;
    time: number;
    content: string;
}

/**
 * What the plugin did and why, by voice channel. Discord drops messages only you can see when the chat isn't loaded
 * or loads again, so they're kept here and put back from it.
 */
const entries = new Map<string, LogEntry[]>();
let enabled = () => false;
let lastTime = 0;

const save = () => DataStore.set(PATTERNS.chatLogKey, entries).catch(err => logger.error("Couldn't save the chat log", err));

/** Loads the log from before a restart. `isEnabled` is checked before anything new is logged. */
export async function loadChatLog(isEnabled: () => boolean) {
    enabled = isEnabled;
    try {
        const stored = await DataStore.get<typeof entries>(PATTERNS.chatLogKey);
        for (const [channelId, old] of stored ?? []) entries.set(channelId, [...old, ...entries.get(channelId) ?? []]);
    } catch (err) {
        logger.error("Couldn't load the chat log", err);
    }
}

function post(channelId: string, { id, time, content }: LogEntry) {
    sendBotMessage(channelId, { id, content, timestamp: new Date(time), author: { username: PATTERNS.submenu.label } });
}

/** Writes a line into a voice channel's chat that only you can see. Mentions in it don't ping anyone. */
export function logToChat(channelId: string, content: string) {
    if (!enabled()) return;
    // One millisecond apart at least, since the ID is made from the time.
    lastTime = Math.max(Date.now(), lastTime + 1);
    const entry = { id: SnowflakeUtils.fromTimestamp(lastTime), time: lastTime, content };
    const log = [...entries.get(channelId) ?? [], entry].slice(-PATTERNS.maxLogEntries);
    // Set again at the end, so the channels dropped first are the ones not used for longest.
    entries.delete(channelId);
    entries.set(channelId, log);
    for (const id of [...entries.keys()].slice(0, -PATTERNS.maxOwnChannels)) entries.delete(id);
    save();
    if (MessageStore.isReady(channelId)) post(channelId, entry);
}

/** Puts back what's missing from a chat after it loaded. */
export function restoreChatLog(channelId: string) {
    if (!enabled()) return;
    for (const entry of entries.get(channelId) ?? [])
        if (!MessageStore.getMessage(channelId, entry.id)) post(channelId, entry);
}

/** Forgets a line you dismissed. */
export function forgetLogEntry(channelId: string, id: string) {
    const log = entries.get(channelId);
    if (!log?.some(entry => entry.id === id)) return;
    entries.set(channelId, log.filter(entry => entry.id !== id));
    save();
}
