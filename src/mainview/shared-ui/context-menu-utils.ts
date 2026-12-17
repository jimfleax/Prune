import type { ReactNode } from "react";

export const CONTEXT_MENU_DEFAULT_WIDTH_PX = 248;
export const CONTEXT_MENU_MAX_HEIGHT_PX = 360;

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
