/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { ApplicationCommandInputType, ApplicationCommandOptionType, findOption, sendBotMessage } from "@api/Commands";
import { NavContextMenuPatchCallback } from "@api/ContextMenu";
import * as DataStore from "@api/DataStore";
import { isPluginEnabled, plugins } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { PencilIcon } from "@components/Icons";
import { Paragraph } from "@components/Paragraph";
import { openPluginModal } from "@components/settings/tabs/plugins/PluginModal";
import { copyWithToast } from "@utils/discord";
import { isTruthy } from "@utils/guards";
import { Logger } from "@utils/Logger";
import { pluralize, sleep } from "@utils/misc";
import { humanFriendlyJoin } from "@utils/text";
import definePlugin, { OptionType } from "@utils/types";
import type { Channel, FluxEvents, Guild, Message, User } from "@vencord/discord-types";
import { findByCodeLazy } from "@webpack";
import { Alerts, AuthenticationStore, ChannelActions, ChannelRouter, ChannelStore, ComponentDispatch, Constants, FluxDispatcher, GuildMemberStore, GuildStore, IconUtils, lodash, Menu, MessageActions, MessageStore, moment, RestAPI, SelectedChannelStore, showToast, SnowflakeUtils, UserStore, UserUtils, useState, VoiceStateStore } from "@webpack/common";
import type { ReactNode } from "react";

import { Component, describeComponents, findComponent, findUserPicker, getText, walkComponents } from "./components";
import { clearRememberedIds, loadRememberedIds, rememberedCount, rememberedIds } from "./idStore";
import { banReason, JoinFacts, openJoinTest } from "./joinTest";
import { PATTERNS } from "./patterns";
import { creatorLabel, getCreators, isCreatorChannel, Preset, presetTitle, withDefaults } from "./presets";
import { cachedIds, forgetScanned, IdKind, PROFILE_SOURCE, scanProfiles } from "./profileScanner";
import { checkRequirement, forgetRoleBan, loadRoleBans, rememberRoleBan, RequiredRoles, roleBansIn, watchMembers } from "./requiredRoles";

const logger = new Logger("TempVoiceChannels");

const executeComponent: (args: Record<string, unknown>) => Promise<void> = findByCodeLazy(...PATTERNS.webpack.executeComponent);

function ClearRememberedIds() {
    const [{ users, ids }, setCount] = useState(rememberedCount);
    const clear = () => Alerts.show({
        title: "Forget all remembered IDs?",
        body: `This removes ${pluralize(ids, "ID")} of ${pluralize(users, "person", "people")} from this computer. It can't be undone.`,
        confirmText: "Forget them",
        cancelText: "Cancel",
        onConfirm: () => clearRememberedIds()
            .then(() => setCount(rememberedCount()))
            .catch(err => {
                logger.error("Couldn't clear the remembered IDs", err);
                showError("Couldn't forget the remembered IDs. Check the console for details.");
            })
    });
    return (
        <Flex alignItems="center" gap="1em">
            <Paragraph>{pluralize(ids, "ID")} of {pluralize(users, "person", "people")} remembered.</Paragraph>
            <Button variant="dangerSecondary" size="small" disabled={!ids} onClick={clear}>Forget all</Button>
        </Flex>
    );
}

const settings = definePluginSettings({
    actionDelay: {
        type: OptionType.NUMBER,
        description: "Milliseconds to wait between actions, like clicking a bot button and setting the status. Every wait scales with this and varies a little so it feels natural.",
        default: 2000,
        min: 100,
        max: 10_000
    },
    channelCreateMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Create channel\" when right-clicking a create channel or its category.",
        default: true
    },
    serverCreateMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Create channel\" when right-clicking the server icon or name.",
        default: true
    },
    copyIdMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Copy ID\" when right-clicking someone on a server with a temp voice plugin.",
        default: true
    },
    autoBan: {
        type: OptionType.BOOLEAN,
        description: "When someone on your auto-ban list, or without the roles you require, is in a voice channel you own while you're in it too, ban them through the server's bot in the background. Only works on servers whose plugin supports it.",
        default: true,
        onChange: () => enforceBans()
    },
    banDelay: {
        type: OptionType.SLIDER,
        description: "Seconds to wait before an automatic ban, give or take up to one second at random. 0 bans right away.",
        default: 2,
        markers: [0, 1, 2, 3, 4, 5, 10],
        stickToMarkers: false
    },
    autoBanMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Auto-Ban from My Channels\" when right-clicking someone, on any server.",
        default: true
    },
    autoBans: {
        type: OptionType.CUSTOM,
        description: "IDs of the users on your auto-ban list.",
        default: [] as string[]
    },
    whitelistMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Whitelist for My Channels\" when right-clicking someone, on any server.",
        default: true
    },
    testJoinMenu: {
        type: OptionType.BOOLEAN,
        description: "Show \"Test Join\" when right-clicking someone, which tells you whether they can join your channel and why.",
        default: true
    },
    whitelist: {
        type: OptionType.CUSTOM,
        description: "IDs of the users who are never auto-banned.",
        default: [] as string[]
    },
    keepRejoinable: {
        type: OptionType.BOOLEAN,
        description: "When you leave a channel you created, first make sure you can get back in, e.g. by making it public and raising its user limit. Leave again while that runs to leave right away.",
        default: true
    },
    presetOnManualCreate: {
        type: OptionType.BOOLEAN,
        description: "When you create a channel yourself by joining a create channel, apply the first preset for that create channel once the bot has moved you.",
        default: true
    },
    scanProfiles: {
        type: OptionType.BOOLEAN,
        description: "When you join a channel with people, or someone joins yours, look for IDs like Activision IDs in their server and global profiles and show them in the channel chat, only visible to you.",
        default: true
    },
    rememberIds: {
        type: OptionType.BOOLEAN,
        description: "Remember every ID found for someone, from profiles or a server's bot, even after they remove it. Stored only on this computer, and used for the Copy ID menu. Turning this off stops remembering new IDs; use Forget all to remove the ones already stored.",
        default: true
    },
    clearRememberedIds: {
        type: OptionType.COMPONENT,
        component: ClearRememberedIds
    },
    logToChat: {
        type: OptionType.BOOLEAN,
        description: "Write everything the plugin does and decides into the voice channel's chat, with the reason. Only you can see it, and nobody gets pinged.",
        default: true
    },
    openChat: {
        type: OptionType.BOOLEAN,
        description: "When a server plugin creates or joins a channel for you, open its chat so you can see what it clicked, what the bot replied and the IDs found in profiles.",
        default: true
    }
});

export type ModalValues = Record<string, string>;

