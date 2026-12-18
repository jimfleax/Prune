/**
 * @file CommandPalette.tsx
 * @description Keyboard-driven command palette dialog (`Ctrl+K`) for navigating between views and triggering shell quick actions.
 * @architecture Wraps `CommandDialog` primitives from `@/components/ui/command` and reads navigation metadata from `./nav-items`.
 * @agent_note Resets search query whenever `open` transitions to `false`; `runAndClose` ensures the dialog closes before executing an action.
 */

import {
	Lock,
	PanelRight,
	RefreshCw,
	ShieldAlert,
	Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandSeparator,
} from "@/components/ui/command";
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

/**
 * Renders the searchable command palette modal for navigation and shell actions.
 * @component
 * @param props - Visibility state and action callbacks for navigation, scans, panels, and privilege controls.
 * @returns The rendered command palette dialog.
 */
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
		<CommandDialog
			open={props.open}
			onOpenChange={props.onOpenChange}
			label="Prune Command Palette"
			title="Command Palette"
			description="Jump between views or run Prune commands with your keyboard."
		>
			<CommandInput
				value={query}
				onValueChange={setQuery}
				placeholder="Jump to View or Run Action..."
				trailing={<Kbd>Esc</Kbd>}
			/>

			<CommandList>
				<CommandEmpty>No Matching Commands</CommandEmpty>

				<CommandGroup heading="Navigation">
					{ALL_NAV_ITEMS.map((item) => {
						const Icon = item.icon;
						return (
							<CommandItem
								key={item.id}
								value={`${item.commandLabel} ${item.keywords}`}
								onSelect={() => runAndClose(() => props.onSelectTab(item.id))}
							>
								<Icon />
								<span>{item.commandLabel}</span>
							</CommandItem>
						);
					})}
				</CommandGroup>

				<CommandSeparator />

				<CommandGroup heading="Quick Actions">
					<CommandItem
						value="run smart scan overview"
						onSelect={() => runAndClose(props.onRunSmartScan)}
					>
						<SmartScanIcon />
						<span>Run Smart System Scan (Read-Only)</span>
					</CommandItem>
					<CommandItem
						value="toggle technical inspector details logs argv"
						onSelect={() => runAndClose(props.onToggleInspector)}
					>
						<PanelRight />
						<span>Toggle Details &amp; Logs Panel</span>
					</CommandItem>
					<CommandItem
						value="toggle live job drawer background tasks"
						onSelect={() => runAndClose(props.onToggleJobDrawer)}
					>
						<Terminal />
						<span>Toggle Background Tasks Panel</span>
					</CommandItem>
					<CommandItem
						value="refresh system capabilities probe helper polkit"
						onSelect={() => runAndClose(props.onRefreshCapabilities)}
					>
						<RefreshCw />
						<span>Refresh System Info &amp; Helper Status</span>
					</CommandItem>
					{props.canInstallHelper && (
						<CommandItem
							value="install setup update privileged helper polkit /usr/lib/prune"
							onSelect={() => runAndClose(props.onOpenHelperSetup)}
						>
							<ShieldAlert />
							<span>Set Up or Update Admin Helper</span>
						</CommandItem>
					)}
					{props.canLockPrivilege && (
						<CommandItem
							value="lock privilege session polkit admin"
							onSelect={() => runAndClose(props.onLockPrivilege)}
						>
							<Lock />
							<span>Lock Admin Access Now</span>
						</CommandItem>
					)}
				</CommandGroup>
			</CommandList>
		</CommandDialog>
	);
}
