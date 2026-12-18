/**
 * @file OverviewPanel.tsx
 * @description Main dashboard overview panel featuring the One-Tap Optimize hero, mosaic backdrop, and system health summary cards.
 * @architecture Feature slice in `src/mainview/features/overview/` integrating `MosaicShaderBackground`, `OptimizePowerButton`, and `one-tap-machine`.
 * @agent_note Coordinates live `oneTapProgress` and `jobUpdated` subscriptions with `useReducedMotionPreference` timings.
 */
import {
	AlertTriangle,
	ArrowRight,
	ArrowUpRight,
	Check,
	Circle,
	Copy,
	Layers,
	Loader2,
	type LucideIcon,
	Minus,
	Monitor,
	RefreshCw,
	ScanSearch,
	Terminal,
	X,
	Zap,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FirmwareAndDriverReport } from "#shared/schemas/firmware.ts";
import type {
	OneTapOptimizeReport,
	OneTapStepRecord,
	OverviewSummary,
} from "#shared/schemas/overview.ts";
import MosaicShaderBackground, {
	type MosaicShaderHandle,
} from "@/components/ui/mosaic-shader-background";
import {
	rpc,
	subscribeJobUpdates,
	subscribeOneTapProgress,
} from "../../rpc-client";
import { type NavTabId, useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatBytes, formatTimestamp } from "../../shared-ui/format";
import { NAV_ICON_BY_ID, TAB_TITLES } from "../../shared-ui/nav-items";
import {
	Button,
	PrecisionTag,
	PruneNumberFlow,
	StatusIndicator,
	useReducedMotionPreference,
	useTokenDurationSec,
} from "../../shared-ui/primitives";
import { OptimizePowerButton } from "./OptimizePowerButton";
import {
	createInitialOneTapState,
	type OneTapMachineEvent,
	type OneTapMachineState,
	transitionOneTap,
} from "./one-tap-machine";

const STAGGER_EASE = [0.2, 0.8, 0.2, 1] as const;

const MOSAIC_TILE_SIZE = 20;
const MOSAIC_TILE_GAP = 2;
const MOSAIC_TOP_OFFSET = 8;
const OPTIMIZE_CIRCLE_TOP_PX = 63;
const OPTIMIZE_CIRCLE_DIAMETER_PX = 86;
const OPTIMIZE_CHARGING_DIAMETER_PX = 128;

function getTimeGreeting(date = new Date()): string {
	const hour = date.getHours();
	if (hour >= 5 && hour < 12) return "Good morning";
	if (hour >= 12 && hour < 17) return "Good afternoon";
	return "Good evening";
}

interface HighlightCardItem {
	id: string;
	label: string;
	value: string;
	meta: string;
	icon: LucideIcon;
	statusTone?: "ok" | "warn" | "danger" | "neutral";
	targetTab?: NavTabId;
}

const ACTION_TONE_STYLES = {
	accent: {
		bar: "bg-[var(--accent-prune)]/75",
		iconBox:
			"border-[var(--accent-prune)]/25 bg-[var(--accent-prune-soft)] text-[var(--accent-prune)]",
	},
	info: {
		bar: "bg-[var(--signal-info)]/75",
		iconBox:
			"border-[var(--signal-info)]/25 bg-[var(--signal-info-soft)] text-[var(--signal-info)]",
	},
	warn: {
		bar: "bg-[var(--signal-warn)]/80",
		iconBox:
			"border-[var(--signal-warn)]/25 bg-[var(--signal-warn-soft)] text-[var(--signal-warn)]",
	},
	danger: {
		bar: "bg-[var(--signal-danger)]/85",
		iconBox:
			"border-[var(--signal-danger)]/30 bg-[var(--signal-danger-soft)] text-[var(--signal-danger)]",
	},
	ok: {
		bar: "bg-[var(--signal-ok)]/65",
		iconBox:
			"border-[var(--signal-ok)]/25 bg-[var(--signal-ok-soft)] text-[var(--signal-ok)]",
	},
	neutral: {
		bar: "bg-transparent group-hover:bg-[var(--accent-prune)]/55",
		iconBox:
			"border-[var(--border-subtle)] bg-[var(--surface-elevated)] text-[var(--ink-muted)] group-hover:border-[var(--accent-prune)]/30 group-hover:text-[var(--accent-prune)]",
	},
} as const;

const HIGHLIGHT_PIP_CLASSES = {
	ok: "bg-[var(--signal-ok)]",
	warn: "bg-[var(--signal-warn)]",
	danger: "bg-[var(--signal-danger)]",
	neutral: "bg-[var(--ink-subtle)]",
} as const;

interface OptimizeActionItem {
	id: string;
	title: string;
	description: string;
	badgeText: string;
	tone: "accent" | "info" | "warn" | "ok" | "danger" | "neutral";
	icon: LucideIcon;
	targetTab: NavTabId;
}

function StepStatusIcon({ status }: { status: OneTapStepRecord["status"] }) {
	if (status === "succeeded") {
		return (
			<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--signal-ok-soft)] text-[var(--signal-ok)]">
				<Check className="h-2.5 w-2.5 stroke-[2.5]" />
			</span>
		);
	}
	if (status === "running") {
		return (
			<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--accent-prune-soft)] text-[var(--accent-prune)]">
				<Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" />
			</span>
		);
	}
	if (status === "failed") {
		return (
			<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--signal-danger-soft)] text-[var(--signal-danger)]">
				<AlertTriangle className="h-2.5 w-2.5" />
			</span>
		);
	}
	if (status === "skipped" || status === "cancelled") {
		return (
			<span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--ink-subtle)]">
				<Minus className="h-2.5 w-2.5" />
			</span>
		);
	}
	return (
		<span className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--ink-subtle)]">
			<Circle className="h-2.5 w-2.5" />
		</span>
	);
}