/** What a server plugin registers: how its temp voice bot works. */
export interface TempVoiceServer {
    /** Must equal the server plugin's name, so its settings can be opened. */
    name: string;
    guildId(): string;
    botId(): string;
    presets(): Preset[];
    /** The bot message with the channel's control buttons. */
    isPanel(message: Message): boolean;
    /** The bot message that says the given user created this channel. */
    isCreatedNotice(message: Message, userId: string): boolean;
    /** Applies everything a preset sets, after the bot moved you into your new channel. */
    applyPreset(api: TempVoiceApi, channelId: string, preset: Preset): Promise<void>;
    /**
     * Kinds of IDs to look for in people's profiles when you join a channel with them or they join yours,
     * e.g. PATTERNS.idKinds.activision. Leave out to not scan profiles on this server.
     */
    profileIds?: IdKind[];
    /** IDs of a user that the server's bot already showed in this channel; the profile scan leaves them out. */
    knownIds?(channelId: string, userId: string): string[];
    /** IDs of a user the server plugin knows from elsewhere (e.g. its bot), for the "Copy ID" menu. */
    otherIds?(userId: string): { id: string; source: string; }[];
    /** Runs when you join a channel that isn't your own new one and that has other people in it. */
    onJoinOthers?(api: TempVoiceApi, channelId: string, others: string[]): Promise<void>;
    /** Whether the bot treats this user as the channel's owner, e.g. from a permission it gives owners. Covers transfers and channels from before a reload. Undefined when the channel doesn't show it; then the bot's creation message counts. */
    isOwner?(channel: Channel, userId: string): boolean | undefined;
    /**
     * Called right when you leave a channel you own. Return a flow that runs while you're still in it, so you can
     * rejoin later, or null when nothing needs doing (then the leave isn't held back at all).
     */
    prepareLeave?(channel: Channel): ((api: TempVoiceApi) => Promise<void>) | null;
    /** Whether this user is already banned from the channel, so they aren't banned again. */
    isBanned?(channelId: string, userId: string): boolean;
    /** Bans someone from your channel through the bot. Resolves true once they're banned, false after telling you it failed. */
    banUser?(api: TempVoiceApi, channelId: string, userId: string): Promise<boolean>;
    /** Lifts a ban from your channel through the bot. Needs isBanned. Resolves like banUser. */
    unbanUser?(api: TempVoiceApi, channelId: string, userId: string): Promise<boolean>;
    /** Roles people need in your channels, or they're banned until they have them. Needs banUser and unbanUser. */
    requiredRoles?(): RequiredRoles;
}

/** A bot message whose buttons can be clicked: its panel, or a reply to an earlier click. */
export type ClickTarget = Pick<Message, "id" | "channel_id"> & {
    flags?: number;
    author?: { id: string; };
    applicationId?: string | null;
    components?: unknown[];
};

/**
 * Helpers for one flow in one channel. Pauses and waits stop the flow quietly once you leave
 * that channel or the server plugin is turned off; single clicks and requests don't wait, so they don't check.
 */
export interface TempVoiceApi {
    /** The ranges are tuned for the default 2000 ms delay and scale with the setting. */
    pause(min: number, max: number): Promise<void>;
    /** Shows an error and logs it. */
    fail(text: string): void;
    /** Writes what was done or decided into the channel's chat, only visible to the user. */
    log(text: string): void;
    openChat(): void;
    scrollToBottom(): void;
    waitForPanel(): Promise<Message | null>;
    clickButton<T>(panel: ClickTarget, customId: string, parse?: (components: Component[] | undefined, reply: ClickTarget) => T | null): Promise<T | null>;
    /** Resolves true once the bot applied the form, false after telling you it didn't. */
    submitModal(panel: Message, button: string, modalId: string, values: ModalValues, applied: () => boolean, what: string): Promise<boolean>;
    /**
     * Clicks a panel button and picks a user in whatever the bot answers with, a message or a form.
     * Resolves true once applied() holds, false after telling you it didn't work.
     */
    pickUser(panel: Message, button: string, userId: string, applied: () => boolean, what: string): Promise<boolean>;
    setStatus(status: string): Promise<void>;
    /** Resolves true once check() holds after a channel update, false after ms. */
    waitUntil(check: () => boolean, ms: number): Promise<boolean>;
}

const servers = new Map<string, TempVoiceServer>();

export function registerServer(server: TempVoiceServer) {
    servers.set(server.name, server);
}

export function unregisterServer(name: string) {
    servers.delete(name);
}

const serverFor = (guildId: string | undefined) => [...servers.values()].find(s => s.guildId() === guildId);
const presetsOf = (server: TempVoiceServer) => server.presets().map(withDefaults);
const openSettings = (server: TempVoiceServer) => openPluginModal(plugins[server.name]);

interface RawMessage {
    id: string;
    channel_id: string;
    /** On a bot's reply, the nonce of the click it answers. */
    nonce?: string;
    flags?: number;
    content?: string;
    author?: { id: string; };
    components?: Component[];
    interaction_metadata?: { interacted_message_id?: string; user?: { id: string; }; };
}

interface ModalCreate {
    id: string;
    channelId: string;
    customId: string;
    application: { id: string; };
    components: Component[];
    /** The nonce of the click that opened the form. */
    nonce?: string;
}

const { actionRow, stringSelect, textInput, userSelect, mentionableSelect, textDisplay, label } = PATTERNS.componentTypes;

const SELECT_TYPES = new Set([stringSelect, userSelect, mentionableSelect]);
// Text fields, their wrappers and plain text. Anything else (selects, uploads) we can't fill.
const FILLABLE_TYPES = new Set([actionRow, textInput, textDisplay, label]);

function canFill(list: Component[]): boolean {
    return list.every(c => FILLABLE_TYPES.has(c.type) && canFill(c.components ?? []) && (!c.component || canFill([c.component])));
}

// Fills text fields by their custom id and keeps the bot's prefilled value for any field not given.
function fillModal(list: Component[], values: ModalValues): unknown[] {
    return list.map(c => {
        if (c.type === actionRow) return { type: actionRow, components: fillModal(c.components ?? [], values) };
        if (c.type === label && c.component) return { type: label, component: fillModal([c.component], values)[0] };
        const customId = c.customId ?? c.custom_id ?? "";
        if (c.type === textInput) return { type: textInput, custom_id: customId, value: values[customId] ?? c.value ?? "" };
        if (SELECT_TYPES.has(c.type)) return { type: c.type, custom_id: customId, values: customId in values ? [values[customId]] : [] };
        return { type: c.type };
    });
}

type SubmitResult = "sent" | "failed" | "unsupported" | "timeout";

interface PendingModal {
    channelId: string;
    applicationId: string;
    /** The form's custom id, or the nonce of the click that opens it when the id isn't known. */
    modalId?: string;
    nonce?: string;
    values: ModalValues;
    pickUserId?: string;
    resolve(result: SubmitResult): void;
}

/** Sends a click, choice or form to a bot, waiting out one short rate limit. */
function postInteraction(body: Record<string, unknown>, retried = false): Promise<void> {
    return RestAPI.post({
        url: Constants.Endpoints.INTERACTIONS,
        body: { session_id: AuthenticationStore.getSessionId(), nonce: SnowflakeUtils.fromTimestamp(Date.now()), ...body }
    }).then(() => { }, async (err: { status?: number; body?: { retry_after?: number; }; }) => {
        const retryAfter = err?.status === PATTERNS.rateLimitedStatus ? err.body?.retry_after : undefined;
        if (retried || retryAfter === undefined || retryAfter * 1000 > PATTERNS.maxRateLimitWaitMs) throw err;
        logger.info(`Bot interaction rate limited, retrying in ${retryAfter}s`);
        await sleep(retryAfter * 1000 + PATTERNS.rateLimitPaddingMs);
        return postInteraction(body, true);
    });
}

interface CreateRequest {
    server: TempVoiceServer;
    preset: Preset;
    timer: ReturnType<typeof setTimeout> | undefined;
}

let pendingModal: PendingModal | null = null;
/** A channel you asked to create from a menu, until the bot moves you. */
let request: CreateRequest | null = null;
/** Your new channel while its preset is applied; joins there aren't treated as joining someone else. */
let settingUp: string | null = null;
let lastVoiceChannel: string | null = null;
/** Channels the bot said you created. Stored, so they're still yours after a restart. Used when the server's isOwner is missing or can't tell. */
const ownChannels = new Set<string>();
const ownerLookups = new Set<string>();
/**
 * Profile scans per channel, run one after another. A join flow holds its channel's queue until the server's
 * own join actions are done, so people who join meanwhile are scanned after the bot showed its IDs.
 */
const scanQueue = new Map<string, Promise<void>>();

const myVoiceChannel = () => SelectedChannelStore.getVoiceChannelId() ?? null;
const showError = (text: string) => showToast({ text, variant: "critical" });

/** Writes a line into a voice channel's chat that only you can see. EphemeralMessageLogger keeps it when that chat isn't loaded. Mentions don't ping. */
function logToChat(channelId: string, content: string) {
    if (settings.store.logToChat) sendBotMessage(channelId, { content, author: { username: PATTERNS.submenu.label } });
}

