/**
 * @file context-menu-utils.ts
 * @description Shared types, sizing constants, and entry sanitization helper for the custom context menu system.
 * @architecture Consumed by `ContextMenu.tsx` and tested directly by `ContextMenu.test.ts` without DOM dependencies.
 * @agent_note Keep this module free of React component state or DOM APIs so it remains unit-testable in Bun.
 */

import type { ReactNode } from "react";

export const CONTEXT_MENU_DEFAULT_WIDTH_PX = 260;
export const CONTEXT_MENU_MAX_HEIGHT_PX = 400;

export type ContextMenuEntry =
	| {
			type?: "item";
			id: string;
			label: string;
			icon?: ReactNode;
			shortcut?: string;
			disabled?: boolean;
			checked?: boolean;
			tone?: "default" | "danger" | "accent";
			onSelect: () => void;
	  }
	| {
			type: "separator";
			id: string;
	  }
	| {
			type: "label";
			id: string;
			label: string;
	  };

/**
 * Normalizes a context menu entry list by removing empty section headers,
 * leading/trailing dividers, and consecutive duplicate dividers.
 * @param entries - Raw context menu entries to normalize.
 * @returns Sanitized array of context menu entries ready for rendering.
 */
export function sanitizeContextMenuEntries(
	entries: readonly ContextMenuEntry[],
): ContextMenuEntry[] {
	const withoutEmptyLabels: ContextMenuEntry[] = [];
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.type === "label") {
			let hasFollowingItem = false;
			for (let j = i + 1; j < entries.length; j += 1) {
				const next = entries[j];
				if (!next) continue;
				if (next.type === "label" || next.type === "separator") break;
				hasFollowingItem = true;
				break;
			}
			if (!hasFollowingItem) continue;
		}
		withoutEmptyLabels.push(entry);
	}

	const result: ContextMenuEntry[] = [];
	for (const entry of withoutEmptyLabels) {
		if (entry.type === "separator") {
			const prev = result[result.length - 1];
			if (!prev || prev.type === "separator") continue;
		}
		result.push(entry);
	}

	while (result[result.length - 1]?.type === "separator") {
		result.pop();
	}

	return result;
}
