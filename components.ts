/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { PATTERNS } from "./patterns";

// Works on both raw gateway components (custom_id) and store components (customId).
export interface Component {
    type: number;
    id?: string | number;
    customId?: string;
    custom_id?: string;
    label?: string;
    content?: string;
    value?: string;
    disabled?: boolean;
    options?: { value: string; }[];
    components?: Component[];
    component?: Component;
    accessory?: Component;
}

function isComponent(x: unknown): x is Component {
    return typeof x === "object" && x !== null && "type" in x && typeof x.type === "number";
}

/** Every component in the tree, depth first, including section accessories and label children. */
export function* walkComponents(list: unknown[] | undefined): Generator<Component> {
    for (const c of list ?? []) {
        if (!isComponent(c)) continue;
        yield c;
        yield* walkComponents([...c.components ?? [], c.component, c.accessory]);
    }
}

const types = PATTERNS.componentTypes;
/** Layout, text and buttons: everything that doesn't take a value. */
const PASSIVE_TYPES = new Set([types.actionRow, types.button, types.section, types.textDisplay, types.thumbnail, types.mediaGallery, types.file, types.separator, types.container, types.label]);

/**
 * The one field in a bot's message or form that can take this user: a user select, a list that has them, or a text
 * field for their ID. Null when there's none or more than one field, since guessing could fill in the wrong one.
 */
export function findUserPicker(list: unknown[] | undefined, userId: string) {
    const inputs = [...walkComponents(list)].filter(c => !PASSIVE_TYPES.has(c.type));
    if (inputs.length !== 1) return null;
    const [input] = inputs;
    if (input.type === types.stringSelect) return input.options?.some(o => o.value === userId) ? input : null;
    return input.type === types.userSelect || input.type === types.mentionableSelect || input.type === types.textInput ? input : null;
}

/** Types and custom IDs only, for logging a bot reply the plugin doesn't know without its text. */
export const describeComponents = (list: unknown[] | undefined) =>
    [...walkComponents(list)].map(c => `${c.type}:${c.customId ?? c.custom_id ?? ""}`).join(" ");

export function findComponent(list: unknown[] | undefined, customId: string) {
    for (const c of walkComponents(list))
        if ((c.customId ?? c.custom_id) === customId) return c;
    return null;
}

export function getText(list: unknown[] | undefined) {
    return [...walkComponents(list)].filter(c => c.type === PATTERNS.componentTypes.textDisplay && c.content).map(c => c.content).join("\n");
}