function openChat(channelId: string) {
    if (settings.store.openChat && SelectedChannelStore.getChannelId() !== channelId)
        ChannelRouter.transitionToChannel(channelId);
}

/** A voice channel in a category that has a create channel, on a registered server. */
function managedServer(id: string | null) {
    const channel = id ? ChannelStore.getChannel(id) : undefined;
    if (!channel?.isGuildVoice() || !channel.parent_id || isCreatorChannel(channel)) return null;
    const server = serverFor(channel.guild_id);
    if (!server || !getCreators(channel.guild_id).some(c => c.parent_id === channel.parent_id)) return null;
    return server;
}

function findBotMessage(server: TempVoiceServer, channelId: string, match: (m: Message) => boolean) {
    return MessageStore.getMessages(channelId)._array.findLast(m => m.author.id === server.botId() && match(m)) ?? null;
}

function fetchRecentMessages(channelId: string) {
    MessageActions.fetchMessages({ channelId, limit: PATTERNS.messageFetchLimit });
}

function waitFor<T>(check: () => T | null | undefined, events: FluxEvents[], timeout: number): Promise<T | null> {
    return new Promise(resolve => {
        const first = check();
        if (first) return resolve(first);
        const done = (value: T | null) => {
            clearTimeout(timer);
            events.forEach(e => FluxDispatcher.unsubscribe(e, listener));
            resolve(value);
        };
        const listener = () => {
            const value = check();
            if (value) done(value);
        };
        const timer = setTimeout(() => done(null), timeout);
        events.forEach(e => FluxDispatcher.subscribe(e, listener));
    });
}

/** Thrown inside a flow to stop it quietly. */
class FlowCancelled extends Error { }

function makeApi(server: TempVoiceServer, channelId: string, alive: () => boolean): TempVoiceApi {
    const serverLogger = new Logger(server.name);

    const ensureAlive = () => {
        if (servers.get(server.name) !== server || myVoiceChannel() !== channelId || !alive()) throw new FlowCancelled();
    };
    const waitAlive = async <T,>(check: () => T | null | undefined, events: FluxEvents[], ms: number) => {
        const value = await waitFor(check, events, ms);
        ensureAlive();
        return value;
    };

    const log = (text: string) => logToChat(channelId, text);
    const fail = (text: string) => {
        showError(text);
        log(`⚠️ ${text}`);
    };

    const api: TempVoiceApi = {
        fail,
        log,

        async pause(min, max) {
            await sleep((min + Math.random() * (max - min)) * settings.store.actionDelay / 2000);
            ensureAlive();
        },

        openChat: () => openChat(channelId),

        scrollToBottom() {
            if (SelectedChannelStore.getChannelId() === channelId) ComponentDispatch.dispatch(PATTERNS.events.scrollToPresent);
        },

        waitForPanel() {
            const find = () => findBotMessage(server, channelId, server.isPanel);
            if (!find()) fetchRecentMessages(channelId);
            return waitAlive(find, PATTERNS.events.panelChanged, 20_000);
        },

        // Clicks a panel button and resolves with the first bot reply to that click that the parser accepts.
        clickButton<T>(panel: ClickTarget, customId: string, parse?: (components: Component[] | undefined, reply: ClickTarget) => T | null) {
            const button = findComponent(panel.components, customId);
            const channel = ChannelStore.getChannel(panel.channel_id);
            if (!button || button.disabled || !channel) {
                serverLogger.warn(`Button ${customId} not found or disabled`);
                return Promise.resolve(null);
            }

            log(`-# Pressed ${button.label ? `"${button.label}"` : `\`${customId}\``} on the bot's message.`);
            return new Promise<T | null>(resolve => {
                const listener = ({ message }: { message: RawMessage; }) => {
                    if (!parse || message.author?.id !== server.botId() || message.interaction_metadata?.interacted_message_id !== panel.id) return;
                    const parsed = parse(message.components, message);
                    if (parsed) done(parsed);
                };
                const done = (value: T | null) => {
                    clearTimeout(timer);
                    FluxDispatcher.unsubscribe(PATTERNS.events.messageCreate, listener);
                    resolve(value);
                };
                const timer = setTimeout(() => done(null), parse ? 15_000 : 0);
                if (parse) FluxDispatcher.subscribe(PATTERNS.events.messageCreate, listener);

                executeComponent({
                    componentType: button.type,
                    messageId: panel.id,
                    messageFlags: panel.flags,
                    customId,
                    componentId: button.id,
                    applicationId: panel.applicationId ?? server.botId(),
                    channelId: channel.id,
                    guildId: channel.guild_id
                }).catch(err => {
                    serverLogger.error(`Clicking ${customId} failed`, err);
                    done(null);
                });
            });
        },

        // Clicks a panel button that opens a bot form, fills it in the background, then waits until applied() holds.
        async submitModal(panel, button, modalId, values, applied, what) {
            const found = findComponent(panel.components, button);
            if (!found || found.disabled) {
                fail(`${what} isn't available, the bot's panel has no usable button for it.`);
                return false;
            }

            let timer: ReturnType<typeof setTimeout> | undefined;
            let resolveSubmit: (result: SubmitResult) => void = () => { };
            const submitted = new Promise<SubmitResult>(resolve => {
                resolveSubmit = resolve;
                timer = setTimeout(() => resolve("timeout"), 15_000);
            });
            const mine: PendingModal = { channelId, applicationId: panel.applicationId ?? panel.author.id, modalId, values, resolve: resolveSubmit };
            pendingModal = mine;
            try {
                api.clickButton(panel, button);
                const result = await submitted;
                ensureAlive();
                if (result !== "sent") {
                    fail({
                        timeout: `${what} didn't go through. The bot never opened its form.`,
                        failed: `${what} didn't go through. Sending the form to the bot failed.`,
                        unsupported: `${what} needs a choice this plugin can't fill in, so the bot's form is shown instead.`
                    }[result]);
                    return false;
                }
            } finally {
                clearTimeout(timer);
                if (pendingModal === mine) pendingModal = null;
            }

            if (await waitAlive(() => applied() || null, PATTERNS.events.channelUpdated, 15_000)) {
                log(`-# ${what}: the bot took the form.`);
                return true;
            }
            fail(`${what} didn't go through. The bot got the form but didn't apply it.`);
            serverLogger.warn(`${what} failed`, values);
            return false;
        },

        async pickUser(panel, button, userId, applied, what) {
            const found = findComponent(panel.components, button);
            if (!found || found.disabled) {
                fail(`${what} isn't available, the bot's panel has no usable button for it.`);
                return false;
            }

            const applicationId = panel.applicationId ?? panel.author.id;
            let resolveReply: (reply: SubmitResult | RawMessage) => void = () => { };
            const replied = new Promise<SubmitResult | RawMessage>(resolve => { resolveReply = resolve; });
            const timer = setTimeout(() => resolveReply("timeout"), 15_000);
            const listener = ({ message }: { message: RawMessage; }) => {
                if (message.author?.id !== server.botId() || message.interaction_metadata?.interacted_message_id !== panel.id) return;
                if (message.interaction_metadata.user?.id !== UserStore.getCurrentUser().id || (message.nonce && message.nonce !== nonce)) return;
                if ((message.flags ?? 0) & PATTERNS.loadingFlag) return;
                // A reply with only buttons may belong to another panel click, like the Activision ID list.
                const hasButtons = [...walkComponents(message.components)].some(c => c.type === PATTERNS.componentTypes.button);
                if (findUserPicker(message.components, userId) || !hasButtons) return resolveReply(message);
                serverLogger.info(`${what}: skipped a bot reply with buttons only`, describeComponents(message.components));
            };
            // Sent with our own nonce, so a form you open yourself meanwhile isn't mistaken for this one.
            const nonce = SnowflakeUtils.fromTimestamp(Date.now());
            const mine: PendingModal = { channelId, applicationId, nonce, values: {}, pickUserId: userId, resolve: resolveReply };
            pendingModal = mine;
            PATTERNS.events.botReplied.forEach(e => FluxDispatcher.subscribe(e, listener));
            try {
                log(`-# ${what}: pressed ${found.label ? `"${found.label}"` : `\`${button}\``}, next is picking them in the bot's reply.`);
                postInteraction({
                    type: PATTERNS.componentInteraction,
                    nonce,
                    application_id: applicationId,
                    channel_id: channelId,
                    guild_id: server.guildId(),
                    message_id: panel.id,
                    message_flags: panel.flags,
                    data: { component_type: found.type, custom_id: button }
                }).catch(err => {
                    serverLogger.error(`${what}: clicking ${button} failed`, err);
                    resolveReply("failed");
                });
                const reply = await replied;
                ensureAlive();
                if (typeof reply === "string") {
                    if (reply !== "sent") {
                        fail({
                            timeout: `${what} didn't go through. The bot didn't answer with a way to pick someone.`,
                            failed: `${what} didn't go through. Sending the request to the bot failed.`,
                            unsupported: `${what} needs something this plugin can't fill in, so the bot's form is shown instead.`
                        }[reply]);
                        return false;
                    }
                } else {
                    const picker = findUserPicker(reply.components, userId);
                    if (!picker) {
                        serverLogger.warn(`${what}: no way to pick the user in the bot's reply`, describeComponents(reply.components));
                        const text = reply.content || getText(reply.components);
                        fail(`${what} didn't go through. ${text ? `The bot said: ${text.slice(0, 200)}` : "The bot's reply had no way to pick them."}`);
                        return false;
                    }
                    await api.pause(500, 900);
                    try {
                        await postInteraction({
                            type: PATTERNS.componentInteraction,
                            application_id: applicationId,
                            channel_id: channelId,
                            guild_id: server.guildId(),
                            message_id: reply.id,
                            message_flags: reply.flags,
                            data: { component_type: picker.type, custom_id: picker.customId ?? picker.custom_id, type: picker.type, values: [userId] }
                        });
                    } catch (err) {
                        serverLogger.error(`${what}: sending the choice failed`, err);
                        fail(`${what} didn't go through. Sending the choice to the bot failed.`);
                        return false;
                    }
                }
            } finally {
                clearTimeout(timer);
                PATTERNS.events.botReplied.forEach(e => FluxDispatcher.unsubscribe(e, listener));
                if (pendingModal === mine) pendingModal = null;
            }

            if (await waitAlive(() => applied() || null, PATTERNS.events.channelUpdated, 15_000)) return true;
            fail(`${what} didn't go through. The bot got the choice but didn't apply it.`);
            return false;
        },

        async waitUntil(check, ms) {
            return !!await waitAlive(() => check() || null, PATTERNS.events.channelUpdated, ms);
        },

        async setStatus(status) {
            await RestAPI.put({ url: Constants.Endpoints.UPDATE_VOICE_CHANNEL_STATUS(channelId), body: { status } })
                .then(() => log(`-# Set the channel status to "${status}".`))
                .catch(err => {
                    fail("Setting the channel status didn't go through.");
                    serverLogger.warn("Setting status failed", err);
                });
        }
    };
    return api;
}

