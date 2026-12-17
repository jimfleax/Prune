import {
	AlertTriangle,
	ArrowUp,
	Check,
	ChevronRight,
	Copy,
	FileSearch,
	FolderOpen,
	HardDrive,
	Info,
	Layers,
	RefreshCw,
	ShieldAlert,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { resolveApplyErrorOutcome } from "#mainview/shared-ui/error-handling.ts";
import type {
	BtrfsSubvolumeEntry,
	LargeFileEntry,
	StorageInsights,
	StorageNode,
} from "#shared/schemas/storage.ts";
import type { AccountingBasis } from "#shared/schemas/system.ts";
import {
	rpc,
	subscribeJobUpdates,
	subscribeStorageDeltas,
} from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatAccountingBasis, formatBytes } from "../../shared-ui/format";
import {
	Badge,
	Button,
	ModalSheet,
	PanelCard,
	PruneNumberFlow,
	SegmentedControl,
	StatusIndicator,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../shared-ui/primitives";
import { computeSquarifiedTreemap } from "../../shared-ui/squarify";

const TREEMAP_COLORS = [
	"var(--treemap-1)",
	"var(--treemap-2)",
	"var(--treemap-3)",
	"var(--treemap-4)",
	"var(--treemap-5)",
	"var(--treemap-6)",
	"var(--treemap-7)",
];

function isSyntheticOtherNode(node: StorageNode): boolean {
	return Boolean(node.isSyntheticOther || node.path.endsWith("#other"));
}

function findNodeByPath(
	root: StorageNode,
	targetPath: string,
): StorageNode | null {
	if (root.path === targetPath) return root;
	for (const child of root.children ?? []) {
		if (child.path === targetPath) return child;
		if (!isSyntheticOtherNode(child)) {
			const nested = findNodeByPath(child, targetPath);
			if (nested) return nested;
		}
	}
	return null;
}

export function StoragePanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const homeMount =
		shell.capabilities?.mounts.find((m) => m.mountPoint === "/home")
			?.mountPoint ??
		shell.capabilities?.mounts.find((m) => m.mountPoint === "/")?.mountPoint ??
		"/";

	const rootPresets = useMemo(() => {
		const list: Array<{ label: string; path: string; fsType: string }> = [];
		const seen = new Set<string>();
		for (const m of shell.capabilities?.mounts ?? []) {
			if (!seen.has(m.mountPoint)) {
				seen.add(m.mountPoint);
				list.push({
					label: m.mountPoint === "/" ? "System Drive (/)" : m.mountPoint,
					path: m.mountPoint,
					fsType: m.normalizedFs,
				});
			}
		}
		if (list.length === 0) {
			list.push({ label: "System Drive (/)", path: "/", fsType: "ext4" });
		}
		return list;
	}, [shell.capabilities?.mounts]);

	const [selectedRoot, setSelectedRoot] = useState<string>(homeMount);
	const [basis, setBasis] = useState<AccountingBasis>("allocated");
	const [insights, setInsights] = useState<StorageInsights | null>(null);
	const [liveTotals, setLiveTotals] = useState<{
		files: number;
		bytes: number;
		eacces: number;
	} | null>(null);
	const [treemapTree, setTreemapTree] = useState<StorageNode | null>(null);
	const [focusPath, setFocusPath] = useState<string>(selectedRoot);
	const [hoveredNode, setHoveredNode] = useState<StorageNode | null>(null);
	const [rightTab, setRightTab] = useState<"folders" | "large">("folders");
	const [excludedOpen, setExcludedOpen] = useState(false);
	const [subvolModalOpen, setSubvolModalOpen] = useState(false);
	const [subvolumes, setSubvolumes] = useState<BtrfsSubvolumeEntry[]>([]);
	const [subvolLoading, setSubvolLoading] = useState(false);
	const [exdevConfirm, setExdevConfirm] = useState<{
		paths: string[];
		crossFsBytes: number;
	} | null>(null);
	const [staging, setStaging] = useState(false);
	const [copiedPath, setCopiedPath] = useState<string | null>(null);

	const lastTreemapSyncRef = useRef<number>(0);

	useEffect(() => {
		if (!rootPresets.some((p) => p.path === selectedRoot) && rootPresets[0]) {
			setSelectedRoot(rootPresets[0].path);
			setFocusPath(rootPresets[0].path);
		}
	}, [rootPresets, selectedRoot]);

	const loadInsights = useCallback(async (rootPath: string) => {
		const res = await rpc.request.getLatestStorageInsights({ rootPath });
		if (res.ok && res.data) {
			setInsights(res.data);
			setTreemapTree(res.data.tree);
			setFocusPath(res.data.tree.path);
		} else {
			setInsights(null);
			setTreemapTree(null);
			setFocusPath(rootPath);
		}
	}, []);

	useEffect(() => {
		void loadInsights(selectedRoot);
	}, [selectedRoot, loadInsights]);

	useEffect(() => {
		const unsubDelta = subscribeStorageDeltas((delta) => {
			if (delta.rootPath !== selectedRoot) return;
			setLiveTotals({
				files: delta.scannedFiles,
				bytes: delta.scannedBytes,
				eacces: delta.eaccesCount,
			});

			// Throttle full SVG treemap geometry updates to <= 1.5 Hz during live scans,
			// always rendering the final tree cleanly on completion.
			const now = Date.now();
			if (delta.isFinal || now - lastTreemapSyncRef.current >= 700) {
				lastTreemapSyncRef.current = now;
				setTreemapTree(delta.partialTree);
				if (delta.isFinal) {
					void loadInsights(selectedRoot);
					setLiveTotals(null);
				}
			}
		});
		const unsubJob = subscribeJobUpdates((job) => {
			if (job.kind === "storage_scan" && job.status === "succeeded") {
				void loadInsights(selectedRoot);
				setLiveTotals(null);
			}
		});
		return () => {
			unsubDelta();
			unsubJob();
		};
	}, [selectedRoot, loadInsights]);

	const activeScanJob = shell.jobs.find(
		(j) =>
			j.kind === "storage_scan" &&
			(j.status === "running" || j.status === "queued"),
	);

	const triggerScan = (rootPath: string, allowManualFuse = false) => {
		setSelectedRoot(rootPath);
		setFocusPath(rootPath);
		void rpc.request
			.startStorageScan({
				rootPath,
				basis: basis === "apparent" ? "apparent" : "allocated",
				allowManualFuse,
			})
			.then((res) => {
				if (!res.ok) shell.reportRpcError(res.error);
			});
	};

	const handleReveal = (path: string) => {
		if (path.includes("#other")) return;
		void rpc.request.revealInFileManager({ path }).then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	};

	const handleStage = async (paths: string[], confirmLargeCrossFs = false) => {
		const cleanPaths = paths.filter((p) => !p.includes("#other"));
		if (cleanPaths.length === 0 || staging) return;

		setStaging(true);
		try {
			const res = await rpc.request.stageStoragePaths({
				paths: cleanPaths,
				confirmLargeCrossFs,
			});
			if (res.ok) {
				setExdevConfirm(null);
				return;
			}
			const outcome = resolveApplyErrorOutcome(res.error);
			if (outcome.kind === "confirm-large-cross-fs") {
				setExdevConfirm({
					paths: cleanPaths,
					crossFsBytes: outcome.crossFsBytes,
				});
				return;
			}
			shell.reportRpcError(
				outcome.kind === "report" ||
					outcome.kind === "low-space-snapshot-fallback"
					? outcome.error
					: res.error,
			);
		} finally {
			setStaging(false);
		}
	};

	const handleCopyPath = async (path: string) => {
		try {
			await navigator.clipboard.writeText(path);
			setCopiedPath(path);
			window.setTimeout(() => {
				setCopiedPath((prev) => (prev === path ? null : prev));
			}, 1400);
		} catch {
			// Ignore clipboard failures in restricted views.
		}
	};

	const handleInspectSubvolumes = async () => {
		setSubvolModalOpen(true);
		setSubvolLoading(true);
		const res = await rpc.request.inspectBtrfsSubvolumes({
			mountPath: selectedRoot,
		});
		setSubvolLoading(false);
		if (res.ok) {
			setSubvolumes(res.data);
		} else {
			shell.reportRpcError(res.error);
		}
	};

	const currentNode = useMemo(() => {
		if (!treemapTree) return null;
		return findNodeByPath(treemapTree, focusPath) ?? treemapTree;
	}, [treemapTree, focusPath]);

	const nodeValue = useCallback(
		(node: StorageNode) =>
			basis === "apparent" ? node.apparentBytes : node.sizeBytes,
		[basis],
	);

	const treemapRects = useMemo(() => {
		const children = currentNode?.children ?? [];
		return computeSquarifiedTreemap(
			children.map((c, idx) => ({
				id: c.path,
				value: Math.max(0, nodeValue(c)),
				node: c,
				color: isSyntheticOtherNode(c)
					? "var(--treemap-8)"
					: (TREEMAP_COLORS[idx % TREEMAP_COLORS.length] ?? "var(--treemap-1)"),
			})),
			720,
			420,
		);
	}, [currentNode, nodeValue]);

	const breadcrumbSegments = useMemo(() => {
		if (!treemapTree) return [];
		const base = treemapTree.path;
		if (focusPath === base || !focusPath.startsWith(base)) {
			return [{ label: base, path: base }];
		}
		const rel = focusPath.slice(base.length).replace(/^\/+/, "");
		if (!rel) return [{ label: base, path: base }];
		const parts = rel.split("/").filter(Boolean);
		const out = [{ label: base, path: base }];
		let acc = base === "/" ? "" : base;
		for (const part of parts) {
			acc = `${acc}/${part}`;
			out.push({ label: part, path: acc });
		}
		return out;
	}, [treemapTree, focusPath]);

	const currentMountInfo = shell.capabilities?.mounts.find(
		(m) => m.mountPoint === selectedRoot,
	);
	const isBtrfsMount = currentMountInfo?.normalizedFs === "btrfs";
	const totalDisplayBytes =
		liveTotals?.bytes ??
		(basis === "apparent"
			? (insights?.apparentTotalBytes ?? 0)
			: (insights?.totalBytes ?? 0));

	const parentBreadcrumbPath =
		breadcrumbSegments.length > 1
			? breadcrumbSegments[breadcrumbSegments.length - 2]?.path
			: undefined;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: storage page exposes scan, basis, and navigation context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "st-page-scan",
							label: activeScanJob
								? "Scanning Drive..."
								: `Scan ${selectedRoot}`,
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: Boolean(activeScanJob),
							onSelect: () => triggerScan(selectedRoot),
						},
						...(parentBreadcrumbPath
							? [
									{
										id: "st-page-up",
										label: "Go Up to Parent Folder",
										icon: <ArrowUp className="h-3.5 w-3.5" />,
										onSelect: () => setFocusPath(parentBreadcrumbPath),
									},
								]
							: []),
						{ type: "separator", id: "st-page-sep-basis" },
						{
							id: "st-page-basis-allocated",
							label: "Size Basis: Disk Used (Allocated)",
							checked: basis === "allocated",
							onSelect: () => setBasis("allocated"),
						},
						{
							id: "st-page-basis-apparent",
							label: "Size Basis: File Size (Apparent)",
							checked: basis === "apparent",
							onSelect: () => setBasis("apparent"),
						},
						...(treemapTree
							? [
									{ type: "separator" as const, id: "st-page-sep-tab" },
									{
										id: "st-page-tab-folders",
										label: "Show Folders Tab",
										checked: rightTab === "folders",
										onSelect: () => setRightTab("folders"),
									},
									{
										id: "st-page-tab-large",
										label: "Show Largest Files Tab",
										checked: rightTab === "large",
										onSelect: () => setRightTab("large"),
									},
								]
							: []),
						{ type: "separator", id: "st-page-sep-tools" },
						{
							id: "st-page-excluded",
							label: `Skipped Drives (${shell.capabilities?.excludedMounts.length ?? 0})`,
							icon: <HardDrive className="h-3.5 w-3.5" />,
							onSelect: () => setExcludedOpen(true),
						},
						...(isBtrfsMount
							? [
									{
										id: "st-page-btrfs",
										label: "Inspect Btrfs Subvolumes",
										icon: <Layers className="h-3.5 w-3.5" />,
										onSelect: () => void handleInspectSubvolumes(),
									},
								]
							: []),
					],
					{
						ariaLabel: "Storage page menu",
						includeGlobal: true,
					},
				)
			}
			className="space-y-4"
		>
			{/* Top Root / Basis / Action Bar */}
			<PanelCard className="flex flex-wrap items-center justify-between gap-3 py-3">
				<div className="flex flex-wrap items-center gap-2">
					{rootPresets.map((preset) => (
						<Button
							key={preset.path}
							size="sm"
							variant={selectedRoot === preset.path ? "primary" : "secondary"}
							onClick={() => setSelectedRoot(preset.path)}
							onContextMenu={(e) =>
								openContextMenu(
									e,
									[
										{
											id: `st-drive-select-${preset.path}`,
											label: `Select ${preset.label}`,
											icon: <HardDrive className="h-3.5 w-3.5" />,
											checked: selectedRoot === preset.path,
											onSelect: () => setSelectedRoot(preset.path),
										},
										{
											id: `st-drive-scan-${preset.path}`,
											label: `Scan ${preset.path}`,
											icon: <RefreshCw className="h-3.5 w-3.5" />,
											disabled: Boolean(activeScanJob),
											onSelect: () => triggerScan(preset.path),
										},
										...(preset.fsType === "btrfs"
											? [
													{
														id: `st-drive-btrfs-${preset.path}`,
														label: "Inspect Btrfs Subvolumes",
														icon: <Layers className="h-3.5 w-3.5" />,
														onSelect: () => {
															setSelectedRoot(preset.path);
															void handleInspectSubvolumes();
														},
													},
												]
											: []),
									],
									{ ariaLabel: `${preset.label} actions` },
								)
							}
						>
							<HardDrive className="h-3.5 w-3.5" />
							<span>{preset.label}</span>
							<span className="font-mono text-xs opacity-85">
								({preset.fsType})
							</span>
						</Button>
					))}

					<Button
						size="sm"
						variant="outline"
						onClick={() => setExcludedOpen(true)}
					>
						Skipped Drives ({shell.capabilities?.excludedMounts.length ?? 0})
					</Button>

					{isBtrfsMount && (
						<Button
							size="sm"
							variant="outline"
							onClick={() => void handleInspectSubvolumes()}
						>
							<Layers className="h-3.5 w-3.5" />
							Btrfs Subvolumes
						</Button>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl
						size="sm"
						ariaLabel="Size accounting basis"
						value={basis}
						onValueChange={setBasis}
						options={[
							{
								value: "allocated",
								label: "Disk Used",
								title: "Actual space used on disk (allocated)",
							},
							{
								value: "apparent",
								label: "File Size",
								title: "Logical file size (apparent)",
							},
						]}
					/>

					<Button
						size="sm"
						variant="primary"
						disabled={Boolean(activeScanJob)}
						onClick={() => triggerScan(selectedRoot)}
					>
						<RefreshCw className="h-3.5 w-3.5" />
						{activeScanJob ? "Scanning..." : "Scan Drive"}
					</Button>
				</div>
			</PanelCard>

			{/* Summary Strip & Breadcrumbs */}
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
				<div className="flex flex-wrap items-center gap-1 text-[var(--ink-muted)]">
					{breadcrumbSegments.map((seg, i) => (
						<span key={seg.path} className="inline-flex items-center gap-1">
							{i > 0 && <ChevronRight className="h-3 w-3" />}
							<button
								type="button"
								onClick={() => setFocusPath(seg.path)}
								onContextMenu={(e) =>
									openContextMenu(
										e,
										[
											{
												id: `st-bc-open-${seg.path}`,
												label: `Open ${seg.label}`,
												icon: <FolderOpen className="h-3.5 w-3.5" />,
												onSelect: () => setFocusPath(seg.path),
											},
											{
												id: `st-bc-copy-${seg.path}`,
												label: "Copy Path",
												icon: <Copy className="h-3.5 w-3.5" />,
												onSelect: () => void handleCopyPath(seg.path),
											},
											{
												id: `st-bc-reveal-${seg.path}`,
												label: "Reveal in File Manager",
												icon: <FolderOpen className="h-3.5 w-3.5" />,
												onSelect: () => handleReveal(seg.path),
											},
										],
										{ ariaLabel: `${seg.label} breadcrumb actions` },
									)
								}
								className="rounded px-1.5 py-0.5 font-mono text-xs hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
							>
								{seg.label}
							</button>
						</span>
					))}
				</div>

				<div className="flex flex-wrap items-center gap-3 tabular">
					<span className="text-xs text-[var(--ink-muted)]">
						Total:{" "}
						<strong className="font-mono font-semibold text-[var(--ink-primary)]">
							<PruneNumberFlow
								value={Number((totalDisplayBytes / 1024 ** 3).toFixed(2))}
								reducedMotion={shell.settings?.reducedMotion}
							/>{" "}
							GB
						</strong>
					</span>
					{(liveTotals?.eacces ?? insights?.eaccesCount ?? 0) > 0 && (
						<Badge tone="warn">
							{liveTotals?.eacces ?? insights?.eaccesCount} restricted (no
							permission)
						</Badge>
					)}
					{insights?.btrfsSnapshotsActive && (
						<StatusIndicator tone="info">
							Btrfs Snapshots Excluded
						</StatusIndicator>
					)}
				</div>
			</div>

			{/* First-run / Scanning / Empty State */}
			{!treemapTree && activeScanJob && (
				<PanelCard scanning className="p-8 text-center">
					<p className="text-xs font-medium text-[var(--ink-primary)]">
						Scanning{" "}
						<code className="font-mono text-[var(--accent-prune)]">
							{selectedRoot}
						</code>
						...
					</p>
					{liveTotals && (
						<p className="mt-1.5 font-mono text-xs text-[var(--ink-muted)] tabular">
							{liveTotals.files.toLocaleString()} items scanned (
							{formatBytes(liveTotals.bytes)})
						</p>
					)}
				</PanelCard>
			)}

			{!treemapTree && !activeScanJob && (
				<PanelCard className="p-8 text-center">
					<p className="text-xs text-[var(--ink-muted)]">
						No scan results saved yet for{" "}
						<code className="font-mono text-[var(--ink-primary)]">
							{selectedRoot}
						</code>
						.
					</p>
					<Button
						className="mt-3"
						variant="primary"
						onClick={() => triggerScan(selectedRoot)}
					>
						Scan {selectedRoot}
					</Button>
				</PanelCard>
			)}

			{/* 65% / 35% Split Workspace */}
			{treemapTree && (
				<div className="grid grid-cols-1 gap-4 xl:grid-cols-[1.85fr_1fr]">
					{/* Left 65% Squarified Treemap */}
					<PanelCard
						scanning={Boolean(activeScanJob)}
						className="flex flex-col"
					>
						<div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
							<span>
								Disk Usage Map (
								{basis === "allocated" ? "Disk Used" : "File Size"}): click a
								folder to open
							</span>
							<span className="inline-flex items-center gap-2 truncate font-mono">
								{hoveredNode ? (
									<>
										<span className="truncate">{hoveredNode.name}</span>
										<span className="text-[var(--ink-primary)] tabular">
											{formatBytes(nodeValue(hoveredNode))}
										</span>
									</>
								) : (
									<span>{currentNode?.name ?? selectedRoot}</span>
								)}
							</span>
						</div>

						<div className="relative aspect-[16/9] w-full overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)]">
							<svg
								viewBox="0 0 720 420"
								className="h-full w-full select-none"
								role="img"
								aria-label="Storage Treemap"
							>
								<defs>
									{treemapRects.map((rect, idx) => (
										<clipPath
											key={`clip-${rect.item.node.path}`}
											id={`tm-clip-${idx}`}
										>
											<rect
												x={rect.x + 6}
												y={rect.y + 4}
												width={Math.max(0, rect.w - 12)}
												height={Math.max(0, rect.h - 8)}
												rx={2}
											/>
										</clipPath>
									))}
								</defs>
								{treemapRects.map((rect, idx) => {
									const node = rect.item.node;
									const synthetic = isSyntheticOtherNode(node);
									const showLabel = rect.w >= 76 && rect.h >= 36;
									const activateTreemapNode = () => {
										if (synthetic) {
											setRightTab("folders");
											return;
										}
										shell.inspectTarget(
											{
												title: node.name,
												subtitle: node.path,
												riskBadge: node.isSubvolume
													? "Btrfs Subvolume"
													: formatAccountingBasis(basis),
												inspector: {
													paths: [node.path],
													accountingBasis: basis,
													timestamp: Date.now(),
												},
											},
											false,
										);
										if (node.isDir && (node.children?.length ?? 0) > 0) {
											setFocusPath(node.path);
										}
									};
									const isSystemPath =
										selectedRoot === "/" && !node.path.startsWith("/home/");
									return (
										// biome-ignore lint/a11y/useSemanticElements: SVG treemap rect requires <g>
										<g
											key={node.path}
											role="button"
											tabIndex={0}
											aria-label={`${node.name}: ${formatBytes(nodeValue(node))}`}
											onMouseEnter={() => setHoveredNode(node)}
											onMouseLeave={() => setHoveredNode(null)}
											onClick={activateTreemapNode}
											onContextMenu={(e) => {
												if (synthetic) {
													openContextMenu(
														e,
														[
															{
																id: `tm-other-${node.path}`,
																label: "View Smaller Items in Folders List",
																icon: <FileSearch className="h-3.5 w-3.5" />,
																onSelect: () => setRightTab("folders"),
															},
														],
														{ ariaLabel: "Smaller items actions" },
													);
													return;
												}
												openContextMenu(
													e,
													[
														...(node.isDir && (node.children?.length ?? 0) > 0
															? [
																	{
																		id: `tm-open-${node.path}`,
																		label: `Open Folder (${node.name})`,
																		icon: (
																			<FolderOpen className="h-3.5 w-3.5" />
																		),
																		onSelect: () => setFocusPath(node.path),
																	},
																]
															: []),
														{
															id: `tm-inspect-${node.path}`,
															label: "Inspect Details & Logs",
															icon: <Info className="h-3.5 w-3.5" />,
															onSelect: () =>
																shell.inspectTarget({
																	title: node.name,
																	subtitle: node.path,
																	riskBadge: node.isSubvolume
																		? "Btrfs Subvolume"
																		: formatAccountingBasis(basis),
																	inspector: {
																		paths: [node.path],
																		accountingBasis: basis,
																		timestamp: Date.now(),
																	},
																}),
														},
														{
															id: `tm-copy-${node.path}`,
															label: "Copy Path",
															icon: <Copy className="h-3.5 w-3.5" />,
															onSelect: () => void handleCopyPath(node.path),
														},
														{
															id: `tm-reveal-${node.path}`,
															label: "Reveal in File Manager",
															icon: <FolderOpen className="h-3.5 w-3.5" />,
															onSelect: () => handleReveal(node.path),
														},
														...(!isSystemPath
															? [
																	{
																		type: "separator" as const,
																		id: `tm-sep-${node.path}`,
																	},
																	{
																		id: `tm-trash-${node.path}`,
																		label: "Move to Prune Trash",
																		icon: <Trash2 className="h-3.5 w-3.5" />,
																		tone: "danger" as const,
																		disabled: staging,
																		onSelect: () =>
																			void handleStage([node.path]),
																	},
																]
															: []),
													],
													{ ariaLabel: `${node.name} treemap actions` },
												);
											}}
											onKeyDown={(e) => {
												if (e.key === "Enter" || e.key === " ") {
													e.preventDefault();
													activateTreemapNode();
												}
											}}
											className="cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
										>
											<rect
												x={rect.x + 1.5}
												y={rect.y + 1.5}
												width={Math.max(0, rect.w - 3)}
												height={Math.max(0, rect.h - 3)}
												rx={4}
												fill={rect.item.color}
												fillOpacity={
													hoveredNode?.path === node.path ? 0.96 : 0.88
												}
												stroke={
													node.isSubvolume
														? "var(--treemap-btrfs-boundary)"
														: "var(--treemap-stroke)"
												}
												strokeWidth={node.isSubvolume ? 2 : 1}
												strokeDasharray={node.isSubvolume ? "4 2" : undefined}
											/>
											{showLabel && (
												<g clipPath={`url(#tm-clip-${idx})`}>
													<text
														x={rect.x + 8}
														y={rect.y + 19}
														fill="var(--treemap-ink)"
														fontSize="12"
														fontWeight="600"
													>
														{node.name}
													</text>
													{rect.h >= 48 && (
														<text
															x={rect.x + 8}
															y={rect.y + 36}
															fill="var(--treemap-ink-muted)"
															fontSize="12"
															fontFamily="var(--font-mono)"
														>
															{formatBytes(nodeValue(node))}
														</text>
													)}
												</g>
											)}
										</g>
									);
								})}
							</svg>
						</div>
					</PanelCard>

					{/* Right 35% Tabbed Folders & Top 100 Large Files */}
					<PanelCard className="flex min-h-[420px] flex-col">
						<Tabs
							value={rightTab}
							onValueChange={(v) => setRightTab(v as "folders" | "large")}
							className="flex flex-1 flex-col"
						>
							<TabsList className="w-full justify-start">
								<TabsTrigger value="folders">
									Folders ({currentNode?.children?.length ?? 0})
								</TabsTrigger>
								<TabsTrigger value="large">
									Largest Files ({insights?.largeFiles.length ?? 0})
								</TabsTrigger>
							</TabsList>

							<TabsContent
								value="folders"
								className="mt-3 max-h-[380px] flex-1 space-y-1.5 overflow-y-auto pr-1"
							>
								{(currentNode?.children ?? []).length === 0 ? (
									<p className="py-6 text-center text-xs text-[var(--ink-muted)]">
										No subfolders or files to display here.
									</p>
								) : (
									(currentNode?.children ?? []).map((child) => {
										const synthetic = isSyntheticOtherNode(child);
										const isSystemPath =
											selectedRoot === "/" && !child.path.startsWith("/home/");
										return (
											// biome-ignore lint/a11y/noStaticElementInteractions: folder row exposes inspect/copy/reveal/trash context menu
											<div
												key={child.path}
												onContextMenu={(e) => {
													if (synthetic) return;
													openContextMenu(
														e,
														[
															...(child.isDir
																? [
																		{
																			id: `fld-open-${child.path}`,
																			label: `Open ${child.name}`,
																			icon: (
																				<FolderOpen className="h-3.5 w-3.5" />
																			),
																			onSelect: () => setFocusPath(child.path),
																		},
																	]
																: []),
															{
																id: `fld-inspect-${child.path}`,
																label: "Inspect Details & Logs",
																icon: <Info className="h-3.5 w-3.5" />,
																onSelect: () =>
																	shell.inspectTarget({
																		title: child.name,
																		subtitle: child.path,
																		inspector: {
																			paths: [child.path],
																			accountingBasis: basis,
																			timestamp: Date.now(),
																		},
																	}),
															},
															{
																id: `fld-copy-${child.path}`,
																label: "Copy Path",
																icon: <Copy className="h-3.5 w-3.5" />,
																onSelect: () => void handleCopyPath(child.path),
															},
															{
																id: `fld-reveal-${child.path}`,
																label: "Reveal in File Manager",
																icon: <FolderOpen className="h-3.5 w-3.5" />,
																onSelect: () => handleReveal(child.path),
															},
															...(!isSystemPath
																? [
																		{
																			type: "separator" as const,
																			id: `fld-sep-${child.path}`,
																		},
																		{
																			id: `fld-trash-${child.path}`,
																			label: "Move to Prune Trash",
																			icon: <Trash2 className="h-3.5 w-3.5" />,
																			tone: "danger" as const,
																			disabled: staging,
																			onSelect: () =>
																				void handleStage([child.path]),
																		},
																	]
																: []),
														],
														{ ariaLabel: `${child.name} folder actions` },
													);
												}}
												className="prune-row flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs"
											>
												<button
													type="button"
													onClick={() => {
														if (!synthetic && child.isDir) {
															setFocusPath(child.path);
														}
														if (!synthetic) {
															shell.inspectTarget({
																title: child.name,
																subtitle: child.path,
																inspector: {
																	paths: [child.path],
																	accountingBasis: basis,
																	timestamp: Date.now(),
																},
															});
														}
													}}
													className="min-w-0 flex-1 text-left cursor-pointer"
												>
													<div className="flex items-center gap-2 truncate font-medium text-[var(--ink-primary)]">
														<span className="truncate">{child.name}</span>
														{child.isSubvolume && (
															<StatusIndicator tone="info" className="shrink-0">
																Subvolume
															</StatusIndicator>
														)}
														{synthetic && (
															<span className="shrink-0 text-xs font-normal text-[var(--ink-muted)]">
																Smaller items
															</span>
														)}
													</div>
													<div className="flex items-center gap-2.5 tabular font-mono text-xs text-[var(--ink-muted)]">
														<span>{formatBytes(nodeValue(child))}</span>
														<span>{child.itemCount} items</span>
													</div>
												</button>

												{!synthetic && (
													<div className="flex shrink-0 items-center gap-1">
														<Button
															size="sm"
															variant="ghost"
															title="Reveal in File Manager"
															aria-label={`Reveal ${child.name} in file manager`}
															onClick={() => handleReveal(child.path)}
														>
															<FolderOpen className="h-3.5 w-3.5" />
														</Button>
														{!isSystemPath && (
															<Button
																size="sm"
																variant="ghost"
																disabled={staging}
																title="Move to Prune Trash (recoverable)"
																aria-label={`Move ${child.name} to Prune Trash`}
																onClick={() => void handleStage([child.path])}
															>
																<Trash2 className="h-3.5 w-3.5 text-[var(--signal-warn)]" />
															</Button>
														)}
													</div>
												)}
											</div>
										);
									})
								)}
							</TabsContent>

							<TabsContent
								value="large"
								className="mt-3 max-h-[380px] flex-1 space-y-1.5 overflow-y-auto pr-1"
							>
								{(insights?.largeFiles ?? []).length === 0 ? (
									<p className="py-6 text-center text-xs text-[var(--ink-muted)]">
										No files 50 MB or larger found in {selectedRoot}.
									</p>
								) : (
									(insights?.largeFiles ?? []).map((f: LargeFileEntry) => (
										// biome-ignore lint/a11y/noStaticElementInteractions: large file row exposes inspect/copy/reveal/trash context menu
										<div
											key={f.path}
											onContextMenu={(e) => {
												const fileName = f.path.split("/").pop() ?? f.path;
												openContextMenu(
													e,
													[
														{
															id: `lf-inspect-${f.path}`,
															label: "Inspect File Details",
															icon: <Info className="h-3.5 w-3.5" />,
															onSelect: () =>
																shell.inspectTarget({
																	title: fileName,
																	subtitle: f.path,
																	inspector: {
																		paths: [f.path],
																		accountingBasis: basis,
																		timestamp: Date.now(),
																	},
																}),
														},
														{
															id: `lf-copy-${f.path}`,
															label: "Copy File Path",
															icon: <Copy className="h-3.5 w-3.5" />,
															onSelect: () => void handleCopyPath(f.path),
														},
														{
															id: `lf-reveal-${f.path}`,
															label: "Reveal in File Manager",
															icon: <FolderOpen className="h-3.5 w-3.5" />,
															onSelect: () => handleReveal(f.path),
														},
														...(f.writable
															? [
																	{
																		type: "separator" as const,
																		id: `lf-sep-${f.path}`,
																	},
																	{
																		id: `lf-trash-${f.path}`,
																		label: "Move to Prune Trash",
																		icon: <Trash2 className="h-3.5 w-3.5" />,
																		tone: "danger" as const,
																		disabled: staging,
																		onSelect: () => void handleStage([f.path]),
																	},
																]
															: []),
													],
													{ ariaLabel: `${fileName} actions` },
												);
											}}
											className="prune-row flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs"
										>
											<button
												type="button"
												onClick={() =>
													shell.inspectTarget({
														title: f.path.split("/").pop() ?? f.path,
														subtitle: f.path,
														inspector: {
															paths: [f.path],
															accountingBasis: basis,
															timestamp: Date.now(),
														},
													})
												}
												className="min-w-0 flex-1 text-left cursor-pointer"
											>
												<div className="truncate font-medium text-[var(--ink-primary)]">
													{f.path.split("/").pop()}
												</div>
												<div className="truncate font-mono text-xs text-[var(--ink-muted)]">
													{f.path}
												</div>
												<div className="tabular font-mono text-xs text-[var(--ink-muted)]">
													{formatBytes(
														basis === "apparent"
															? f.apparentBytes
															: f.sizeBytes,
													)}
												</div>
											</button>
											<div className="flex shrink-0 items-center gap-1">
												<Button
													size="sm"
													variant="ghost"
													title="Copy Path"
													aria-label={`Copy path for ${f.path.split("/").pop() ?? f.path}`}
													onClick={() => void handleCopyPath(f.path)}
												>
													{copiedPath === f.path ? (
														<Check className="h-3.5 w-3.5 text-[var(--signal-ok)]" />
													) : (
														<Copy className="h-3.5 w-3.5" />
													)}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													title="Reveal in File Manager"
													aria-label={`Reveal ${f.path.split("/").pop() ?? f.path} in file manager`}
													onClick={() => handleReveal(f.path)}
												>
													<FolderOpen className="h-3.5 w-3.5" />
												</Button>
												{f.writable && (
													<Button
														size="sm"
														variant="ghost"
														disabled={staging}
														title="Move to Prune Trash (recoverable)"
														aria-label={`Move ${f.path.split("/").pop() ?? f.path} to Prune Trash`}
														onClick={() => void handleStage([f.path])}
													>
														<Trash2 className="h-3.5 w-3.5 text-[var(--signal-warn)]" />
													</Button>
												)}
											</div>
										</div>
									))
								)}
							</TabsContent>
						</Tabs>
					</PanelCard>
				</div>
			)}

			{/* Excluded & Manual-FUSE Mounts Popover/Modal */}
			<ModalSheet
				open={excludedOpen}
				onOpenChange={setExcludedOpen}
				title="Skipped & External Drives"
				description="System virtual folders, network drives, Snap packages, and FUSE drives are skipped during automatic scans so scans stay fast and accurate."
			>
				<div className="space-y-2">
					{(shell.capabilities?.excludedMounts ?? []).length === 0 ? (
						<p className="text-xs text-[var(--ink-muted)]">
							No skipped drives found.
						</p>
					) : (
						(shell.capabilities?.excludedMounts ?? []).map((m) => (
							<div
								key={`${m.mountPoint}-${m.fsType}`}
								className="prune-row flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2.5 text-xs"
							>
								<div className="min-w-0 select-text">
									<div className="font-mono font-medium text-[var(--ink-primary)]">
										{m.mountPoint}
									</div>
									<div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-[var(--ink-muted)]">
										<span>{m.fsType}</span>
										<span>
											{m.classification === "manual-fuse"
												? "Manual scan only"
												: "Automatically skipped"}
										</span>
										{m.excludeReason && <span>{m.excludeReason}</span>}
									</div>
								</div>
								{m.classification === "manual-fuse" && (
									<Button
										size="sm"
										variant="outline"
										onClick={() => {
											setExcludedOpen(false);
											triggerScan(m.mountPoint, true);
										}}
									>
										Scan Anyway
									</Button>
								)}
							</div>
						))
					)}
				</div>
			</ModalSheet>

			{/* Btrfs Subvolume Inspector Modal */}
			<ModalSheet
				open={subvolModalOpen}
				onOpenChange={setSubvolModalOpen}
				title={`Btrfs Subvolumes (${selectedRoot})`}
				description="Backup snapshots are automatically excluded from storage totals so shared data isn't counted twice."
			>
				{subvolLoading ? (
					<p className="text-xs text-[var(--ink-muted)]">
						Loading Btrfs subvolume list...
					</p>
				) : subvolumes.length === 0 ? (
					<p className="text-xs text-[var(--ink-muted)]">
						No Btrfs subvolumes found.
					</p>
				) : (
					<div className="space-y-1.5">
						{subvolumes.map((sv) => (
							<div
								key={sv.id}
								className="prune-row flex items-center justify-between rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-1.5 text-xs"
							>
								<div className="font-mono text-[var(--ink-primary)] select-text">
									ID {sv.id}: {sv.path}
								</div>
								<StatusIndicator tone={sv.isSnapshot ? "info" : "neutral"}>
									{sv.isSnapshot ? "Snapshot (Excluded)" : "Included"}
								</StatusIndicator>
							</div>
						))}
					</div>
				)}
			</ModalSheet>

			{/* EXDEV > 1 GB Pre-Flight Confirmation Modal */}
			<ModalSheet
				open={Boolean(exdevConfirm)}
				onOpenChange={(open) => {
					if (!open) setExdevConfirm(null);
				}}
				title="Confirm Moving Large Files Across Drives"
				description="These items are on a different drive or partition than Prune Trash, so they will be safely copied to Trash before removing the originals."
				footer={
					<>
						<Button
							variant="secondary"
							disabled={staging}
							onClick={() => setExdevConfirm(null)}
						>
							Cancel
						</Button>
						<Button
							variant="primary"
							disabled={staging}
							onClick={() =>
								exdevConfirm && void handleStage(exdevConfirm.paths, true)
							}
						>
							{staging
								? "Moving..."
								: `Move to Trash (${formatBytes(exdevConfirm?.crossFsBytes ?? 0)})`}
						</Button>
					</>
				}
			>
				<div className="flex items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] p-3 text-xs">
					<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--signal-warn)]" />
					<div>
						<div className="font-medium text-[var(--ink-primary)]">
							Moving Over 1 GB Across Drives (
							{formatBytes(exdevConfirm?.crossFsBytes ?? 0)})
						</div>
						<p className="mt-1 text-[var(--ink-muted)]">
							Verified at least 500 MB of free space in Prune Trash. Moved items
							remain recoverable until you permanently delete them.
						</p>
					</div>
				</div>
				<div className="mt-3 flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
					<ShieldAlert className="h-3.5 w-3.5" />
					<span>No files have been changed yet.</span>
				</div>
			</ModalSheet>
		</div>
	);
}
