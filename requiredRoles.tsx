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
import { FluxDispatcher, GuildMemberStore, GuildRoleStore, lodash, SearchableSelect, useState, useStateFromStores } from "@webpack/common";

import { PATTERNS } from "./patterns";

const logger = new Logger("TempVoiceChannels");

/** Roles people need in your channels on one server. */
export interface RequiredRoles {
    ids: string[];
    /** One of the roles is enough, instead of all of them. */
    any: boolean;
}

/** Whether someone has the roles you require. Undefined when Discord hasn't told us their roles. */
export function hasRequiredRoles(guildId: string, { ids, any }: RequiredRoles, userId: string) {
    // Nobody can have a role that was deleted from the server, so it doesn't count.
    const needed = ids.filter(id => GuildRoleStore.getRole(guildId, id));
    if (!needed.length) return true;
    const roles = GuildMemberStore.getMember(guildId, userId)?.roles;
    if (!roles) return undefined;
    const has = (id: string) => roles.includes(id);
    return any ? needed.some(has) : needed.every(has);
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
        const { ids, any } = useRoles();
        const saved = { ids: [...ids], any };
        // Saved with a button, so nobody gets banned halfway through picking roles.
        const [draft, setDraft] = useState<RequiredRoles>(saved);
        const options = useStateFromStores([GuildRoleStore], () => GuildRoleStore.getSortedRoles(guildId())
            .filter(role => role.id !== guildId() && !role.tags?.bot_id)
            .map(role => ({ label: role.name, value: role.id })), [], lodash.isEqual);

        return (
            <section>
                <Heading>Required Roles</Heading>
                <Flex flexDirection="column" gap="0.5em">
                    <Paragraph>
                        People without these roles, friends included, are banned from voice channels you own while you're in them. They're
                        unbanned once they get the roles. Bots are left alone. Needs auto-ban turned on in the TempVoiceChannels settings.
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
            description: "Roles people need in your channels.",
            default: { ids: [], any: false } as RequiredRoles
        }
    };
}