/** Runs one flow, stopping quietly when it was cancelled and reporting anything else that went wrong. Resolves true when it was cancelled. */
async function runFlow(server: TempVoiceServer, channelId: string, flow: (api: TempVoiceApi) => Promise<void>, alive = () => true) {
    const api = makeApi(server, channelId, alive);
    try {
        await flow(api);
    } catch (err) {
        if (err instanceof FlowCancelled) return true;
        logger.error(`${server.name} failed`, err);
        api.fail("Something went wrong while handling the voice channel. Check the console for details.");
    }
    return false;
}

/** Joins the preset's create channel. The rest happens once the bot has moved you, in onCreated. */
function createChannel(server: TempVoiceServer, preset: Preset) {
    if (request) return showError("Already creating a channel.");
    if (!ChannelStore.getChannel(preset.creatorId)) return showError(`The create channel for ${presetTitle(preset)} doesn't exist anymore.`);
    if (myVoiceChannel() === preset.creatorId) return showError("You're already in that create channel. Leave it and try again.");

    request = { server, preset, timer: undefined };
    armRequestTimer();
    ChannelActions.selectVoiceChannel(preset.creatorId);
}

function armRequestTimer() {
    if (!request) return;
    clearTimeout(request.timer);
    const timer = setTimeout(() => {
        if (request?.timer !== timer) return;
        request = null;
        showError("The bot didn't move you to a new channel.");
    }, PATTERNS.createTimeoutMs);
    request.timer = timer;
}

function clearRequest() {
    if (request) clearTimeout(request.timer);
    request = null;
}

// You went from a create channel straight into a new channel: either your own new one, or you moved on yourself.
function onCreated(server: TempVoiceServer, creatorId: string, channelId: string) {
    const requested = request?.server === server && request.preset.creatorId === creatorId ? request.preset : null;
    if (requested) clearRequest();
    const preset = requested ?? (settings.store.presetOnManualCreate ? presetsOf(server).find(p => p.creatorId === creatorId) : undefined);

    settingUp = channelId;
    return runFlow(server, channelId, async api => {
        // Only the bot's "you created this channel" message proves it's yours and not one you clicked into.
        const me = UserStore.getCurrentUser().id;
        const find = () => findBotMessage(server, channelId, m => server.isCreatedNotice(m, me));
        if (!find()) fetchRecentMessages(channelId);
        const notice = await waitFor(find, PATTERNS.events.messageArrived, 20_000);
        if (myVoiceChannel() !== channelId) return;
        if (notice) {
            ownChannels.add(channelId);
            DataStore.set(PATTERNS.ownChannelsKey, [...ownChannels].slice(-PATTERNS.maxOwnChannels))
                .catch(err => logger.error("Couldn't save your own channels", err));
            api.log(preset ? `🎙️ The bot made this channel for you. Applying your preset "${presetTitle(preset)}".` : "🎙️ The bot made this channel for you. There's no preset to apply.");
            if (preset) await server.applyPreset(api, channelId, preset);
            return;
        }
        if (requested) api.fail("This isn't the channel the bot made for you, so the preset wasn't applied.");
        await joinFlow(server, api, channelId, false);
    }).finally(() => {
        if (settingUp === channelId) settingUp = null;
        enforceBans();
    });
}

function ownsChannel(server: TempVoiceServer, channel: Channel) {
    return server.isOwner?.(channel, UserStore.getCurrentUser().id) ?? ownChannels.has(channel.id);
}

let banning = false;
/** People already tried in the channel you're in, so a failed ban isn't repeated until they join again. */
const banTried = new Set<string>();
/** How often each person was tried while you're in this channel, across their rejoins. */
const banAttempts = new Map<string, number>();
/** People you just put on the auto-ban list yourself, who are banned without the delay. */
const banNow = new Set<string>();
/** People just taken off the auto-ban list, to unban if they turn out to be banned from your channel. */
const unbans = new Set<string>();
/** How often each person who got the required roles or was whitelisted was tried to unban in the channel you're in. */
const roleUnbanTries = new Map<string, number>();

/** The configured wait before a ban in milliseconds, up to one second shorter or longer. */
function randomBanDelay() {
    const { banDelay } = settings.store;
    return banDelay && Math.max(0, banDelay - 1 + Math.random() * 2) * 1000;
}

const userName = (userId: string) => UserStore.getUser(userId)?.username ?? userId;

