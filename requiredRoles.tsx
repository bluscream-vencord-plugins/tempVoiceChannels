/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import * as DataStore from "@api/DataStore";
import { Button } from "@components/Button";
import { Flex } from "@components/Flex";
import { FormSwitch } from "@components/FormSwitch";
import { Heading } from "@components/Heading";
import { Paragraph } from "@components/Paragraph";
import { Logger } from "@utils/Logger";
import { OptionType } from "@utils/types";
import { ChannelStore, FluxDispatcher, GuildMemberStore, GuildRoleStore, GuildStore, lodash, PermissionsBits, RelationshipStore, SearchableSelect, useState, useStateFromStores } from "@webpack/common";

import { PATTERNS } from "./patterns";

const logger = new Logger("TempVoiceChannels");

/** Roles people need in your channels on one server. */
export interface RequiredRoles {
    ids: string[];
    /** One of the roles is enough, instead of all of them. */
    any: boolean;
    /** Having one of these roles excludes someone from the requirement. */
    excludedRoles: string[];
    excludeFriends: boolean;
    excludeModerators: boolean;
    excludeDms: boolean;
    excludeBoosters: boolean;
}

const DEFAULTS: RequiredRoles = {
    ids: [],
    any: false,
    excludedRoles: [],
    excludeFriends: true,
    excludeModerators: true,
    excludeDms: false,
    excludeBoosters: false
};

const EXCLUSIONS = [
    { key: "excludeFriends", title: "Exclude friends" },
    { key: "excludeModerators", title: "Exclude moderators", description: "The server's owner and anyone who can manage roles or messages, or time out, move, kick or ban people." },
    { key: "excludeDms", title: "Exclude people you have a DM with" },
    { key: "excludeBoosters", title: "Exclude server boosters" }
] as const;

function canModerate(guildId: string, userId: string, roles: string[]) {
    const { ADMINISTRATOR, MANAGE_ROLES, MANAGE_MESSAGES, MODERATE_MEMBERS, MOVE_MEMBERS, KICK_MEMBERS, BAN_MEMBERS } = PermissionsBits;
    const moderation = ADMINISTRATOR | MANAGE_ROLES | MANAGE_MESSAGES | MODERATE_MEMBERS | MOVE_MEMBERS | KICK_MEMBERS | BAN_MEMBERS;
    return GuildStore.getGuild(guildId)?.ownerId === userId
        || GuildRoleStore.getManyRoles(guildId, roles).some(role => (role.permissions & moderation) !== 0n);
}

/** Whether someone has the roles you require or is excluded from that, and why. `met` is undefined when Discord hasn't told us their roles. */
export function checkRequirement(guildId: string, required: RequiredRoles, userId: string): { met: boolean | undefined; why: string; } {
    const { ids, any, excludedRoles } = required;
    // Nobody can have a role that was deleted from the server, so it doesn't count.
    const needed = ids.filter(id => GuildRoleStore.getRole(guildId, id));
    if (!needed.length) return { met: true, why: "You don't require any roles." };
    if (required.excludeFriends && RelationshipStore.isFriend(userId)) return { met: true, why: "They're your friend, and friends are excluded from the required roles." };
    if (required.excludeDms && ChannelStore.getDMFromUserId(userId)) return { met: true, why: "You have a DM with them, which excludes them from the required roles." };
    const member = GuildMemberStore.getMember(guildId, userId);
    if (!member) return { met: undefined, why: "Discord hasn't said which roles they have. They may not be on the server." };
    const { roles } = member;
    const names = (ids: string[]) => ids.map(id => GuildRoleStore.getRole(guildId, id)?.name ?? id).join(", ");
    const excluded = excludedRoles.filter(id => roles.includes(id));
    if (excluded.length) return { met: true, why: `Their roles exclude them from the required ones: ${names(excluded)}.` };
    if (required.excludeBoosters && member.premiumSince) return { met: true, why: "They boost the server, and boosters are excluded from the required roles." };
    if (required.excludeModerators && canModerate(guildId, userId, roles)) return { met: true, why: "They're a moderator, and moderators are excluded from the required roles." };

    const held = needed.filter(id => roles.includes(id));
    const missing = lodash.difference(needed, held);
    if (any ? held.length : !missing.length) return { met: true, why: `They have the roles you require: ${names(held)}.` };
    return { met: false, why: any ? `They have none of the roles you require: ${names(missing)}.` : `They're missing roles you require: ${names(missing)}.` };
}

/** People banned for missing roles, by channel. Stored, so they can still be unbanned after a restart. */
const roleBans = new Map<string, string[]>();

const save = () => DataStore.set(PATTERNS.roleBansKey, roleBans).catch(err => logger.error("Couldn't save who was banned for missing roles", err));

