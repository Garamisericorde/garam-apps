/*
 * Vencord, a Discord client mod
 * Copyright (c) 2025 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";

export async function isManagedEnabled(_event: IpcMainInvokeEvent): Promise<boolean> {
    if (process.platform !== "win32" || !process.env.LOCALAPPDATA) return true;
    const path = join(process.env.LOCALAPPDATA, "Garam", "Management", "g-presets", "state.json");
    try {
        const state = JSON.parse(await readFile(path, "utf8"));
        return state.enabled !== false;
    } catch {
        return true;
    }
}