/** What being on the auto-ban list means for someone right now. */
function autoBanNote(who: string) {
    const names = [...servers.values()].filter(s => s.banUser).map(s => GuildStore.getGuild(s.guildId())?.name ?? s.name);
    if (!settings.store.autoBan) return `${who} is on your auto-ban list, but auto-ban is turned off in the TempVoiceChannels settings.`;
    if (!names.length) return `${who} is on your auto-ban list, but no plugin that can ban on a server is enabled.`;
    return `${who} will be banned from voice channels you own while you're in them. This works on ${humanFriendlyJoin(names)}.`;
}

/** The channel you're in, if it's yours. */
function myOwnChannel() {
    const channelId = myVoiceChannel();
    const server = managedServer(channelId);
    const channel = channelId ? ChannelStore.getChannel(channelId) : undefined;
    return server && channel && ownsChannel(server, channel) ? { server, channel } : null;
}

function bannedFromMine(userId: string) {
    const own = myOwnChannel();
    return !!own?.server.unbanUser && !!own.server.isBanned?.(own.channel.id, userId);
}

/** Whether someone is whitelisted, excluded or has the roles you require. Undefined when Discord hasn't told us their roles. */
const isAllowed = (server: TempVoiceServer, userId: string) =>
    settings.store.whitelist.includes(userId) || !server.requiredRoles || checkRequirement(server.guildId(), server.requiredRoles(), userId).met;

function joinFacts(server: TempVoiceServer, userId: string, channel?: Channel): JoinFacts {
    const { autoBan, autoBans, whitelist } = settings.store;
    return { server, channel, autoBan, listed: autoBans.includes(userId), whitelisted: whitelist.includes(userId) };
}

const shouldBan = (server: TempVoiceServer, userId: string) => banReason(joinFacts(server, userId), userId).ok === false;

/** What was last logged about each person in your channel, so it's only logged again when it changes or they rejoin. */
const decisions = new Map<string, string>();
let decisionsChannel: string | null = null;

/** Logs why everyone in your channel may stay. Bans are logged when they start. */
function logDecisions(server: TempVoiceServer, channelId: string) {
    if (decisionsChannel !== channelId) decisions.clear();
    decisionsChannel = channelId;
    const me = UserStore.getCurrentUser().id;
    for (const userId of Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId))) {
        if (userId === me) continue;
        const { ok, text } = banReason(joinFacts(server, userId), userId);
        if (decisions.get(userId) === text) continue;
        decisions.set(userId, text);
        if (ok !== false) logToChat(channelId, ok ? `✅ <@${userId}> can stay. ${text}` : `❔ Can't tell yet whether <@${userId}> can stay. ${text}`);
    }
}

/** People still banned from your channel only because they were missing roles. */
function bannedForRoles({ server, channel }: { server: TempVoiceServer; channel: Channel; }) {
    return roleBansIn(channel.id).filter(id => server.isBanned?.(channel.id, id) && !settings.store.autoBans.includes(id));
}

/** The next person to unban from the channel you own and are in, or to ban from it. */
function nextBan() {
    const own = myOwnChannel();
    // Preset and leave flows use the same panel and forms, so bans wait for them.
    if (!own || settingUp === own.channel.id || hold) return null;
    const { server, channel } = own;
    for (const id of roleBansIn(channel.id)) {
        // The ban failed or you lifted it, so if you ban them yourself later, that one stays.
        if (!server.isBanned?.(channel.id, id)) forgetRoleBan(channel.id, id);
        else if (!isAllowed(server, id)) roleUnbanTries.delete(id);
    }
    const unban = [...unbans].find(bannedFromMine)
        ?? bannedForRoles(own).find(id => !roleUnbanTries.has(id) && isAllowed(server, id));
    if (unban) return { server, channelId: channel.id, userId: unban, unban: true };
    // After the bans, since a try that fails can take a while.
    const retry = bannedForRoles(own).find(id => (roleUnbanTries.get(id) ?? 0) < PATTERNS.maxBanAttempts && isAllowed(server, id));
    const next = retry ? { server, channelId: channel.id, userId: retry, unban: true } : null;
    if (!settings.store.autoBan || !server.banUser) return next;
    logDecisions(server, channel.id);
    const me = UserStore.getCurrentUser().id;
    const userId = Object.keys(VoiceStateStore.getVoiceStatesForChannel(channel.id)).find(id => id !== me && !banTried.has(id)
        && (banAttempts.get(id) ?? 0) < PATTERNS.maxBanAttempts && !server.isBanned?.(channel.id, id) && shouldBan(server, id));
    return userId ? { server, channelId: channel.id, userId, unban: false } : next;
}

/** Why a ban or unban was cancelled: you left, or `otherwise`. */
function stopReason(server: TempVoiceServer, channelId: string, otherwise: string) {
    if (servers.get(server.name) !== server) return `${server.name} was turned off.`;
    if (hold) return "You're leaving the channel.";
    return myVoiceChannel() === channelId ? otherwise : "You left the channel.";
}

/** Bans everyone on the auto-ban list or without the required roles from your channel and unbans who no longer belongs there, one at a time, without opening its chat. */
export async function enforceBans() {
    if (banning) return;
    banning = true;
    try {
        for (let next = nextBan(); next; next = nextBan()) {
            const { server, channelId, userId, unban } = next;
            if (unban) {
                const offList = unbans.delete(userId);
                if (!offList) roleUnbanTries.set(userId, (roleUnbanTries.get(userId) ?? 0) + 1);
                const whitelisted = settings.store.whitelist.includes(userId);
                const why = whitelisted ? "They're on your whitelist."
                    : offList ? "You took them off your auto-ban list."
                        : server.requiredRoles && checkRequirement(server.guildId(), server.requiredRoles(), userId).why || "You don't require any roles.";
                logToChat(channelId, `🔓 Unbanning <@${userId}>. ${why}`);
                const stopped = await runFlow(server, channelId, async api => {
                    if (!await server.unbanUser?.(api, channelId, userId)) return;
                    forgetRoleBan(channelId, userId);
                    api.log(`🔓 <@${userId}> is unbanned.`);
                    showToast({ text: `Unbanned ${userName(userId)} from your channel${offList ? "" : ", they're allowed in now"}.`, variant: "success" });
                }, () => !hold && !settings.store.autoBans.includes(userId) && (offList || !!isAllowed(server, userId)));
                if (stopped) logToChat(channelId, `✋ Stopped unbanning <@${userId}>. ${stopReason(server, channelId, "They're not allowed in anymore.")}`);
                await sleep(PATTERNS.banGapMs);
                continue;
            }
            const attempt = (banAttempts.get(userId) ?? 0) + 1;
            banTried.add(userId);
            banAttempts.set(userId, attempt);
            const forRoles = !settings.store.autoBans.includes(userId);
            const delay = banNow.delete(userId) ? 0 : randomBanDelay();
            logToChat(channelId, `🔨 Banning <@${userId}>${delay ? ` in ${(delay / 1000).toFixed(1)} seconds` : ""}, attempt ${attempt} of ${PATTERNS.maxBanAttempts}. ${banReason(joinFacts(server, userId), userId).text}`);
            const stopped = await runFlow(server, channelId, async api => {
                await sleep(delay);
                // Stops here if they're allowed in by now or you left.
                await api.pause(0, 0);
                if (server.isBanned?.(channelId, userId)) return api.log(`🔨 <@${userId}> was already banned by hand, so that ban stays.`);
                if (forRoles) {
                    // Before the ban, so it's remembered even if you leave while the bot is still applying it.
                    rememberRoleBan(channelId, userId);
                    roleUnbanTries.delete(userId);
                }
                if (await server.banUser?.(api, channelId, userId)) {
                    api.log(`🔨 <@${userId}> is banned.`);
                    showToast({ text: `Banned ${userName(userId)} from your channel${forRoles ? ", they don't have the required roles" : ""}.`, variant: "success" });
                } else if (attempt >= PATTERNS.maxBanAttempts)
                    api.fail(`Banning ${userName(userId)} failed ${attempt} times, so it won't be tried again until you rejoin a channel.`);
            }, () => !hold && settings.store.autoBan && shouldBan(server, userId));
            if (stopped) logToChat(channelId, `✋ Stopped banning <@${userId}>. ${stopReason(server, channelId, banReason(joinFacts(server, userId), userId).text)}`);
            await sleep(PATTERNS.banGapMs);
        }
    } finally {
        banning = false;
        // Whoever is left isn't banned, and shouldn't be unbanned if you ban them yourself later. While a preset or leave runs, they still wait.
        if (!hold && !settingUp) {
            unbans.clear();
            banNow.clear();
        }
        watchRoleBans();
    }
}

