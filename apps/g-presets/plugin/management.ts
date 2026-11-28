/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { PluginNative } from "@utils/types";
import { useEffect, useState } from "@webpack/common";

const native = VencordNative.pluginHelpers.ProfilePresets as PluginNative<typeof import("./native")>;
let enabled = false;
const listeners = new Set<() => void>();

export function isManagedEnabled() {
    return enabled;
}

export function requireManagedEnabled() {
    if (!enabled) throw new Error("This installation has been disabled by your administrator.");
}

export async function refreshManagement() {
    const next = await native.isManagedEnabled();
    if (next === enabled) return;
    enabled = next;
    for (const listener of listeners) listener();
}

export function useManagementEnabled() {
    const [current, setCurrent] = useState(enabled);
    useEffect(() => {
        const update = () => setCurrent(enabled);
        listeners.add(update);
        update();
        return () => { listeners.delete(update); };
    }, []);
    return current;
}