function formatOneTapSummaryHeadline(report: OneTapOptimizeReport): string {
	if (report.noOp) {
		return "System is already clean and up to date";
	}
	const parts: string[] = [];
	if (report.updatedPackagesCount > 0) {
		parts.push(
			`Updated ${report.updatedPackagesCount} package${report.updatedPackagesCount === 1 ? "" : "s"}`,
		);
	}
	if (report.freedBytes > 0) {
		parts.push(`Freed ${formatBytes(report.freedBytes)}`);
	}
	if (parts.length === 0) {
		parts.push("Safe optimization finished");
	}
	if (report.skippedCount > 0) {
		parts.push(`${report.skippedCount} skipped`);
	}
	if (report.failedCount > 0) {
		parts.push(`${report.failedCount} failed`);
	}
	return parts.join(" · ");
}

export function OverviewPanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const reduced = useReducedMotionPreference();
	const panelDurationSec = useTokenDurationSec("--duration-panel", 0.22);
	const [summary, setSummary] = useState<OverviewSummary | null>(null);
	const [fwReport, setFwReport] = useState<FirmwareAndDriverReport | null>(
		null,
	);
	const [loading, setLoading] = useState(true);
	const [oneTap, setOneTap] = useState<OneTapMachineState>(
		createInitialOneTapState,
	);
	const [mosaicHeightPx, setMosaicHeightPx] = useState(560);

	const mosaicRef = useRef<MosaicShaderHandle | null>(null);
	const mosaicSectionRef = useRef<HTMLElement | null>(null);
	const headerSectionRef = useRef<HTMLElement | null>(null);
	const oneTapRef = useRef(oneTap);
	oneTapRef.current = oneTap;
	const reducedRef = useRef(reduced);
	reducedRef.current = reduced;
	const reconciledSmartScanIdRef = useRef<string | null>(null);
	const wasSmartScanningRef = useRef(false);

	const loadOverviewData = useCallback(async () => {
		const [overviewRes, fwRes] = await Promise.all([
			rpc.request.getCachedOverview(),
			rpc.request.getFirmwareReport(),
		]);
		if (overviewRes.ok) setSummary(overviewRes.data);
		if (fwRes.ok) setFwReport(fwRes.data);
		setLoading(false);
	}, []);

	const dispatchOneTap = useCallback(
		(event: OneTapMachineEvent) => {
			const { state, effects } = transitionOneTap(oneTapRef.current, event);
			oneTapRef.current = state;
			setOneTap(state);
			for (const effect of effects) {
				if (effect.type === "emitRipple") {
					mosaicRef.current?.emitRipple();
				} else if (effect.type === "refreshOverview") {
					void loadOverviewData();
				}
			}
		},
		[loadOverviewData],
	);

	useEffect(() => {
		void loadOverviewData();
		void rpc.request.getLatestOneTapReport().then((res) => {
			if (res.ok && res.data) {
				dispatchOneTap({
					type: "HYDRATE_REPORT",
					report: res.data,
					reducedMotion: reducedRef.current,
				});
			}
		});
		const unsubJobs = subscribeJobUpdates((job) => {
			if (
				(job.kind === "smart_scan" || job.kind === "one_tap_optimize") &&
				job.status === "succeeded"
			) {
				if (job.kind === "smart_scan") {
					reconciledSmartScanIdRef.current = job.id;
					mosaicRef.current?.emitRipple();
				}
				void loadOverviewData();
			} else if (
				job.kind === "one_tap_optimize" &&
				(job.status === "failed" || job.status === "cancelled")
			) {
				dispatchOneTap({ type: "JOB_TERMINATED", jobId: job.id });
			}
		});
		const unsubOneTap = subscribeOneTapProgress((report) => {
			dispatchOneTap({
				type: "REPORT_RECEIVED",
				report,
				reducedMotion: reducedRef.current,
			});
		});
		return () => {
			unsubJobs();
			unsubOneTap();
		};
	}, [dispatchOneTap, loadOverviewData]);

	useEffect(() => {
		const el = mosaicSectionRef.current;
		if (!el) return;
		const mainEl = el.closest("main");
		const measure = () => {
			if (mainEl && headerSectionRef.current) {
				const h = Math.round(
					mainEl.clientHeight -
						headerSectionRef.current.getBoundingClientRect().height,
				);
				if (h > 0) {
					setMosaicHeightPx(h);
					return;
				}
			}
			const h = Math.round(el.getBoundingClientRect().height);
			if (h > 0) setMosaicHeightPx(h);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(mainEl ?? el);
		if (headerSectionRef.current) ro.observe(headerSectionRef.current);
		return () => ro.disconnect();
	}, []);

	const activeSmartScanJob = shell.jobs.find(
		(j) =>
			j.kind === "smart_scan" &&
			(j.status === "running" ||
				j.status === "queued" ||
				j.status === "waiting-for-lock" ||
				j.status === "cancelling"),
	);
	const smartScanActive = Boolean(activeSmartScanJob);
	const smartScanPct = activeSmartScanJob?.progressPct ?? 0;

	useEffect(() => {
		if (smartScanActive) {
			wasSmartScanningRef.current = true;
			return;
		}
		if (!wasSmartScanningRef.current) return;
		wasSmartScanningRef.current = false;
		const latestSucceeded = shell.jobs.find(
			(j) => j.kind === "smart_scan" && j.status === "succeeded",
		);
		if (
			latestSucceeded &&
			reconciledSmartScanIdRef.current !== latestSucceeded.id
		) {
			reconciledSmartScanIdRef.current = latestSucceeded.id;
			mosaicRef.current?.emitRipple();
			void loadOverviewData();
		}
	}, [loadOverviewData, shell.jobs, smartScanActive]);

	const activeOneTapJob = shell.jobs.find(
		(j) =>
			j.kind === "one_tap_optimize" &&
			(j.status === "running" ||
				j.status === "queued" ||
				j.status === "waiting-for-lock" ||
				j.status === "cancelling"),
	);

	// Re-sync focus mode if returning to Overview while an optimization job is already active
	useEffect(() => {
		if (activeOneTapJob && oneTap.phase === "idle") {
			dispatchOneTap({
				type: "RESYNC_ACTIVE_JOB",
				jobId: activeOneTapJob.id,
			});
		}
	}, [activeOneTapJob, dispatchOneTap, oneTap.phase]);

	// Drive timed phase transitions cleanly from scanning -> optimizing -> completing -> idle
	useEffect(() => {
		const timer = oneTap.pendingTimer;
		if (!timer) return;
		const id = window.setTimeout(() => {
			if (timer.kind === "minScan") {
				dispatchOneTap({
					type: "MIN_SCAN_ELAPSED",
					reducedMotion: reducedRef.current,
				});
			} else if (timer.kind === "settle") {
				dispatchOneTap({
					type: "SETTLE_ELAPSED",
					reducedMotion: reducedRef.current,
				});
			} else {
				dispatchOneTap({ type: "DWELL_ELAPSED" });
			}
		}, timer.delayMs);
		return () => window.clearTimeout(id);
	}, [dispatchOneTap, oneTap.pendingTimer]);

	const handleDismissCompleting = useCallback(() => {
		dispatchOneTap({ type: "DISMISS_COMPLETING" });
	}, [dispatchOneTap]);

	const handleRunSmartScan = useCallback(() => {
		void rpc.request.startSmartScan().then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	}, [shell]);

	const handleOptimizeClick = useCallback(() => {
		if (oneTap.phase === "completing") {
			handleDismissCompleting();
			return;
		}
		if (smartScanActive || oneTap.phase !== "idle" || activeOneTapJob) return;

		dispatchOneTap({
			type: "START",
			reducedMotion: reducedRef.current,
			hasActiveJob: Boolean(activeOneTapJob),
		});

		void rpc.request.startOneTapOptimize().then((res) => {
			if (!res.ok) {
				dispatchOneTap({ type: "START_FAILED" });
				shell.reportRpcError(res.error);
			}
		});
	}, [
		activeOneTapJob,
		dispatchOneTap,
		handleDismissCompleting,
		oneTap.phase,
		shell,
		smartScanActive,
	]);

	const handleCancelOneTap = useCallback(() => {
		if (!activeOneTapJob) return;
		void rpc.request.cancelJob({ jobId: activeOneTapJob.id }).then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	}, [activeOneTapJob, shell]);

	const handleCancelSmartScan = useCallback(() => {
		if (!activeSmartScanJob) return;
		void rpc.request.cancelJob({ jobId: activeSmartScanJob.id }).then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	}, [activeSmartScanJob, shell]);

	const handleChargePulse = useCallback(() => {
		mosaicRef.current?.emitRipple();
	}, []);

	const optimizePhase = oneTap.phase;
	const oneTapReport = oneTap.report;
	const completionBanner = oneTap.completionBanner;
	const isOneTapFocus = optimizePhase !== "idle";
	const isSmartScanFocus = smartScanActive && !isOneTapFocus;
	const isFocusMode = isOneTapFocus || isSmartScanFocus;
	const activeDiameterPx = isFocusMode
		? OPTIMIZE_CHARGING_DIAMETER_PX
		: OPTIMIZE_CIRCLE_DIAMETER_PX;
	const centeredTopPx = Math.max(
		OPTIMIZE_CIRCLE_TOP_PX,
		Math.round((mosaicHeightPx - 360) / 2),
	);
	const activeTopPx = isFocusMode ? centeredTopPx : OPTIMIZE_CIRCLE_TOP_PX;

	const buttonSlot = useMemo(
		() =>
			({
				shape: "circle",
				topPx: activeTopPx,
				diameterPx: activeDiameterPx,
				paddingPx: isFocusMode ? 5 : 3,
			}) as const,
		[activeDiameterPx, activeTopPx, isFocusMode],
	);

	const greeting = getTimeGreeting();
	const distroName = shell.capabilities?.distroName ?? "Linux Workstation";
	const pkgStack =
		shell.capabilities?.packageManagers.join(", ") || "detecting";
	const snapshotLabel = shell.capabilities?.snapshotTools.length
		? shell.capabilities.snapshotTools.join(", ")
		: "Not configured";

	const statusTone: "ok" | "warn" | "danger" | "neutral" =
		summary?.status === "Healthy"
			? "ok"
			: summary?.status === "Attention"
				? "warn"
				: summary?.status === "Action Needed"
					? "danger"
					: "neutral";

	const highlightCards: HighlightCardItem[] = [
		{
			id: "storage",
			label: "Free Storage",
			value: summary
				? formatBytes(summary.diskFreeBytes)
				: smartScanActive
					? "Scanning..."
					: "Not scanned yet",
			meta: summary
				? `of ${formatBytes(summary.diskTotalBytes)} total`
				: smartScanActive
					? "Measuring drive space"
					: "Main drive space",
			icon: NAV_ICON_BY_ID.storage,
			targetTab: "storage",
		},
		{
			id: "os",
			label: "Current OS",
			value: distroName,
			meta: fwReport?.kernelVersion
				? `Linux kernel ${fwReport.kernelVersion}`
				: `${shell.capabilities?.distroFamily ?? "linux"} system`,
			icon: Monitor,
			targetTab: "firmware-drivers",
		},
		{
			id: "health",
			label: "System Health",
			value: summary
				? summary.status
				: loading || smartScanActive
					? "Checking..."
					: "Ready",
			meta: summary
				? smartScanActive
					? `Checked ${formatTimestamp(summary.scannedAt)} · Refreshing...`
					: `Checked ${formatTimestamp(summary.scannedAt)}`
				: smartScanActive
					? "Smart System Scan in progress"
					: "Run Smart Scan to check health",
			icon: NAV_ICON_BY_ID.telemetry,
			statusTone: summary ? statusTone : undefined,
			targetTab: "telemetry",
		},
		{
			id: "tools",
			label: "Software & Backups",
			value: pkgStack,
			meta: `Restore snapshots: ${snapshotLabel}`,
			icon: Layers,
			targetTab: "settings",
		},
	];

	const optimizeActions: OptimizeActionItem[] = [
		{
			id: "clean-junk",
			title: summary
				? summary.safeReclaimableBytes > 0
					? `Free up ${formatBytes(summary.safeReclaimableBytes)} of junk`
					: "Temporary caches are clean"
				: "Scan for safe-to-remove junk",
			description:
				"Thumbnails, browser caches, old installer files, and system logs",
			badgeText: summary
				? formatBytes(summary.safeReclaimableBytes)
				: "Preview",
			tone: summary && summary.safeReclaimableBytes > 0 ? "accent" : "neutral",
			icon: NAV_ICON_BY_ID.cleaner,
			targetTab: "cleaner",
		},
		{
			id: "update-apps",
			title: summary
				? summary.pendingUpdatesCount > 0
					? `Update ${summary.pendingUpdatesCount} app${summary.pendingUpdatesCount === 1 ? "" : "s"} & packages`
					: "All tracked apps are up to date"
				: "Check for pending app & system updates",
			description: `Handled by ${pkgStack}${summary?.snapshotConfigured ? " with automatic restore snapshot" : ""}`,
			badgeText: summary ? `${summary.pendingUpdatesCount} pending` : "Check",
			tone: summary && summary.pendingUpdatesCount > 0 ? "info" : "ok",
			icon: NAV_ICON_BY_ID.updates,
			targetTab: "updates",
		},
		{
			id: "upgrade-system",
			title: summary?.rebootRequired
				? "Restart required to finish system upgrade"
				: summary && summary.firmwareUpdatesCount > 0
					? `Update ${summary.firmwareUpdatesCount} device firmware${summary.firmwareUpdatesCount === 1 ? "" : "s"}`
					: "Review OS & hardware firmware updates",
			description: fwReport?.kernelVersion
				? `Linux kernel ${fwReport.kernelVersion}, hardware firmware (LVFS) & OS status`
				: "Check for hardware firmware updates and system upgrades",
			badgeText: summary?.rebootRequired
				? "Restart"
				: summary && summary.firmwareUpdatesCount > 0
					? `${summary.firmwareUpdatesCount} updates`
					: "Inspect",
			tone:
				summary?.rebootRequired || (summary?.firmwareUpdatesCount ?? 0) > 0
					? "warn"
					: "neutral",
			icon: summary?.rebootRequired
				? NAV_ICON_BY_ID.updates
				: NAV_ICON_BY_ID["firmware-drivers"],
			targetTab: summary?.rebootRequired ? "updates" : "firmware-drivers",
		},
		{
			id: "inspect-health",
			title:
				summary && summary.failedUnitsCount > 0
					? `Check ${summary.failedUnitsCount} failed background service${summary.failedUnitsCount === 1 ? "" : "s"}`
					: "Find large folders on your main drive",
			description:
				summary && summary.failedUnitsCount > 0
					? "View background services with errors in System Monitor"
					: "See a visual map of what's using your disk space",
			badgeText:
				summary && summary.failedUnitsCount > 0
					? `${summary.failedUnitsCount} failed`
					: "Explore",
			tone: summary && summary.failedUnitsCount > 0 ? "danger" : "neutral",
			icon:
				summary && summary.failedUnitsCount > 0
					? NAV_ICON_BY_ID.telemetry
					: NAV_ICON_BY_ID.storage,
			targetTab:
				summary && summary.failedUnitsCount > 0 ? "telemetry" : "storage",
		},
	];

	const displayedPct =
		optimizePhase === "completing" ? 100 : (oneTapReport?.progressPct ?? 0);
	const isCommitGuarded = activeOneTapJob?.cancelMode === "commit-guarded";
	const isCancelling = activeOneTapJob?.status === "cancelling";
	const smartScanActivityLine = useMemo(() => {
		if (!activeSmartScanJob) return "Scanning system...";
		if (activeSmartScanJob.status === "waiting-for-lock") {
			return "Waiting for package manager lock...";
		}
		if (activeSmartScanJob.status === "queued") {
			return "Preparing Smart System Scan...";
		}
		const logs = shell.jobLogsById[activeSmartScanJob.id];
		if (logs && logs.length > 0) {
			for (let i = logs.length - 1; i >= 0; i -= 1) {
				const line = logs[i]?.line.trim();
				if (line) return line;
			}
		}
		return "Scanning disk, caches, updates, and system health...";
	}, [activeSmartScanJob, shell.jobLogsById]);

	const liveActivityLine = useMemo(() => {
		const jobId = activeOneTapJob?.id ?? oneTapReport?.jobId;
		const logs = jobId ? shell.jobLogsById[jobId] : undefined;
		if (logs && logs.length > 0) {
			for (let i = logs.length - 1; i >= 0; i -= 1) {
				const line = logs[i]?.line.trim();
				if (line) return line;
			}
		}
		const runningStep = oneTapReport?.steps.find((s) => s.status === "running");
		return runningStep?.detail ?? "Preparing maintenance tasks...";
	}, [activeOneTapJob?.id, oneTapReport, shell.jobLogsById]);

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: overview page exposes page-level optimization and scan context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						...(optimizePhase === "idle" && !activeOneTapJob
							? [
									{
										id: "ov-page-optimize",
										label: "Start One-Tap Optimization",
										icon: <Zap className="h-3.5 w-3.5" />,
										tone: "accent" as const,
										disabled: smartScanActive,
										onSelect: handleOptimizeClick,
									},
								]
							: optimizePhase === "completing"
								? [
										{
											id: "ov-page-dismiss",
											label: "Dismiss Optimization Summary",
											icon: <Check className="h-3.5 w-3.5" />,
											onSelect: handleDismissCompleting,
										},
									]
								: activeOneTapJob
									? [
											{
												id: "ov-page-cancel",
												label: isCommitGuarded
													? "Protected Commit Active"
													: "Cancel Optimization",
												icon: <X className="h-3.5 w-3.5" />,
												tone: "danger" as const,
												disabled: isCommitGuarded || isCancelling,
												onSelect: handleCancelOneTap,
											},
										]
									: []),
						{
							id: "ov-page-smart-scan",
							label: smartScanActive
								? "Smart Scan Running..."
								: "Run Smart Scan",
							icon: <ScanSearch className="h-3.5 w-3.5" />,
							disabled: smartScanActive,
							onSelect: handleRunSmartScan,
						},
						{
							id: "ov-page-refresh",
							label: "Refresh Overview Data",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							onSelect: () => void loadOverviewData(),
						},
					],
					{
						ariaLabel: "Overview page menu",
					},
				)
			}
			className="flex min-h-full flex-1 flex-col"
		>
			{/* Top Welcome Header */}
			<motion.section
				ref={headerSectionRef}
				animate={{ opacity: isFocusMode ? 0.35 : 1 }}
				transition={{ duration: reduced ? 0.08 : 0.28, ease: STAGGER_EASE }}
				className="flex min-h-[24vh] flex-col items-center justify-center px-8 pt-10 pb-8 text-center sm:pt-12 sm:pb-10"
			>
				<motion.h1
					initial={{ opacity: 0, y: 10 }}
					animate={{ opacity: 1, y: 0 }}
					transition={{ duration: panelDurationSec, ease: STAGGER_EASE }}
					className="inline-block pb-1.5 font-display text-[clamp(2.6rem,4.8vw,3.75rem)] font-normal leading-[1.22] tracking-tight bg-gradient-to-r from-[var(--greeting-from)] via-[var(--greeting-via)] to-[var(--greeting-to)] bg-clip-text text-transparent"
				>
					{greeting}
				</motion.h1>

				<motion.div
					initial={{ opacity: 0, y: 6 }}
					animate={{ opacity: 1, y: 0 }}
					transition={{
						duration: panelDurationSec,
						delay: 0.05,
						ease: STAGGER_EASE,
					}}
					className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 text-sm text-[var(--ink-muted)]"
				>
					<span>{distroName}</span>
					{summary ? (
						<>
							<span className="tabular font-medium text-[var(--ink-primary)]">
								{formatBytes(summary.diskFreeBytes)} free
							</span>
							<PrecisionTag tone={statusTone} variant="inline">
								{summary.status}
							</PrecisionTag>
						</>
					) : (
						<button
							type="button"
							onClick={handleRunSmartScan}
							disabled={smartScanActive}
							className="inline-flex items-center gap-1 font-medium text-[var(--accent-prune)] hover:underline cursor-pointer disabled:opacity-60"
						>
							{smartScanActive
								? "Running Smart Scan..."
								: "Run Smart Scan to check your system"}
						</button>
					)}
				</motion.div>
			</motion.section>

			{/* Transparent Whole-Square Curved Mosaic + Integrated Optimize Slot */}
			<section ref={mosaicSectionRef} className="relative flex flex-1 flex-col">
				<MosaicShaderBackground
					ref={mosaicRef}
					interactive
					tileSize={MOSAIC_TILE_SIZE}
					tileGap={MOSAIC_TILE_GAP}
					tileRadius={5}
					topOffset={MOSAIC_TOP_OFFSET}
					curveDropPx={115}
					buttonSlot={buttonSlot}
					height="auto"
					className="flex flex-1 flex-col [&>.msb-content]:flex [&>.msb-content]:flex-1 [&>.msb-content]:flex-col"
				>
					{/* Circular Power Optimize Button integrated inside the mosaic cutout */}
					<div
						className="flex justify-center"
						style={{ paddingTop: `${OPTIMIZE_CIRCLE_TOP_PX}px` }}
					>
						<motion.div
							initial={false}
							animate={{
								y: isFocusMode ? centeredTopPx - OPTIMIZE_CIRCLE_TOP_PX : 0,
							}}
							transition={
								reduced
									? { duration: 0.08 }
									: { type: "spring", stiffness: 250, damping: 25 }
							}
							className="relative flex flex-col items-center"
						>
							<OptimizePowerButton
								diameterPx={activeDiameterPx}
								phase={optimizePhase}
								smartScanning={isSmartScanFocus}
								progressPct={isSmartScanFocus ? smartScanPct : displayedPct}
								onClick={handleOptimizeClick}
								onChargePulse={handleChargePulse}
								onContextMenu={(e) =>
									openContextMenu(
										e,
										[
											...(optimizePhase === "idle" && !activeOneTapJob
												? [
														{
															id: "ov-btn-start",
															label: "Start One-Tap Optimization",
															icon: <Zap className="h-3.5 w-3.5" />,
															tone: "accent" as const,
															disabled: smartScanActive,
															onSelect: handleOptimizeClick,
														},
													]
												: optimizePhase === "completing"
													? [
															{
																id: "ov-btn-dismiss",
																label: "Done (Return to Overview)",
																icon: <Check className="h-3.5 w-3.5" />,
																onSelect: handleDismissCompleting,
															},
														]
													: activeOneTapJob
														? [
																{
																	id: "ov-btn-cancel",
																	label: isCommitGuarded
																		? "Protected (Cannot Cancel)"
																		: "Cancel Optimization",
																	icon: <X className="h-3.5 w-3.5" />,
																	tone: "danger" as const,
																	disabled: isCommitGuarded || isCancelling,
																	onSelect: handleCancelOneTap,
																},
															]
														: []),
											{
												id: "ov-btn-scan",
												label: "Run Smart Scan (Read-Only)",
												icon: <ScanSearch className="h-3.5 w-3.5" />,
												disabled: smartScanActive,
												onSelect: handleRunSmartScan,
											},
										],
										{ ariaLabel: "One-tap optimization menu" },
									)
								}
							/>

							<AnimatePresence>
								{isOneTapFocus && (
									<motion.div
										key="optimize-focus-hud"
										initial={{ opacity: 0, y: 6 }}
										animate={{ opacity: 1, y: 0 }}
										exit={{ opacity: 0, y: 4 }}
										transition={{ duration: reduced ? 0.06 : 0.2 }}
										className="absolute top-full mt-4 flex w-[380px] max-w-[92vw] flex-col items-center gap-3"
									>
										<div className="flex items-center gap-2 font-mono text-xs font-medium tracking-[0.06em] uppercase text-[var(--accent-prune)]">
											<span>
												{optimizePhase === "completing"
													? oneTapReport?.noOp
														? "Already optimized"
														: "Optimization complete"
													: optimizePhase === "optimizing"
														? "Optimizing system"
														: "Scanning & diagnosing"}
											</span>
											{optimizePhase !== "scanning" && (
												<span className="tabular font-semibold">
													<PruneNumberFlow value={displayedPct} suffix="%" />
												</span>
											)}
										</div>

										{optimizePhase === "completing" && oneTapReport && (
											<div className="w-full rounded-[var(--radius-card)] border border-[var(--accent-prune)]/35 bg-[var(--surface-panel)]/95 px-4 py-3 text-center shadow-sm">
												<div className="text-xs font-medium text-[var(--ink-primary)]">
													{formatOneTapSummaryHeadline(oneTapReport)}
												</div>
												<div className="mt-2">
													<Button
														size="sm"
														variant="ghost"
														onClick={handleDismissCompleting}
													>
														Done
													</Button>
												</div>
											</div>
										)}

										{optimizePhase !== "completing" && oneTapReport && (
											<div className="w-full rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--surface-panel)]/95 px-3.5 py-2.5 shadow-sm">
												<div className="space-y-1.5">
													{oneTapReport.steps.map((step) => (
														<div
															key={step.id}
															className="flex items-center justify-between gap-2 text-xs"
														>
															<div className="flex min-w-0 items-center gap-2">
																<StepStatusIcon status={step.status} />
																<span
																	className={
																		step.status === "skipped"
																			? "truncate text-[var(--ink-subtle)]"
																			: step.status === "running"
																				? "truncate font-medium text-[var(--ink-primary)]"
																				: "truncate text-[var(--ink-primary)]"
																	}
																>
																	{step.label}
																</span>
															</div>
															{step.detail && (
																<span className="max-w-[140px] shrink-0 truncate text-xs text-[var(--ink-muted)]">
																	{step.detail}
																</span>
															)}
														</div>
													))}
												</div>

												<div className="mt-2.5 flex items-center gap-2 border-t border-[var(--border-subtle)] pt-2 font-mono text-xs text-[var(--ink-muted)]">
													<Terminal className="h-3 w-3 shrink-0 text-[var(--accent-prune)]" />
													<span className="truncate" title={liveActivityLine}>
														{liveActivityLine}
													</span>
												</div>

												{activeOneTapJob && (
													<div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
														<span className="text-xs text-[var(--ink-muted)]">
															{isCommitGuarded
																? "Protected commit active"
																: isCancelling
																	? "Stopping safely..."
																	: "Autonomous maintenance"}
														</span>
														<Button
															size="sm"
															variant="ghost"
															disabled={isCommitGuarded || isCancelling}
															onClick={handleCancelOneTap}
														>
															{isCancelling ? "Stopping..." : "Cancel"}
														</Button>
													</div>
												)}
											</div>
										)}
									</motion.div>
								)}
								{isSmartScanFocus && (
									<motion.div
										key="smart-scan-focus-hud"
										initial={{ opacity: 0, y: 6 }}
										animate={{ opacity: 1, y: 0 }}
										exit={{ opacity: 0, y: 4 }}
										transition={{ duration: reduced ? 0.06 : 0.2 }}
										className="absolute top-full mt-4 flex w-[380px] max-w-[92vw] flex-col items-center gap-3"
									>
										<div className="flex items-center gap-2 font-mono text-xs font-medium tracking-[0.06em] uppercase text-[var(--accent-prune)]">
											<span>Smart System Scan</span>
											<span className="tabular font-semibold">
												<PruneNumberFlow value={smartScanPct} suffix="%" />
											</span>
										</div>

										<div className="w-full rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--surface-panel)]/95 px-3.5 py-2.5 shadow-sm">
											<div className="flex items-center gap-2 font-mono text-xs text-[var(--ink-muted)]">
												<Terminal className="h-3 w-3 shrink-0 text-[var(--accent-prune)]" />
												<span
													className="truncate"
													title={smartScanActivityLine}
												>
													{smartScanActivityLine}
												</span>
											</div>

											{activeSmartScanJob && (
												<div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-2">
													<span className="text-xs text-[var(--ink-muted)]">
														{activeSmartScanJob.status === "cancelling"
															? "Stopping safely..."
															: "Read-only system check"}
													</span>
													<Button
														size="sm"
														variant="ghost"
														disabled={
															activeSmartScanJob.status === "cancelling"
														}
														onClick={handleCancelSmartScan}
													>
														{activeSmartScanJob.status === "cancelling"
															? "Stopping..."
															: "Cancel"}
													</Button>
												</div>
											)}
										</div>
									</motion.div>
								)}
							</AnimatePresence>
						</motion.div>
					</div>

					{/* Lower Sections Incorporated into Mosaic Hollows */}
					<AnimatePresence>
						{!isFocusMode && (
							<motion.div
								key="overview-lower-hollows"
								initial={{ opacity: 0 }}
								animate={{ opacity: 1 }}
								exit={{ opacity: 0 }}
								transition={{
									duration: reduced ? 0.06 : 0.18,
									ease: STAGGER_EASE,
								}}
								className="mx-auto mt-9 flex w-full max-w-7xl flex-1 flex-col gap-5 px-6 pb-12"
							>
								{completionBanner && (
									<div className="flex items-center justify-between gap-3 rounded-[12px] border border-[var(--accent-prune)]/35 bg-[var(--surface-panel)]/95 px-4 py-2.5 text-xs">
										<div className="flex items-center gap-2.5">
											<span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent-prune-soft)] text-[var(--accent-prune)]">
												<Check className="h-3 w-3 stroke-[2.5]" />
											</span>
											<span className="font-medium text-[var(--ink-primary)]">
												{formatOneTapSummaryHeadline(completionBanner)}
											</span>
										</div>
										<button
											type="button"
											onClick={() => dispatchOneTap({ type: "DISMISS_BANNER" })}
											aria-label="Dismiss optimization summary"
											className="rounded p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-elevated)] hover:text-[var(--ink-primary)] cursor-pointer"
										>
											<X className="h-3.5 w-3.5" />
										</button>
									</div>
								)}

								<div className="grid w-full flex-1 grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.32fr)]">
									{/* Left Section: Highlight Metrics Displayed Directly Inside Mosaic Hollows */}
									<div className="grid grid-cols-1 gap-8 sm:grid-cols-2">
										{highlightCards.map((card, idx) => {
											const Icon = card.icon;
											return (
												<button
													key={card.id}
													type="button"
													data-mosaic-hollow=""
													data-mosaic-hollow-padding="4"
													data-mosaic-hollow-radius="16"
													onClick={() =>
														card.targetTab && shell.navigate(card.targetTab)
													}
													onContextMenu={(e) => {
														const targetTab = card.targetTab;
														openContextMenu(
															e,
															[
																...(targetTab
																	? [
																			{
																				id: `ov-card-open-${card.id}`,
																				label: `Open ${TAB_TITLES[targetTab]}`,
																				icon: <Icon className="h-3.5 w-3.5" />,
																				onSelect: () =>
																					shell.navigate(targetTab),
																			},
																		]
																	: []),
																{
																	id: `ov-card-copy-${card.id}`,
																	label: "Copy Metric Details",
																	icon: <Copy className="h-3.5 w-3.5" />,
																	onSelect: () => {
																		void navigator.clipboard?.writeText(
																			`${card.label}: ${card.value} (${card.meta})`,
																		);
																	},
																},
															],
															{ ariaLabel: `${card.label} actions` },
														);
													}}
													className="group flex min-h-[112px] cursor-pointer flex-col justify-between rounded-[16px] px-6 py-5 text-left text-[var(--ink-primary)] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus)]"
												>
													<motion.div
														initial={{ opacity: 0, y: 10 }}
														animate={{ opacity: 1, y: 0 }}
														transition={{
															duration: panelDurationSec,
															delay: 0.06 + idx * 0.04,
															ease: STAGGER_EASE,
														}}
														className="flex h-full w-full flex-col justify-between gap-2.5"
													>
														<div className="flex items-center justify-between gap-2">
															<span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors group-hover:text-[var(--ink-primary)]">
																<Icon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)] stroke-[1.75]" />
																<span className="truncate">{card.label}</span>
															</span>
															<span className="inline-flex shrink-0 items-center gap-1">
																{card.statusTone && (
																	<span
																		aria-hidden="true"
																		className={`h-1.5 w-1.5 rounded-[1.5px] ${HIGHLIGHT_PIP_CLASSES[card.statusTone]}`}
																	/>
																)}
																<ArrowUpRight className="h-3 w-3 -translate-x-0.5 translate-y-0.5 text-[var(--accent-prune)] opacity-0 transition-all group-hover:translate-x-0 group-hover:translate-y-0 group-hover:opacity-100" />
															</span>
														</div>
														<div>
															<div className="truncate text-[15px] font-semibold tracking-tight text-[var(--ink-primary)] tabular transition-colors group-hover:text-[var(--accent-prune)] sm:text-base">
																{card.value}
															</div>
															<div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
																{card.meta}
															</div>
														</div>
													</motion.div>
												</button>
											);
										})}
									</div>

									{/* Right Section: Large List Inside Mosaic Hollow with Card UI Rows */}
									<div
										data-mosaic-hollow=""
										data-mosaic-hollow-padding="4"
										data-mosaic-hollow-radius="18"
										className="p-6 sm:p-7"
									>
										<motion.div
											initial={{ opacity: 0, y: 10 }}
											animate={{ opacity: 1, y: 0 }}
											transition={{
												duration: panelDurationSec,
												delay: 0.14,
												ease: STAGGER_EASE,
											}}
										>
											<div className="mb-3.5 flex items-end justify-between gap-3 px-0.5">
												<div>
													<h2 className="text-[14px] font-semibold tracking-tight text-[var(--ink-primary)]">
														Recommended Optimizations
													</h2>
													<p className="mt-0.5 text-xs text-[var(--ink-muted)]">
														Safe steps to keep your system healthy
													</p>
												</div>
												<span className="text-xs text-[var(--ink-muted)] tabular">
													{optimizeActions.length} suggestions
												</span>
											</div>

											<div className="space-y-2.5">
												{optimizeActions.map((action, idx) => {
													const Icon = action.icon;
													const toneStyle = ACTION_TONE_STYLES[action.tone];
													return (
														<motion.button
															key={action.id}
															type="button"
															onClick={() => shell.navigate(action.targetTab)}
															onContextMenu={(e) =>
																openContextMenu(
																	e,
																	[
																		{
																			id: `ov-act-open-${action.id}`,
																			label: `Open ${TAB_TITLES[action.targetTab]}`,
																			icon: <Icon className="h-3.5 w-3.5" />,
																			onSelect: () =>
																				shell.navigate(action.targetTab),
																		},
																		{
																			id: `ov-act-copy-${action.id}`,
																			label: "Copy Recommendation",
																			icon: <Copy className="h-3.5 w-3.5" />,
																			onSelect: () => {
																				void navigator.clipboard?.writeText(
																					`${action.title} — ${action.description} (${action.badgeText})`,
																				);
																			},
																		},
																	],
																	{ ariaLabel: `${action.title} actions` },
																)
															}
															initial={{ opacity: 0, x: 8 }}
															animate={{ opacity: 1, x: 0 }}
															transition={{
																duration: panelDurationSec,
																delay: 0.16 + idx * 0.04,
																ease: STAGGER_EASE,
															}}
															className="group relative flex w-full cursor-pointer items-center justify-between gap-3.5 overflow-hidden rounded-[var(--radius-card)] border border-[var(--border-default)] bg-[var(--surface-panel)]/92 py-3 pl-3.5 pr-3 text-left transition-colors hover:border-[var(--accent-prune)]/55 hover:bg-[var(--surface-elevated)]"
														>
															<span
																aria-hidden="true"
																className={`absolute inset-y-2 left-0 w-[2.5px] rounded-r-full transition-colors ${toneStyle.bar}`}
															/>
															<div className="flex min-w-0 items-center gap-3">
																<div
																	className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[7px] border transition-colors ${toneStyle.iconBox}`}
																>
																	<Icon className="h-4 w-4 stroke-[1.7]" />
																</div>
																<div className="min-w-0">
																	<div className="truncate text-[13px] font-semibold tracking-tight text-[var(--ink-primary)]">
																		{action.title}
																	</div>
																	<div className="mt-0.5 truncate text-xs text-[var(--ink-muted)]">
																		{action.description}
																	</div>
																</div>
															</div>
															<div className="flex shrink-0 items-center gap-2">
																<StatusIndicator
																	tone={action.tone}
																	className="text-xs tabular"
																>
																	{action.badgeText}
																</StatusIndicator>
																<ArrowRight className="h-3.5 w-3.5 text-[var(--ink-subtle)] transition-all group-hover:translate-x-0.5 group-hover:text-[var(--accent-prune)]" />
															</div>
														</motion.button>
													);
												})}
											</div>
										</motion.div>
									</div>
								</div>
							</motion.div>
						)}
					</AnimatePresence>
				</MosaicShaderBackground>
			</section>
		</div>
	);
}