export async function loadRoleBans() {
    try {
        const stored = await DataStore.get<typeof roleBans>(PATTERNS.roleBansKey);
        for (const [channelId, userIds] of stored ?? []) roleBans.set(channelId, lodash.union(userIds, roleBans.get(channelId)));
    } catch (err) {
        logger.error("Couldn't load who was banned for missing roles", err);
    }
}

export const roleBansIn = (channelId: string) => roleBans.get(channelId) ?? [];

export function rememberRoleBan(channelId: string, userId: string) {
    const userIds = lodash.union(roleBans.get(channelId), [userId]);
    // Set again at the end, so the channels dropped first are the ones not used for longest.
    roleBans.delete(channelId);
    roleBans.set(channelId, userIds);
    for (const id of [...roleBans.keys()].slice(0, -PATTERNS.maxOwnChannels)) roleBans.delete(id);
    save();
}

export function forgetRoleBan(channelId: string, userId: string) {
    roleBans.set(channelId, roleBansIn(channelId).filter(id => id !== userId));
    save();
}

let watched: { guildId: string; userIds: string[]; } | null = null;

/**
 * Has Discord send role changes of exactly these people, the way it does for an open profile. Without it, changes of
 * someone who isn't in voice or on screen never arrive. Their current roles are asked for once, in case they changed earlier.
 */
export function watchMembers(guildId: string, userIds: string[]) {
    const next = userIds.length ? { guildId, userIds } : null;
    if (lodash.isEqual(watched, next)) return;
    const previous = watched;
    watched = next;
    if (previous) FluxDispatcher.dispatch({ type: PATTERNS.events.unwatchMembers, ...previous });
    if (!next) return;
    FluxDispatcher.dispatch({ type: PATTERNS.events.watchMembers, ...next });
    const added = previous?.guildId === guildId ? lodash.difference(userIds, previous.userIds) : userIds;
    if (added.length) FluxDispatcher.dispatch({ type: PATTERNS.events.requestMembers, guildIds: [guildId], userIds: added });
}

interface EditorOptions {
    guildId(): string;
    useRoles(): RequiredRoles;
    saveRoles(roles: RequiredRoles): void;
}

/** The role settings for a server whose plugin can ban and unban. Spread into definePluginSettings. */
export function requiredRolesSettings({ guildId, useRoles, saveRoles }: EditorOptions) {
    function RequiredRolesEditor() {
        const saved = lodash.cloneDeep(useRoles());
        // Saved with a button, so nobody gets banned halfway through picking roles.
        const [draft, setDraft] = useState(saved);
        const options = useStateFromStores([GuildRoleStore], () => GuildRoleStore.getSortedRoles(guildId())
            .filter(role => role.id !== guildId() && !role.tags?.bot_id)
            .map(role => ({ label: role.name, value: role.id })), [], lodash.isEqual);

        return (
            <section>
                <Heading>Required Roles</Heading>
                <Flex flexDirection="column" gap="0.5em">
                    <Paragraph>
                        People without these roles are banned from voice channels you own while you're in them, and unbanned once they get
                        the roles. Bots and people on your whitelist are left alone. Needs auto-ban turned on in the TempVoiceChannels settings.
                    </Paragraph>
                    <SearchableSelect
                        placeholder="No roles required"
                        options={options}
                        value={draft.ids}
                        onChange={(ids: string[]) => setDraft({ ...draft, ids })}
                        closeOnSelect={false}
                        multi
                        clearable
                    />
                    <FormSwitch
                        title="One of these roles is enough"
                        description="Otherwise people need all of them."
                        value={draft.any}
                        onChange={any => setDraft({ ...draft, any })}
                        hideBorder
                    />
                    <Heading tag="h5">Exclusions</Heading>
                    <Paragraph>These people don't need the roles. Your auto-ban list still applies to them.</Paragraph>
                    <SearchableSelect
                        placeholder="No excluded roles"
                        options={options}
                        value={draft.excludedRoles}
                        onChange={(excludedRoles: string[]) => setDraft({ ...draft, excludedRoles })}
                        closeOnSelect={false}
                        multi
                        clearable
                    />
                    {EXCLUSIONS.map(({ key, ...text }) => (
                        <FormSwitch key={key} {...text} value={draft[key]} onChange={value => setDraft({ ...draft, [key]: value })} hideBorder />
                    ))}
                    <Button disabled={lodash.isEqual(draft, saved)} onClick={() => saveRoles(draft)}>Save Required Roles</Button>
                </Flex>
            </section>
        );
    }

    return {
        requiredRolesEditor: {
            type: OptionType.COMPONENT as const,
            component: RequiredRolesEditor
        },
        requiredRoles: {
            type: OptionType.CUSTOM as const,
            description: "Roles people need in your channels, and who is excluded.",
            default: DEFAULTS
        }
    };
}
