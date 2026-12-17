import {
	AlertTriangle,
	BatteryCharging,
	Copy,
	Info,
	Lock,
	RefreshCw,
	ShieldCheck,
	Terminal,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { resolveApplyErrorOutcome } from "#mainview/shared-ui/error-handling.ts";
import type {
	FirmwareAndDriverReport,
	FirmwareUpdateItem,
} from "#shared/schemas/firmware.ts";
import { rpc, subscribeJobUpdates } from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatTimestamp } from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Badge,
	Button,
	KiboCodeBlock,
	ModalSheet,
	PanelCard,
	StatusIndicator,
} from "../../shared-ui/primitives";

export function FirmwareDriversPanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const [report, setReport] = useState<FirmwareAndDriverReport | null>(null);
	const [selectedFw, setSelectedFw] = useState<FirmwareUpdateItem | null>(null);
	const [applying, setApplying] = useState(false);

	const loadReport = useCallback(async () => {
		const res = await rpc.request.getFirmwareReport();
		if (res.ok) setReport(res.data);
	}, []);

	useEffect(() => {
		void loadReport();
		return subscribeJobUpdates((job) => {
			if (job.domain === "firmware-drivers" && job.status === "succeeded") {
				void loadReport();
			}
		});
	}, [loadReport]);

	const probing = shell.jobs.some(
		(j) =>
			j.kind === "firmware_check" &&
			(j.status === "running" || j.status === "queued"),
	);

	const triggerCheck = (refreshLvfs = false) => {
		void rpc.request.startFirmwareCheck({ refreshLvfs }).then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	};

	const handleConfirmApply = async () => {
		if (!selectedFw || applying) return;
		setApplying(true);
		try {
			const res = await rpc.request.startFirmwareApply({
				deviceIds: [selectedFw.deviceId],
				expectedVersions: { [selectedFw.deviceId]: selectedFw.newVersion },
				previewDigest: report?.previewDigest,
			});
			if (res.ok) {
				setSelectedFw(null);
				return;
			}
			const outcome = resolveApplyErrorOutcome(res.error);
			if (outcome.kind === "preview-drifted") {
				setSelectedFw(null);
				shell.pushAlert({
					tone: "warn",
					title: "Firmware List Changed, Refreshing",
					message:
						"Pending firmware updates changed since your last check. Refreshing the list.",
				});
				triggerCheck(false);
				return;
			}
			shell.reportRpcError(
				outcome.kind === "report" ||
					outcome.kind === "low-space-snapshot-fallback"
					? outcome.error
					: res.error,
			);
		} finally {
			setApplying(false);
		}
	};

	const FirmwareIcon = NAV_ICON_BY_ID["firmware-drivers"];
	const UpdatesIcon = NAV_ICON_BY_ID.updates;

	const copyText = (text: string) => {
		void navigator.clipboard?.writeText(text).catch(() => {});
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: firmware and drivers page exposes check and package update context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "fw-page-check-installed",
							label: probing ? "Checking Firmware..." : "Check Installed",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: probing,
							onSelect: () => triggerCheck(false),
						},
						{
							id: "fw-page-check-lvfs",
							label: "Check Online (LVFS)",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled:
								probing || !shell.networkOnline || !report?.fwupdAvailable,
							onSelect: () => triggerCheck(true),
						},
						{ type: "separator", id: "fw-page-sep" },
						{
							id: "fw-page-updates",
							label: "Check Package Updates",
							icon: <UpdatesIcon className="h-3.5 w-3.5" />,
							onSelect: () => shell.navigate("updates"),
						},
					],
					{ ariaLabel: "Firmware and Drivers page menu", includeGlobal: true },
				)
			}
			className="space-y-4"
		>
			{/* Top Firmware Section */}
			<PanelCard scanning={probing} className="space-y-4">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div className="space-y-1">
						<div className="flex flex-wrap items-center gap-2">
							<FirmwareIcon className="h-4 w-4 text-[var(--accent-prune)] stroke-[1.5]" />
							<h1 className="text-sm font-semibold text-[var(--ink-primary)]">
								Device Firmware Updates
							</h1>
							{report &&
								(report.acPowerOnline ? (
									<StatusIndicator tone="ok" icon={<BatteryCharging />}>
										Plugged In (AC Power)
									</StatusIndicator>
								) : (
									<Badge tone="danger">
										<BatteryCharging className="h-3 w-3" />
										Plug In Power Adapter
									</Badge>
								))}
						</div>
						<p className="text-xs text-[var(--ink-muted)]">
							Installing firmware always asks for your password separately and
							cannot be interrupted once started. Last checked:{" "}
							{formatTimestamp(report?.lastRefreshedAt)}.
						</p>
					</div>

					<div className="flex items-center gap-2">
						<Button
							size="sm"
							variant="secondary"
							disabled={probing}
							onClick={() => triggerCheck(false)}
						>
							<RefreshCw className="h-3.5 w-3.5" />
							Check Installed
						</Button>
						<Button
							size="sm"
							variant="primary"
							disabled={
								probing || !shell.networkOnline || !report?.fwupdAvailable
							}
							onClick={() => triggerCheck(true)}
						>
							<RefreshCw className="h-3.5 w-3.5" />
							Check Online (LVFS)
						</Button>
					</div>
				</div>

				{!report ? (
					<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-6 text-center text-xs text-[var(--ink-muted)]">
						Click <strong>Check Installed</strong> to see your hardware firmware
						status and active device drivers.
					</div>
				) : report.firmwareUpdates.length === 0 ? (
					<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-4 text-xs text-[var(--ink-muted)]">
						{report.fwupdAvailable
							? "All supported hardware firmware is up to date."
							: "Firmware updater (fwupdmgr) is not installed on this system."}
					</div>
				) : (
					<div className="space-y-2.5">
						{report.firmwareUpdates.map((fw) => (
							// biome-ignore lint/a11y/noStaticElementInteractions: firmware update card exposes inspect/install/copy menu
							<div
								key={`${fw.deviceId}:${fw.newVersion}`}
								onContextMenu={(e) =>
									openContextMenu(
										e,
										[
											{
												id: `fw-item-inspect-${fw.deviceId}`,
												label: "Inspect Firmware Details",
												icon: <Info className="h-3.5 w-3.5" />,
												onSelect: () =>
													shell.inspectTarget({
														title: fw.deviceName,
														subtitle: `${fw.vendor}: ${fw.currentVersion} -> ${fw.newVersion}`,
														inspector: {
															paths: [fw.deviceId],
															argv: ["fwupdmgr", "update", fw.deviceId, "-y"],
															accountingBasis: "repo-reported",
															timestamp: report.lastRefreshedAt ?? Date.now(),
															notes: fw.releaseSummary,
														},
													}),
											},
											{
												id: `fw-item-install-${fw.deviceId}`,
												label: report.acPowerOnline
													? "Install Firmware Update"
													: "Install Update (Plug in AC Power)",
												icon: <Lock className="h-3.5 w-3.5" />,
												tone: "accent",
												disabled: !report.acPowerOnline,
												onSelect: () => setSelectedFw(fw),
											},
											{ type: "separator", id: `fw-item-sep-${fw.deviceId}` },
											{
												id: `fw-item-copy-id-${fw.deviceId}`,
												label: "Copy Device ID & Version",
												icon: <Copy className="h-3.5 w-3.5" />,
												onSelect: () =>
													copyText(
														`${fw.deviceName} (${fw.deviceId}): ${fw.currentVersion} -> ${fw.newVersion}`,
													),
											},
											{
												id: `fw-item-copy-cmd-${fw.deviceId}`,
												label: "Copy fwupdmgr Command",
												icon: <Terminal className="h-3.5 w-3.5" />,
												onSelect: () =>
													copyText(`fwupdmgr update ${fw.deviceId} -y`),
											},
										],
										{ ariaLabel: `${fw.deviceName} firmware actions` },
									)
								}
								className="prune-row flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-xs"
							>
								<button
									type="button"
									onClick={() =>
										shell.inspectTarget({
											title: fw.deviceName,
											subtitle: `${fw.vendor}: ${fw.currentVersion} -> ${fw.newVersion}`,
											inspector: {
												paths: [fw.deviceId],
												argv: ["fwupdmgr", "update", fw.deviceId, "-y"],
												accountingBasis: "repo-reported",
												timestamp: report.lastRefreshedAt ?? Date.now(),
												notes: fw.releaseSummary,
											},
										})
									}
									className="min-w-0 flex-1 text-left cursor-pointer"
								>
									<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
										<span className="font-semibold text-[var(--ink-primary)]">
											{fw.deviceName}
										</span>
										<span className="text-xs text-[var(--ink-muted)]">
											{fw.vendor}
										</span>
										{fw.requiresReboot && (
											<StatusIndicator tone="warn" icon={<AlertTriangle />}>
												Restart Required
											</StatusIndicator>
										)}
									</div>
									<div className="mt-1 font-mono text-xs text-[var(--ink-muted)]">
										{fw.currentVersion} → {fw.newVersion}
									</div>
									{fw.releaseSummary && (
										<p className="mt-1 text-xs text-[var(--ink-muted)]">
											{fw.releaseSummary}
										</p>
									)}
								</button>

								<Button
									size="sm"
									variant="primary"
									disabled={!report.acPowerOnline}
									onClick={() => setSelectedFw(fw)}
								>
									<Lock className="h-3 w-3" />
									Install Update
								</Button>
							</div>
						))}
					</div>
				)}
			</PanelCard>

			{/* Bottom Read-Only Kernel Drivers Inventory */}
			<PanelCard className="space-y-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="flex flex-wrap items-center gap-3">
						<h2 className="text-sm font-semibold text-[var(--ink-primary)]">
							Hardware Drivers (View Only)
						</h2>
						{report && (
							<>
								<span className="font-mono text-xs text-[var(--ink-muted)] select-text">
									Kernel {report.kernelVersion}
								</span>
								<StatusIndicator
									tone={
										report.secureBootEnabled === true
											? "ok"
											: report.secureBootEnabled === false
												? "warn"
												: "neutral"
									}
								>
									Secure Boot:{" "}
									{report.secureBootEnabled === null
										? "Unknown"
										: report.secureBootEnabled
											? "Enabled"
											: "Disabled"}
								</StatusIndicator>
							</>
						)}
					</div>

					<Button
						size="sm"
						variant="outline"
						onClick={() => shell.navigate("updates")}
					>
						Check Package Updates
					</Button>
				</div>

				<div className="max-h-72 overflow-y-auto">
					{(report?.drivers ?? []).length === 0 ? (
						<p className="py-4 text-center text-xs text-[var(--ink-muted)]">
							{report
								? "No PCI hardware drivers detected."
								: "Click Check Installed above to view active hardware drivers."}
						</p>
					) : (
						<table className="w-full text-left text-xs">
							<thead className="sticky top-0 bg-[var(--surface-panel)]">
								<tr className="prune-row border-b border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
									<th className="py-1.5 pr-3">Category</th>
									<th className="py-1.5 pr-3">Hardware Device</th>
									<th className="py-1.5">Active Driver</th>
								</tr>
							</thead>
							<tbody>
								{(report?.drivers ?? []).map((d) => (
									<tr
										key={`${d.category}-${d.device}-${d.kernelDriver}`}
										onContextMenu={(e) =>
											openContextMenu(
												e,
												[
													{
														id: `drv-inspect-${d.device}`,
														label: "Inspect Driver Details",
														icon: <Info className="h-3.5 w-3.5" />,
														onSelect: () =>
															shell.inspectTarget({
																title: d.device,
																subtitle: `${d.category.toUpperCase()} · Driver: ${d.kernelDriver}`,
																inspector: {
																	paths: [d.kernelDriver],
																	timestamp:
																		report?.lastRefreshedAt ?? Date.now(),
																},
															}),
													},
													{
														id: `drv-copy-both-${d.device}`,
														label: "Copy Device & Driver",
														icon: <Copy className="h-3.5 w-3.5" />,
														onSelect: () =>
															copyText(`${d.device} (${d.kernelDriver})`),
													},
													{
														id: `drv-copy-mod-${d.device}`,
														label: `Copy Driver (${d.kernelDriver})`,
														icon: <Copy className="h-3.5 w-3.5" />,
														onSelect: () => copyText(d.kernelDriver),
													},
												],
												{ ariaLabel: `${d.device} driver actions` },
											)
										}
										className="prune-row border-b border-[var(--border-subtle)]/60 hover:bg-[var(--surface-hover)]"
									>
										<td className="py-1.5 pr-3 font-mono text-xs uppercase text-[var(--ink-muted)]">
											{d.category}
										</td>
										<td className="py-1.5 pr-3 font-mono text-xs select-text">
											{d.device}
										</td>
										<td className="py-1.5 font-mono text-[var(--accent-prune)] select-text">
											{d.kernelDriver}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
				</div>
			</PanelCard>

			{/* Fresh Firmware Auth Confirmation Sheet */}
			<ModalSheet
				open={Boolean(selectedFw)}
				onOpenChange={(open) => {
					if (!open) setSelectedFw(null);
				}}
				title={`Install Firmware Update: ${selectedFw?.deviceName ?? ""}`}
				description="Requires AC power and your password. Once installation starts, do not turn off your computer and wait for it to finish."
				footer={
					<>
						<Button
							variant="secondary"
							disabled={applying}
							onClick={() => setSelectedFw(null)}
						>
							Cancel
						</Button>
						<Button
							variant="primary"
							disabled={applying}
							onClick={() => void handleConfirmApply()}
						>
							<ShieldCheck className="h-3.5 w-3.5" />
							{applying ? "Authorizing..." : "Authorize & Install"}
						</Button>
					</>
				}
			>
				{selectedFw && (
					<div className="space-y-3 text-xs">
						{selectedFw.requiresReboot && (
							<div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--signal-warn)]/50 bg-[var(--signal-warn-soft)] p-2.5 text-[var(--signal-warn)]">
								<AlertTriangle className="h-4 w-4 shrink-0" />
								<span>
									This firmware update will finish installing the next time you
									restart your computer.
								</span>
							</div>
						)}
						<KiboCodeBlock
							label="Firmware Verification Details"
							lines={[
								`device_id: ${selectedFw.deviceId}`,
								`expected_version: ${selectedFw.currentVersion} -> ${selectedFw.newVersion}`,
								...(selectedFw.checksum
									? [`checksum: ${selectedFw.checksum}`]
									: []),
							]}
						/>
					</div>
				)}
			</ModalSheet>
		</div>
	);
}
