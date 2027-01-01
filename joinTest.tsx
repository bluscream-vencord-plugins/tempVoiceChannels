/*
 * Vencord, a Discord client mod
 * Copyright (c) 2027 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import ErrorBoundary from "@components/ErrorBoundary";
import { Flex } from "@components/Flex";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import type { Channel, RenderModalProps, User } from "@vencord/discord-types";
import { findByCodeLazy } from "@webpack";
import { ChannelStore, FluxDispatcher, GuildMemberStore, GuildRoleStore, GuildStore, lodash, Modal, openModal, PermissionsBits, RelationshipStore, UserStore, useStateFromStores, VoiceStateStore } from "@webpack/common";

import type { TempVoiceServer } from ".";
import { PATTERNS } from "./patterns";
import { checkRequirement, roleBansIn } from "./requiredRoles";

// PermissionStore only knows your own permissions.
const computePermissions: (options: { user: string; context: Channel; }) => bigint = findByCodeLazy(...PATTERNS.webpack.computePermissions);

/** What the test needs to know besides Discord's own data. */
export interface JoinFacts {
    server: TempVoiceServer;
    /** The channel you own and are in, if any. */
    channel?: Channel;
    autoBan: boolean;
    listed: boolean;
    whitelisted: boolean;
}

interface Reason {
    /** Undefined when it can't be told. */
    ok: boolean | undefined;
    text: string;
}

/** Whether Discord and the bot let someone into the channel itself. */
function channelReasons({ server, channel }: JoinFacts, userId: string): Reason[] {
    if (!channel) return [{ ok: undefined, text: "You're not in a channel you own, so this can't tell whether it's private, full or they're banned from it." }];
    const present = VoiceStateStore.getVoiceStatesForChannel(channel.id);
    if (userId in present) return [{ ok: true, text: "They're in your channel right now." }];
    if (server.isBanned?.(channel.id, userId))
        return [{ ok: false, text: `They're banned from your channel${roleBansIn(channel.id).includes(userId) ? " for missing roles" : ""}.` }];
    if (!GuildMemberStore.getMember(channel.guild_id, userId))
        return [{ ok: undefined, text: "Discord hasn't said whether they're on this server." }];

    const permissions = computePermissions({ user: userId, context: channel });
    const can = (permission: bigint) => (permissions & permission) !== 0n;
    const reasons: Reason[] = [can(PermissionsBits.VIEW_CHANNEL) && can(PermissionsBits.CONNECT)
        ? { ok: true, text: "Your channel is open to them." }
        : { ok: false, text: "Your channel is private or closed to their roles." }];
    const people = Object.keys(present).length;
    if (channel.userLimit > 0 && people >= channel.userLimit) reasons.push(can(PermissionsBits.MOVE_MEMBERS)
        ? { ok: true, text: `Your channel is full (${people} of ${channel.userLimit}), but they're allowed to join full channels.` }
        : { ok: false, text: `Your channel is full (${people} of ${channel.userLimit}).` });
    return reasons;
}

/** Whether the plugin would ban them once they're in. */
export function banReason({ server, autoBan, listed, whitelisted }: JoinFacts, userId: string): Reason {
    if (!autoBan) return { ok: true, text: "Auto-ban is turned off, so nobody gets banned." };
    if (!server.banUser) return { ok: true, text: "This server's plugin can't ban, so nobody gets banned here." };
    if (listed) return { ok: false, text: "They're on your auto-ban list." };
    if (whitelisted) return { ok: true, text: "They're on your whitelist." };
    if (UserStore.getUser(userId)?.bot) return { ok: true, text: "They're a bot, and bots don't need the roles you require." };
    if (!server.requiredRoles) return { ok: true, text: "They're not on your auto-ban list." };
    const { met, why } = checkRequirement(server.guildId(), server.requiredRoles(), userId);
    return { ok: met, text: why };
}

export function testJoin(facts: JoinFacts, user: User) {
    const channel = channelReasons(facts, user.id);
    const ban = banReason(facts, user.id);
    const reasons = [...channel, ban];
    let verdict = `Yes, ${user.username} can join.`;
    if (channel.some(r => r.ok === false)) verdict = `No, ${user.username} can't join.`;
    else if (ban.ok === false) verdict = `No, ${user.username} would be banned after joining.`;
    else if (!facts.channel && ban.ok) verdict = `${user.username} wouldn't be auto-banned.`;
    else if (reasons.some(r => r.ok === undefined)) verdict = `Can't tell whether ${user.username} can join.`;
    return { verdict, reasons };
}

const icon = (ok: boolean | undefined) => ok === undefined ? "❔" : ok ? "✅" : "❌";

interface JoinTestProps {
    user: User;
    getFacts(): JoinFacts;
    modalProps: RenderModalProps;
}

const JoinTestModal = ErrorBoundary.wrap(({ user, getFacts, modalProps }: JoinTestProps) => {
    // Updates by itself, for example once Discord sends their current roles.
    const { verdict, reasons, where } = useStateFromStores(
        [ChannelStore, GuildMemberStore, GuildRoleStore, GuildStore, RelationshipStore, VoiceStateStore],
        () => {
            const facts = getFacts();
            return { ...testJoin(facts, user), where: facts.channel?.name ?? GuildStore.getGuild(facts.server.guildId())?.name };
        }, [], lodash.isEqual);

    return (
        <Modal {...modalProps} size="sm" title="Test Join" subtitle={where}>
            <Flex flexDirection="column" gap="0.5em">
                <Heading>{verdict}</Heading>
                {reasons.map(({ ok, text }) => <Paragraph key={text} size="md">{icon(ok)} {text}</Paragraph>)}
            </Flex>
        </Modal>
    );
}, { noop: true });

/** Shows whether someone can join your channel and why. Only looks things up, nothing is clicked or sent to the bot. */
export function openJoinTest(user: User, getFacts: () => JoinFacts) {
    FluxDispatcher.dispatch({ type: PATTERNS.events.requestMembers, guildIds: [getFacts().server.guildId()], userIds: [user.id] });
    openModal(modalProps => <JoinTestModal user={user} getFacts={getFacts} modalProps={modalProps} />);
}
