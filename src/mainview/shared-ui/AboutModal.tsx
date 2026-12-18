/**
 * @file AboutModal.tsx
 * @description Modal dialog displaying Prune's version, core feature highlights, and detected OS/package-manager capabilities.
 * @architecture Uses `ModalSheet` from `./primitives` and consumes `SystemCapabilities` from `#shared/schemas/system.ts` to render read-only application metadata.
 * @agent_note Keep `APP_HIGHLIGHTS` concise and user-facing; `appVersion` or `capabilities` may be empty/null during early boot.
 */

import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { ModalSheet } from "./primitives";

const APP_HIGHLIGHTS = [
	"Visual disk usage map to find large folders and files (with Btrfs subvolume support)",
	"Safe cleaner that moves items to a separate staging trash so you can restore them anytime",
	"Lightweight live monitor for CPU, memory, disk, network, temperatures, and fan speeds",
	"System and app updates with automatic restore snapshots and hardware firmware checks",
];

/** Props for the {@link AboutModal} component. */
export interface AboutModalProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	appVersion: string;
	capabilities: SystemCapabilities | null;
}

/**
 * Displays application version, feature summary, and detected system capabilities in a modal sheet.
 * @component
 * @param props - Component props controlling modal visibility and displayed metadata.
 * @returns The rendered About modal dialog.
 */
export function AboutModal({
	open,
	onOpenChange,
	appVersion,
	capabilities,
}: AboutModalProps) {
	return (
		<ModalSheet
			open={open}
			onOpenChange={onOpenChange}
			title="About Prune"
			description="Fast, safe Linux system maintenance app."
			maxWidthClass="max-w-lg"
		>
			<div className="space-y-4 text-xs select-text">
				<div className="flex items-start gap-3.5 rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3.5">
					<div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl border border-[var(--border-default)] bg-[var(--surface-panel)] p-1.5">
						<img
							src="/icons/icon-192.png"
							alt="Prune"
							className="h-full w-full rounded-lg object-contain"
						/>
					</div>
					<div className="min-w-0 flex-1">
						<div className="flex flex-wrap items-center gap-2">
							<span className="text-sm font-semibold text-[var(--ink-primary)]">
								Prune
							</span>
							{appVersion && (
								<span className="font-mono text-xs text-[var(--ink-muted)]">
									{appVersion}
								</span>
							)}
						</div>
						<p className="mt-1 leading-relaxed text-[var(--ink-muted)]">
							Manage disk space, safely clean junk files, monitor performance,
							and keep apps and hardware up to date with built-in permission
							safeguards.
						</p>
					</div>
				</div>

				<ul className="space-y-1.5 text-[var(--ink-muted)]">
					{APP_HIGHLIGHTS.map((item) => (
						<li key={item} className="flex items-start gap-2">
							<span
								className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-prune)]"
								aria-hidden="true"
							/>
							<span>{item}</span>
						</li>
					))}
				</ul>

				{capabilities && (
					<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-2 text-[var(--ink-muted)]">
						<div className="flex items-center justify-between gap-2">
							<span className="font-medium text-[var(--ink-primary)]">
								{capabilities.distroName}
							</span>
							<span className="font-mono">
								{capabilities.packageManagers.join(", ") ||
									"No software manager detected"}
							</span>
						</div>
					</div>
				)}
			</div>
		</ModalSheet>
	);
}
