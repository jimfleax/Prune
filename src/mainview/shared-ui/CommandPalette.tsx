import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Command } from "cmdk";
import {
	Lock,
	PanelRight,
	RefreshCw,
	Search,
	ShieldAlert,
	Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { NavTabId } from "./AppContext";
import { ALL_NAV_ITEMS, NAV_ICON_BY_ID } from "./nav-items";
import { Kbd } from "./primitives";

interface CommandPaletteProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSelectTab: (tab: NavTabId) => void;
	onRunSmartScan: () => void;
	onToggleInspector: () => void;
	onToggleJobDrawer: () => void;
	onLockPrivilege: () => void;
	onRefreshCapabilities: () => void;
	onOpenHelperSetup: () => void;
	canLockPrivilege: boolean;
	canInstallHelper: boolean;
}

export function CommandPalette(props: CommandPaletteProps) {
	const [query, setQuery] = useState("");
	const SmartScanIcon = NAV_ICON_BY_ID.overview;

	useEffect(() => {
		if (!props.open) setQuery("");
	}, [props.open]);

	const runAndClose = (fn: () => void) => {
		props.onOpenChange(false);
		fn();
	};

	return (
		<DialogPrimitive.Root open={props.open} onOpenChange={props.onOpenChange}>
			<DialogPrimitive.Portal>
				<DialogPrimitive.Overlay className="prune-window-overlay fixed inset-0 z-[var(--z-modal)] bg-[var(--surface-overlay)]" />
				<div className="pointer-events-none fixed inset-0 z-[var(--z-modal)] flex items-start justify-center px-4 pt-[18vh]">
					<DialogPrimitive.Content className="pointer-events-auto w-[92vw] max-w-lg overflow-hidden rounded-[var(--radius-sheet)] border border-[var(--border-default)] bg-[var(--surface-panel)] [box-shadow:var(--shadow-overlay)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]">
						<DialogPrimitive.Title className="sr-only">
							Command Palette
						</DialogPrimitive.Title>
						<DialogPrimitive.Description className="sr-only">
							Jump between views or run Prune commands with your keyboard.
						</DialogPrimitive.Description>
						<Command label="Prune Command Palette" className="flex flex-col">
							<div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
								<Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
								<Command.Input
									value={query}
									onValueChange={setQuery}
									placeholder="Jump to view or run action..."
									className="w-full rounded-[var(--radius-control)] bg-transparent px-1 py-0.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
								/>
								<Kbd className="shrink-0">Esc</Kbd>
							</div>

							<Command.List className="max-h-72 overflow-y-auto p-1.5 text-xs">
								<Command.Empty className="py-6 text-center text-xs text-[var(--ink-muted)]">
									No matching command.
								</Command.Empty>

								<Command.Group
									heading="Navigation"
									className="px-1.5 py-1 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]"
								>
									{ALL_NAV_ITEMS.map((item) => {
										const Icon = item.icon;
										return (
											<Command.Item
												key={item.id}
												value={`${item.commandLabel} ${item.keywords}`}
												onSelect={() =>
													runAndClose(() => props.onSelectTab(item.id))
												}
												className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
											>
												<Icon className="h-3.5 w-3.5 stroke-[1.5]" />
												<span>{item.commandLabel}</span>
											</Command.Item>
										);
									})}
								</Command.Group>

								<Command.Separator className="my-1.5 h-px bg-[var(--border-subtle)]" />

								<Command.Group
									heading="Quick Actions"
									className="px-1.5 py-1 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]"
								>
									<Command.Item
										value="run smart scan overview"
										onSelect={() => runAndClose(props.onRunSmartScan)}
										className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
									>
										<SmartScanIcon className="h-3.5 w-3.5 stroke-[1.5]" />
										<span>Run Smart System Scan (Read-Only)</span>
									</Command.Item>
									<Command.Item
										value="toggle technical inspector details logs argv"
										onSelect={() => runAndClose(props.onToggleInspector)}
										className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
									>
										<PanelRight className="h-3.5 w-3.5 stroke-[1.5]" />
										<span>Toggle Details &amp; Logs Panel</span>
									</Command.Item>
									<Command.Item
										value="toggle live job drawer background tasks"
										onSelect={() => runAndClose(props.onToggleJobDrawer)}
										className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
									>
										<Terminal className="h-3.5 w-3.5 stroke-[1.5]" />
										<span>Toggle Background Tasks Panel</span>
									</Command.Item>
									<Command.Item
										value="refresh system capabilities probe helper polkit"
										onSelect={() => runAndClose(props.onRefreshCapabilities)}
										className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
									>
										<RefreshCw className="h-3.5 w-3.5 stroke-[1.5]" />
										<span>Refresh System Info &amp; Helper Status</span>
									</Command.Item>
									{props.canInstallHelper && (
										<Command.Item
											value="install setup update privileged helper polkit /usr/lib/prune"
											onSelect={() => runAndClose(props.onOpenHelperSetup)}
											className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
										>
											<ShieldAlert className="h-3.5 w-3.5 stroke-[1.5]" />
											<span>Set Up or Update Admin Helper</span>
										</Command.Item>
									)}
									{props.canLockPrivilege && (
										<Command.Item
											value="lock privilege session polkit admin"
											onSelect={() => runAndClose(props.onLockPrivilege)}
											className="prune-row mt-0.5 flex cursor-pointer items-center gap-2.5 rounded-[var(--radius-control)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] aria-selected:bg-[var(--surface-hover)] aria-selected:text-[var(--accent-prune)]"
										>
											<Lock className="h-3.5 w-3.5 stroke-[1.5]" />
											<span>Lock Admin Access Now</span>
										</Command.Item>
									)}
								</Command.Group>
							</Command.List>
						</Command>
					</DialogPrimitive.Content>
				</div>
			</DialogPrimitive.Portal>
		</DialogPrimitive.Root>
	);
}