/** Keeps Discord telling us when someone in your channel, or banned from it for missing roles, gets or loses a role while you're in it. */
function watchRoleBans() {
    const own = myOwnChannel();
    if (!own) return watchMembers("", []);
    const present = own.server.requiredRoles?.().ids.length ? Object.keys(VoiceStateStore.getVoiceStatesForChannel(own.channel.id)) : [];
    watchMembers(own.server.guildId(), lodash.union(bannedForRoles(own), present).sort());
}

function setAutoBan(userId: string, banned: boolean) {
    const others = settings.store.autoBans.filter(id => id !== userId);
    settings.store.autoBans = banned ? [...others, userId] : others;
    if (banned) settings.store.whitelist = settings.store.whitelist.filter(id => id !== userId);
    banTried.delete(userId);
    banAttempts.delete(userId);
    decisions.delete(userId);
    if (banned) {
        unbans.delete(userId);
        banNow.add(userId);
    } else {
        unbans.add(userId);
        banNow.delete(userId);
    }
    enforceBans();
}

function setWhitelisted(userId: string, whitelisted: boolean) {
    const others = settings.store.whitelist.filter(id => id !== userId);
    settings.store.whitelist = whitelisted ? [...others, userId] : others;
    // Takes them off the auto-ban list too, and unbans them from the channel you're in.
    if (whitelisted) return setAutoBan(userId, false);
    banTried.delete(userId);
    enforceBans();
}

interface VoiceChannelSelect {
    [key: string]: unknown;
    type: FluxEvents;
    channelId?: string | null;
}

/** A leave held back while your channel is made rejoinable. Leaving again meanwhile cancels it. */
interface Hold {
    channelId: string;
    action: VoiceChannelSelect;
    cancelled: boolean;
}

let hold: Hold | null = null;
/** Leave actions that were held back and are now let through. */
const released = new WeakSet<VoiceChannelSelect>();

function releaseHold(held: Hold) {
    if (hold !== held) return;
    hold = null;
    if (held.cancelled || myVoiceChannel() !== held.channelId) return;
    released.add(held.action);
    FluxDispatcher.dispatch(held.action);
    // The hold may have eaten into the wait for the bot to move you into a channel you asked to create.
    if (request) armRequestTimer();
}

function holdLeave(action: VoiceChannelSelect) {
    if (action.type !== PATTERNS.voiceChannelSelect || !settings.store.keepRejoinable || released.has(action)) return false;
    const current = myVoiceChannel();
    if (!current || action.channelId === current) return false;
    if (hold) {
        if (hold.channelId === current) hold.cancelled = true;
        return false;
    }
    if (settingUp === current) return false;
    const server = managedServer(current);
    const channel = ChannelStore.getChannel(current);
    if (!server?.prepareLeave || !channel) return false;
    if (!ownsChannel(server, channel)) return false;
    const prepare = server.prepareLeave(channel);
    if (!prepare) return false;

    logToChat(current, "🚪 You're leaving, so the channel is opened up first to let you back in.");
    const held: Hold = { channelId: current, action, cancelled: false };
    hold = held;
    showToast({ text: "Making sure you can get back into your channel before you leave. Leave again to skip this." });
    Promise.race([
        runFlow(server, current, prepare, () => !held.cancelled).then(() => false),
        sleep(PATTERNS.leaveTimeoutMs).then(() => true)
    ]).then(timedOut => {
        if (held.cancelled) logToChat(current, "✋ You left again, so opening up the channel was skipped.");
        else if (timedOut) makeApi(server, current, () => true).fail("Getting your channel ready took too long, so you left without it.");
    }).finally(() => releaseHold(held));
    return true;
}

/** Holds back leaving your own channel until its server plugin made sure you can rejoin, then leaves as asked. */
function interceptLeave(action: VoiceChannelSelect) {
    // A throw here would block every voice channel change, so let the leave through instead.
    try {
        return holdLeave(action);
    } catch (err) {
        logger.error("Checking a voice channel leave failed", err);
        return false;
    }
}

async function joinFlow(server: TempVoiceServer, api: TempVoiceApi, channelId: string, wait: boolean) {
    if (!server.onJoinOthers && !server.profileIds?.length) return;
    if (wait) await api.pause(2000, 3000);
    const me = UserStore.getCurrentUser().id;
    const others = Object.keys(VoiceStateStore.getVoiceStatesForChannel(channelId)).filter(id => id !== me);
    if (!others.length) return;

    // The server's own join actions go first, so the profile scan can leave out IDs its bot already showed.
    // Holding the queue makes people who join meanwhile wait for that too.
    let release = () => { };
    queueScan(channelId, () => new Promise<void>(resolve => { release = resolve; }));
    try {
        if (server.onJoinOthers) await server.onJoinOthers(api, channelId, others);
    } finally {
        release();
        scanFor(server, channelId, others, true);
    }
}

function queueScan(channelId: string, task: () => Promise<void>) {
    const next = (scanQueue.get(channelId) ?? Promise.resolve()).then(task).catch(err => logger.error("Scanning profiles failed", err));
    scanQueue.set(channelId, next);
}

/** `fromJoin`: you just joined, so opening the chat to show what was found is expected. */
function scanFor(server: TempVoiceServer, channelId: string, userIds: string[], fromJoin: boolean) {
    const kinds = server.profileIds;
    if (!settings.store.scanProfiles || !kinds?.length) return;
    queueScan(channelId, () => scanProfiles(channelId, server.guildId(), userIds, kinds, {
        isActive: () => myVoiceChannel() === channelId && servers.get(server.name) === server,
        knownIds: userId => server.knownIds?.(channelId, userId) ?? [],
        // The IDs are posted in the channel's chat, so after your own join open it, or you'd never see them.
        onFound: fromJoin ? () => openChat(channelId) : undefined
    }));
}

interface VoiceStateChange {
    userId: string;
    channelId?: string | null;
    oldChannelId?: string | null;
}

// Someone else joined the channel you're in.
function onOthersJoined(voiceStates: VoiceStateChange[]) {
    const mine = myVoiceChannel();
    if (!mine) return;
    const me = UserStore.getCurrentUser().id;
    const joined = voiceStates.filter(s => s.userId !== me && s.channelId === mine && s.oldChannelId !== mine).map(s => s.userId);
    if (!joined.length) return;
    joined.forEach(id => banTried.delete(id));
    enforceBans();
    const server = managedServer(mine);
    if (server) scanFor(server, mine, joined, false);
}

// Status and create channel on their own lines. The create channel is left out when it's already the title or the menu belongs to it.
function presetSubtext(preset: Preset, withCreator: boolean) {
    const creator = withCreator && preset.name;
    if (!preset.status && !creator) return undefined;
    return <>
        {preset.status && <div>{preset.status}</div>}
        {creator && <div>{creatorLabel(preset.creatorId)}</div>}
    </>;
}

/** The menu rows for a server's presets, shared by the right-click menus and the toolbox. */
function presetItems(server: TempVoiceServer, presets: Preset[], idPrefix: string, withCreator: boolean) {
    if (!presets.length)
        return [<Menu.MenuItem key="none" id={`${idPrefix}-none`} label="No presets yet, click to add some" action={() => openSettings(server)} />];
    return presets.map(preset => (
        <Menu.MenuItem
            key={preset.id}
            id={`${idPrefix}-${preset.id}`}
            label={presetTitle(preset)}
            subtext={presetSubtext(preset, withCreator)}
            action={() => createChannel(server, preset)}
        />
    ));
}

const submenu = (items: ReactNode[]) =>
    <Menu.MenuItem key={PATTERNS.submenu.id} id={PATTERNS.submenu.id} label={PATTERNS.submenu.label}>{items}</Menu.MenuItem>;

/** Everything added to a menu goes into one TempVoiceChannels submenu, which is left out when it would be empty. */
function addSubmenu(children: Parameters<NavContextMenuPatchCallback>[0], items: ReactNode[]) {
    const shown = items.filter(isTruthy);
    if (shown.length) children.push(<Menu.MenuSeparator />, submenu(shown));
}

function createMenu(server: TempVoiceServer, presets: Preset[], withCreator: boolean) {
    const idPrefix = `vc-tempvoice-create-${server.name}`;
    return (
        <Menu.MenuItem key={idPrefix} id={idPrefix} label="Create Channel">
            {presetItems(server, presets, idPrefix, withCreator)}
        </Menu.MenuItem>
    );
}

const channelMenu: NavContextMenuPatchCallback = (children, { channel }: { channel?: Channel; }) => {
    const server = serverFor(channel?.guild_id);
    if (!channel || !server || !settings.store.channelCreateMenu) return;
    const presets = presetsOf(server).filter(p => p.creatorId === channel.id || ChannelStore.getChannel(p.creatorId)?.parent_id === channel.id);
    if (isCreatorChannel(channel) || presets.length) addSubmenu(children, [createMenu(server, presets, false)]);
};

/**
 * Right-clicking someone: copy any ID known for them. The server is the one they're in voice on, or the one the
 * menu was opened in; remembered IDs show anywhere. Reads caches only, so opening the menu stores nothing.
 */
function copyIdItem(user: User, guildId: string | undefined) {
    if (user.bot || !settings.store.copyIdMenu) return null;
    const voiceChannel = VoiceStateStore.getVoiceStateForUser(user.id)?.channelId;
    const server = serverFor(voiceChannel ? ChannelStore.getChannel(voiceChannel)?.guild_id : undefined) ?? serverFor(guildId);

    const found = new Map<string, { id: string; source: string; lastSeen?: number; }>();
    const add = (id: string, source: string, lastSeen?: number) => {
        if (!found.has(id.toLowerCase())) found.set(id.toLowerCase(), { id, source, lastSeen });
    };
    // What can be seen right now comes first, then remembered IDs that are gone from everywhere.
    server?.otherIds?.(user.id).forEach(({ id, source }) => add(id, source));
    let loading = false;
    if (server) for (const kind of server.profileIds ?? []) {
        const ids = cachedIds(user.id, server.guildId(), kind);
        if (ids) ids.forEach(id => add(id, PROFILE_SOURCE));
        else loading = true;
    }
    for (const { id, source, lastSeen } of rememberedIds(user.id)) add(id, source, lastSeen);
    if (!found.size && !loading) return null;

    const idPrefix = `vc-tempvoice-copy-id-${user.id}`;
    return (
        <Menu.MenuItem key={idPrefix} id={idPrefix} label="Copy ID">
            {[...found.values()].map(({ id, source, lastSeen }) => (
                <Menu.MenuItem
                    key={id}
                    id={`${idPrefix}-${id}`}
                    label={id}
                    // "profile, 3 days ago": only IDs that aren't visible right now carry a time.
                    subtext={lastSeen ? `${source}, ${moment(lastSeen).fromNow()}` : source}
                    action={() => copyWithToast(id, `Copied ${id}`)}
                />
            ))}
            {loading && <Menu.MenuItem id={`${idPrefix}-loading`} label="Loading profile, open the menu again in a moment" disabled />}
        </Menu.MenuItem>
    );
}

function autoBanItem(user: User) {
    const banned = settings.store.autoBans.includes(user.id);
    return (
        <Menu.MenuCheckboxItem
            key="auto-ban"
            id="vc-tempvoice-auto-ban"
            label="Auto-Ban from My Channels"
            checked={banned}
            action={() => {
                setAutoBan(user.id, !banned);
                showToast({ text: banned ? `${user.username} is off your auto-ban list.` : autoBanNote(user.username) });
            }}
        />
    );
}

function whitelistItem(user: User) {
    const whitelisted = settings.store.whitelist.includes(user.id);
    return (
        <Menu.MenuCheckboxItem
            key="whitelist"
            id="vc-tempvoice-whitelist"
            label="Whitelist for My Channels"
            checked={whitelisted}
            action={() => {
                setWhitelisted(user.id, !whitelisted);
                showToast({ text: whitelisted ? `${user.username} is off your whitelist.` : `${user.username} is never auto-banned from your channels now, even without the required roles.` });
            }}
        />
    );
}

function testJoinItem(user: User, server: TempVoiceServer) {
    const getFacts = () => {
        const own = myOwnChannel();
        return joinFacts(own?.server ?? server, user.id, own?.channel);
    };
    return <Menu.MenuItem key="test-join" id="vc-tempvoice-test-join" label="Test Join" action={() => openJoinTest(user, getFacts)} />;
}

const userMenu: NavContextMenuPatchCallback = (children, { user, guildId }: { user?: User; guildId?: string; }) => {
    if (!user || user.id === UserStore.getCurrentUser().id) return;
    const canBan = [serverFor(guildId), ...servers.values()].find(s => s?.banUser);
    addSubmenu(children, [
        copyIdItem(user, guildId),
        canBan && settings.store.autoBanMenu && autoBanItem(user),
        canBan && settings.store.whitelistMenu && whitelistItem(user),
        canBan && settings.store.testJoinMenu && testJoinItem(user, canBan)
    ]);
};

const guildMenu: NavContextMenuPatchCallback = (children, { guild }: { guild?: Guild; }) => {
    const server = serverFor(guild?.id);
    if (server && settings.store.serverCreateMenu) addSubmenu(children, [createMenu(server, presetsOf(server), true)]);
};

function serverHeading(server: TempVoiceServer) {
    const guild = GuildStore.getGuild(server.guildId());
    const owner = guild ? UserStore.getUser(guild.ownerId) : undefined;
    // Not cached yet: look it up once so the owner shows from the next time the menu opens.
    if (guild && !owner && !ownerLookups.has(guild.ownerId)) {
        ownerLookups.add(guild.ownerId);
        UserUtils.getUser(guild.ownerId).catch(() => logger.debug(`Owner of ${guild.name} not found`));
    }
    const iconUrl = guild?.icon ? IconUtils.getGuildIconURL({ id: guild.id, icon: guild.icon, size: 32 }) : undefined;

    return (
        <Menu.MenuItem
            key={`${server.name}-heading`}
            id={`vc-tempvoice-toolbox-${server.name}`}
            label={<>
                <b>{guild?.name ?? server.name}</b>
                {owner && ` by @${owner.username}`}
            </>}
            leadingAccessory={iconUrl ? { type: "image", src: iconUrl } : undefined}
            icon={PencilIcon}
            action={() => openSettings(server)}
        />
    );
}

export default definePlugin({
    name: "TempVoiceChannels",
    description: "Shared core for temp voice channel bot plugins: channel presets, joining create channels and handling bot panels. Enabled automatically by the server plugins that need it.",
    authors: [
        { name: "Bluscream", id: 467777925790564352n },
        { name: "Claude Opus 5.5", id: 0n },
        { name: "Claude Fable 5.2", id: 0n }
    ],
    dependencies: ["EphemeralMessageLogger"],
    settings,

    patches: [
        {
            find: PATTERNS.webpack.modalManagerFind,
            replacement: {
                match: PATTERNS.webpack.modalCreateHandler,
                replace: "$&if($self.interceptModal($1))return;"
            }
        }
    ],

    // One section per server: its icon and name as a heading that opens its settings, then its presets to create a channel from anywhere.
    toolboxActions() {
        const items = [...servers.values()].flatMap((server, index) => [
            ...index > 0 ? [<Menu.MenuSeparator key={`${server.name}-separator`} />] : [],
            serverHeading(server),
            ...presetItems(server, presetsOf(server), `vc-tempvoice-toolbox-${server.name}`, true)
        ]);
        const inOwnSubmenu = Object.values(plugins).filter(p => p.toolboxActions && isPluginEnabled(p.name)).length > PATTERNS.toolboxInlineMax;
        return inOwnSubmenu || !items.length ? items : [submenu(items)];
    },

    start() {
        // Without this, being in voice when the plugin starts would look like a fresh join.
        lastVoiceChannel = myVoiceChannel();
        loadRememberedIds(() => settings.store.rememberIds);
        Promise.all([DataStore.get<string[]>(PATTERNS.ownChannelsKey), loadRoleBans()])
            .then(([ids]) => {
                ids?.forEach(id => ownChannels.add(id));
                enforceBans();
            })
            .catch(err => logger.error("Couldn't load your own channels", err));
        FluxDispatcher.addInterceptor(interceptLeave);
        // Covers every way Discord learns about someone's roles.
        GuildMemberStore.addChangeListener(enforceBans);
    },

    stop() {
        const index = FluxDispatcher._interceptors.indexOf(interceptLeave);
        if (index !== -1) FluxDispatcher._interceptors.splice(index, 1);
        if (hold) {
            const held = hold;
            releaseHold(held);
            held.cancelled = true;
        }
        GuildMemberStore.removeChangeListener(enforceBans);
        watchMembers("", []);
        ownChannels.clear();
        banTried.clear();
        banAttempts.clear();
        roleUnbanTries.clear();
        unbans.clear();
        banNow.clear();
        decisions.clear();
        clearRequest();
        pendingModal?.resolve("timeout");
        pendingModal = null;
        settingUp = null;
        scanQueue.clear();
        forgetScanned();
    },

    // Fills a bot form the plugin asked for in the background instead of showing it.
    interceptModal(e: ModalCreate) {
        const pending = pendingModal;
        // Only the app whose panel button was clicked is answered, so another app's form with the same id is shown as usual.
        if (!pending || e.channelId !== pending.channelId || (pending.nonce ? e.nonce !== pending.nonce : e.customId !== pending.modalId) || e.application.id !== pending.applicationId) return false;
        let { values } = pending;
        const picker = pending.pickUserId ? findUserPicker(e.components, pending.pickUserId) : null;
        if (picker && pending.pickUserId) values = { [picker.customId ?? picker.custom_id ?? ""]: pending.pickUserId };
        if (pending.pickUserId ? !picker : !canFill(e.components)) {
            logger.warn(`Can't fill the bot's form ${e.customId}`, describeComponents(e.components));
            pending.resolve("unsupported");
            return false;
        }
        postInteraction({
            type: PATTERNS.modalSubmitInteraction,
            application_id: e.application.id,
            channel_id: e.channelId,
            guild_id: ChannelStore.getChannel(e.channelId)?.guild_id,
            data: { id: e.id, custom_id: e.customId, components: fillModal(e.components, values) }
        }).then(() => pending.resolve("sent"), err => {
            logger.error("Form submit failed", err);
            pending.resolve("failed");
        });
        return true;
    },

    contextMenus: {
        [PATTERNS.contextMenus.channel]: channelMenu,
        [PATTERNS.contextMenus.guild]: guildMenu,
        [PATTERNS.contextMenus.guildHeader]: guildMenu,
        [PATTERNS.contextMenus.user]: userMenu
    },

    commands: [
        {
            name: "voiceban",
            description: "Automatically ban someone from temp voice channels you own while you're in them.",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [{ name: "user", description: "Their user ID or a mention. They don't have to be on this server.", type: ApplicationCommandOptionType.STRING, required: true }],
            async execute(args, ctx) {
                const reply = (content: string) => { sendBotMessage(ctx.channel.id, { content }); };
                const id = findOption(args, "user", "").match(PATTERNS.userInput)?.[1];
                if (!id) return reply("That's not a user ID or mention.");
                if (id === UserStore.getCurrentUser().id) return reply("You can't ban yourself.");
                try {
                    await UserUtils.getUser(id);
                } catch (err) {
                    if (typeof err === "object" && err !== null && "status" in err && err.status === PATTERNS.notFoundStatus)
                        return reply(`Discord doesn't know a user with the ID ${id}, so nothing was added.`);
                    logger.warn("Looking up a user to auto-ban failed", err);
                    return reply("Couldn't check that user with Discord, so nothing was added. Try again in a moment.");
                }
                setAutoBan(id, true);
                reply(autoBanNote(`<@${id}>`));
            }
        },
        {
            name: "voiceunban",
            description: "Take someone off your auto-ban list and unban them from the voice channel you own and are in.",
            inputType: ApplicationCommandInputType.BUILT_IN,
            options: [{ name: "user", description: "Their user ID or a mention.", type: ApplicationCommandOptionType.STRING, required: true }],
            execute(args, ctx) {
                const id = findOption(args, "user", "").match(PATTERNS.userInput)?.[1];
                const reply = (content: string) => { sendBotMessage(ctx.channel.id, { content }); };
                if (!id) return reply("That's not a user ID or mention.");
                const listed = settings.store.autoBans.includes(id);
                const banned = bannedFromMine(id);
                setAutoBan(id, false);
                reply(`<@${id}> ${listed ? "is off your auto-ban list" : "wasn't on your auto-ban list"}${banned ? ", unbanning them from your channel now." : "."}`);
            }
        },
        {
            name: "voicebans",
            description: "Show your auto-ban list for temp voice channels.",
            inputType: ApplicationCommandInputType.BUILT_IN,
            execute(_args, ctx) {
                const { autoBans } = settings.store;
                sendBotMessage(ctx.channel.id, {
                    content: autoBans.length ? `Your auto-ban list:\n${autoBans.map(id => `<@${id}> (${id})`).join("\n")}` : "Your auto-ban list is empty."
                });
            }
        }
    ],

    flux: {
        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: VoiceStateChange[]; }) {
            const current = myVoiceChannel();
            const previous = lastVoiceChannel;
            // Not when they join: at startup everyone already there shows up as joining.
            for (const { userId, channelId } of voiceStates) if (channelId !== decisionsChannel) decisions.delete(userId);
            if (current !== decisionsChannel) decisionsChannel = null;
            if (current === previous) return onOthersJoined(voiceStates);
            lastVoiceChannel = current;
            banTried.clear();
            banAttempts.clear();
            roleUnbanTries.clear();
            unbans.clear();
            banNow.clear();
            watchRoleBans();
            if (previous) {
                forgetScanned(previous);
                scanQueue.delete(previous);
            }
            const server = managedServer(current);
            if (!server || !current || current === settingUp) return;
            const previousChannel = previous ? ChannelStore.getChannel(previous) : undefined;
            if (previous && previousChannel?.guild_id === server.guildId() && isCreatorChannel(previousChannel))
                return void onCreated(server, previous, current);
            enforceBans();
            runFlow(server, current, api => joinFlow(server, api, current, true));
        },

        // Role changes may have been missed while disconnected, so this asks for the roles again.
        CONNECTION_OPEN() {
            watchMembers("", []);
            watchRoleBans();
        },

        // A new friend may be excluded from the required roles.
        RELATIONSHIP_ADD() {
            enforceBans();
        },

        // The channel may just have been transferred to you.
        CHANNEL_UPDATES() {
            enforceBans();
        }
    }
});
