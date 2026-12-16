import { AlertTriangle, Fan, Pause, Play, Thermometer } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
	Area,
	AreaChart,
	CartesianGrid,
	Line,
	LineChart,
	ResponsiveContainer,
	Tooltip,
	XAxis,
	YAxis,
} from "recharts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";
import { rpc, subscribeTelemetry } from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import {
	formatBps,
	formatBytes,
	formatDurationMs,
} from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Badge,
	Button,
	PanelCard,
	Progress,
	PruneNumberFlow,
	SegmentedControl,
	StatusIndicator,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../shared-ui/primitives";

type TimeWindow = "5m" | "1h" | "24h" | "7d" | "30d";
const WINDOWS: TimeWindow[] = ["5m", "1h", "24h", "7d", "30d"];

function formatClock(ts: number, win: TimeWindow): string {
	const d = new Date(ts);
	if (win === "7d" || win === "30d") {
		return `${d.getMonth() + 1}/${d.getDate()}`;
	}
	return d.toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		second: win === "5m" ? "2-digit" : undefined,
	});
}

export function TelemetryPanel() {
	const shell = useAppShell();
	const [windowRange, setWindowRange] = useState<TimeWindow>("5m");
	const [paused, setPaused] = useState(false);
	const [history, setHistory] = useState<TelemetrySnapshot[]>([]);
	const [latest, setLatest] = useState<TelemetrySnapshot | null>(null);
	const [bottomTab, setBottomTab] = useState<"processes" | "systemd">(
		"processes",
	);

	const loadHistory = useCallback(async (win: TimeWindow) => {
		const res = await rpc.request.getTelemetryHistory({ window: win });
		if (res.ok) {
			setHistory(res.data);
			if (res.data.length > 0) {
				setLatest((prev) => res.data.at(-1) ?? prev);
			}
		}
	}, []);

	useEffect(() => {
		void loadHistory(windowRange);
	}, [windowRange, loadHistory]);

	useEffect(() => {
		void rpc.request.setTelemetryCadence({
			cadence: paused ? "hidden" : "active",
		});
		return () => {
			void rpc.request.setTelemetryCadence({ cadence: "background" });
		};
	}, [paused]);

	useEffect(() => {
		return subscribeTelemetry((snap) => {
			setLatest(snap);
			if (windowRange === "5m" || windowRange === "1h") {
				setHistory((prev) => [...prev.slice(-180), snap]);
			}
		});
	}, [windowRange]);

	const chartData = history.map((s) => ({
		ts: s.ts,
		label: formatClock(s.ts, windowRange),
		cpu: Number(s.cpuPct.toFixed(1)),
		memPct:
			s.memTotalBytes > 0
				? Number(((s.memUsedBytes / s.memTotalBytes) * 100).toFixed(1))
				: 0,
		psiCpu: s.psiCpuSome ?? 0,
		psiIo: s.psiIoSome ?? 0,
		diskReadKb: Math.round(s.diskReadBps / 1024),
		diskWriteKb: Math.round(s.diskWriteBps / 1024),
		netRxKb: Math.round(s.netRxBps / 1024),
		netTxKb: Math.round(s.netTxBps / 1024),
	}));

	const memAvailPct =
		latest && latest.memTotalBytes > 0
			? (latest.memAvailBytes / latest.memTotalBytes) * 100
			: 100;
	const memUsedPct =
		latest && latest.memTotalBytes > 0
			? (latest.memUsedBytes / latest.memTotalBytes) * 100
			: 0;
	const swapUsedPct =
		latest && latest.swapTotalBytes > 0
			? (latest.swapUsedBytes / latest.swapTotalBytes) * 100
			: 0;

	const tempC = latest ? Math.round(latest.tempMaxMc / 1000) : 0;
	const tempCritC = latest?.tempLimitMc
		? Math.round(latest.tempLimitMc / 1000)
		: 95;
	const tempTone =
		tempC >= tempCritC ? "danger" : tempC >= tempCritC - 10 ? "warn" : "ok";

	const TelemetryIcon = NAV_ICON_BY_ID.telemetry;

	return (
		<div className="space-y-4">
			{/* Window Switcher + Live Pause */}
			<PanelCard className="flex flex-wrap items-center justify-between gap-3 py-3">
				<div className="flex items-center gap-2.5">
					<TelemetryIcon className="h-4 w-4 text-[var(--accent-prune)] stroke-[1.5]" />
					<h1 className="text-sm font-semibold text-[var(--ink-primary)]">
						Live System Monitor
					</h1>
					<StatusIndicator tone={paused ? "warn" : "ok"}>
						{paused ? "Paused" : "Live (2s)"}
					</StatusIndicator>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl
						size="sm"
						ariaLabel="Telemetry time window"
						value={windowRange}
						onValueChange={setWindowRange}
						options={WINDOWS.map((w) => ({ value: w, label: w }))}
					/>

					<Button
						size="sm"
						variant={paused ? "primary" : "secondary"}
						onClick={() => setPaused((p) => !p)}
					>
						{paused ? (
							<>
								<Play className="h-3.5 w-3.5" />
								Resume
							</>
						) : (
							<>
								<Pause className="h-3.5 w-3.5" />
								Pause
							</>
						)}
					</Button>
				</div>
			</PanelCard>

			{/* Responsive Bento Grid */}
			<div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
				{/* CPU & Per-Core */}
				<PanelCard className="space-y-2">
					<div className="flex items-center justify-between text-xs">
						<span className="font-medium text-[var(--ink-primary)]">
							Processor (CPU)
						</span>
						<div className="flex items-center gap-2 tabular">
							<span className="font-mono text-sm font-semibold text-[var(--chart-cpu)]">
								<PruneNumberFlow
									value={Number((latest?.cpuPct ?? 0).toFixed(1))}
									reducedMotion={shell.settings?.reducedMotion}
								/>
								%
							</span>
							<span className="font-mono text-xs text-[var(--ink-muted)]">
								Load avg:{" "}
								{latest?.loadAvg.map((v) => v.toFixed(2)).join(" ") ?? "—"}
							</span>
						</div>
					</div>
					<div className="h-36 w-full">
						{chartData.length === 0 ? (
							<div className="flex h-full items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-xs text-[var(--ink-muted)]">
								Collecting live CPU samples...
							</div>
						) : (
							<ResponsiveContainer width="100%" height="100%">
								<AreaChart data={chartData}>
									<CartesianGrid
										stroke="var(--chart-grid)"
										strokeDasharray="3 3"
									/>
									<XAxis
										dataKey="label"
										tick={{ fontSize: 12, fill: "var(--ink-muted)" }}
										minTickGap={24}
									/>
									<YAxis
										domain={[0, 100]}
										tick={{ fontSize: 12, fill: "var(--ink-muted)" }}
										width={34}
									/>
									<Tooltip
										contentStyle={{
											backgroundColor: "var(--surface-elevated)",
											borderColor: "var(--border-default)",
											borderRadius: "var(--radius-control)",
											fontSize: "12px",
										}}
										labelStyle={{
											color: "var(--ink-primary)",
											fontWeight: 600,
										}}
										itemStyle={{ color: "var(--ink-muted)" }}
									/>
									<Area
										type="monotone"
										dataKey="cpu"
										stroke="var(--chart-cpu)"
										fill="var(--chart-cpu)"
										fillOpacity={0.18}
										isAnimationActive={false}
									/>
								</AreaChart>
							</ResponsiveContainer>
						)}
					</div>
					{(latest?.perCorePct.length ?? 0) > 0 && (
						<div className="space-y-1.5 pt-1">
							<div className="text-xs text-[var(--ink-muted)]">
								Per-core load ({latest?.perCorePct.length} cores)
							</div>
							<div className="grid grid-cols-4 gap-1 sm:grid-cols-8">
								{latest?.perCorePct
									.slice(0, 32)
									.map((pct, n) => ({ id: `cpu-core-${n}`, index: n, pct }))
									.map((core) => (
										<div
											key={core.id}
											title={`Core ${core.index}: ${core.pct.toFixed(0)}%`}
											className="h-1.5 w-full overflow-hidden rounded bg-[var(--surface-recessed)]"
										>
											<div
												className="h-full bg-[var(--chart-cpu)]"
												style={{ width: `${Math.min(100, core.pct)}%` }}
											/>
										</div>
									))}
							</div>
						</div>
					)}
				</PanelCard>

				{/* RAM, Swap & PSI */}
				<PanelCard className="space-y-3">
					<div className="flex items-center justify-between text-xs">
						<span className="font-medium text-[var(--ink-primary)]">
							Memory, Swap &amp; System Load
						</span>
						{memAvailPct < 10 && (
							<Badge tone="warn">Memory Running Low (&lt;10% free)</Badge>
						)}
					</div>

					<div className="space-y-2 tabular text-xs">
						<div>
							<div className="mb-1 flex justify-between text-xs">
								<span className="text-[var(--ink-muted)]">Memory (RAM)</span>
								<span className="font-mono">
									{formatBytes(latest?.memUsedBytes ?? 0)} /{" "}
									{formatBytes(latest?.memTotalBytes ?? 0)} (
									{memUsedPct.toFixed(0)}%)
								</span>
							</div>
							<Progress
								value={memUsedPct}
								barClassName="bg-[var(--chart-mem)]"
							/>
						</div>
						<div>
							<div className="mb-1 flex justify-between text-xs">
								<span className="text-[var(--ink-muted)]">Swap Space</span>
								<span className="font-mono">
									{formatBytes(latest?.swapUsedBytes ?? 0)} /{" "}
									{formatBytes(latest?.swapTotalBytes ?? 0)} (
									{swapUsedPct.toFixed(0)}%)
								</span>
							</div>
							<Progress
								value={swapUsedPct}
								barClassName="bg-[var(--signal-info)]"
							/>
						</div>
					</div>

					<div className="grid grid-cols-3 gap-2 pt-1 text-xs">
						{[
							{ label: "CPU Wait (PSI)", val: latest?.psiCpuSome },
							{ label: "Memory Wait (PSI)", val: latest?.psiMemSome },
							{ label: "Disk Wait (PSI)", val: latest?.psiIoSome },
						].map((p) => (
							<div
								key={p.label}
								title="Percentage of time tasks waited for this resource over the last 10 seconds"
								className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2"
							>
								<div className="text-xs text-[var(--ink-muted)]">{p.label}</div>
								<div className="mt-0.5 flex items-center justify-between font-mono text-xs tabular">
									<span>
										{p.val === null || p.val === undefined
											? "N/A"
											: `${p.val.toFixed(1)}%`}
									</span>
									{p.val !== null && p.val !== undefined && p.val > 10 && (
										<StatusIndicator tone="warn">&gt;10%</StatusIndicator>
									)}
								</div>
							</div>
						))}
					</div>
				</PanelCard>

				{/* Disk I/O & Net Rx/Tx */}
				<PanelCard className="space-y-2">
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
						<span className="font-medium text-[var(--ink-primary)]">
							Disk &amp; Network Activity (KB/s)
						</span>
						<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-xs text-[var(--ink-muted)] tabular">
							<span>Read {formatBps(latest?.diskReadBps ?? 0)}</span>
							<span>Write {formatBps(latest?.diskWriteBps ?? 0)}</span>
							<span>Down {formatBps(latest?.netRxBps ?? 0)}</span>
						</div>
					</div>
					<div className="h-36 w-full">
						{chartData.length === 0 ? (
							<div className="flex h-full items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-xs text-[var(--ink-muted)]">
								Collecting live I/O samples...
							</div>
						) : (
							<ResponsiveContainer width="100%" height="100%">
								<LineChart data={chartData}>
									<CartesianGrid
										stroke="var(--chart-grid)"
										strokeDasharray="3 3"
									/>
									<XAxis
										dataKey="label"
										tick={{ fontSize: 12, fill: "var(--ink-muted)" }}
										minTickGap={24}
									/>
									<YAxis
										tick={{ fontSize: 12, fill: "var(--ink-muted)" }}
										width={40}
									/>
									<Tooltip
										contentStyle={{
											backgroundColor: "var(--surface-elevated)",
											borderColor: "var(--border-default)",
											borderRadius: "var(--radius-control)",
											fontSize: "12px",
										}}
										labelStyle={{
											color: "var(--ink-primary)",
											fontWeight: 600,
										}}
										itemStyle={{ color: "var(--ink-muted)" }}
									/>
									<Line
										type="monotone"
										dataKey="diskReadKb"
										name="Disk Read"
										stroke="var(--chart-io)"
										dot={false}
										isAnimationActive={false}
									/>
									<Line
										type="monotone"
										dataKey="diskWriteKb"
										name="Disk Write"
										stroke="var(--signal-warn)"
										dot={false}
										isAnimationActive={false}
									/>
									<Line
										type="monotone"
										dataKey="netRxKb"
										name="Download"
										stroke="var(--chart-net)"
										dot={false}
										isAnimationActive={false}
									/>
								</LineChart>
							</ResponsiveContainer>
						)}
					</div>
				</PanelCard>

				{/* hwmon Thermals & Fans Strip */}
				<PanelCard className="flex flex-col justify-between space-y-3">
					<div className="flex items-center justify-between text-xs">
						<span className="font-medium text-[var(--ink-primary)]">
							Temperatures &amp; Fans
						</span>
						{tempTone === "danger" ? (
							<Badge tone="danger">
								<Thermometer className="h-3 w-3" />
								Peak {tempC}°C
								{latest?.tempLimitMc
									? ` / Limit ${Math.round(latest.tempLimitMc / 1000)}°C`
									: ""}
							</Badge>
						) : (
							<StatusIndicator tone={tempTone} icon={<Thermometer />}>
								Peak {tempC}°C
								{latest?.tempLimitMc
									? ` / Limit ${Math.round(latest.tempLimitMc / 1000)}°C`
									: ""}
							</StatusIndicator>
						)}
					</div>

					<div className="flex flex-wrap gap-2">
						{(latest?.fans ?? []).length === 0 ? (
							<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-2 text-xs text-[var(--ink-muted)]">
								No fan speed sensors reported by this hardware.
							</div>
						) : (
							latest?.fans?.map((fan) => (
								<div
									key={fan.label}
									className="inline-flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-2 text-xs tabular"
								>
									<Fan className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
									<span className="text-[var(--ink-muted)]">{fan.label}:</span>
									<span className="font-mono font-semibold text-[var(--ink-primary)]">
										{fan.rpm} RPM
									</span>
								</div>
							))
						)}
					</div>

					<div className="flex items-center justify-between rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-2 text-xs">
						<span className="text-[var(--ink-muted)]">
							System Log Size (Journal)
						</span>
						<div className="flex items-center gap-2 tabular font-mono">
							<span>{formatBytes(latest?.journalUsageBytes ?? 0)}</span>
							{(latest?.journalUsageBytes ?? 0) > 1024 ** 3 && (
								<Button
									size="sm"
									variant="outline"
									onClick={() => shell.navigate("cleaner")}
								>
									Clean Up Logs
								</Button>
							)}
						</div>
					</div>
				</PanelCard>
			</div>

			{/* Bottom Tabbed Table: Top 15 Processes & systemd Health */}
			<PanelCard>
				<Tabs
					value={bottomTab}
					onValueChange={(v) => setBottomTab(v as "processes" | "systemd")}
				>
					<TabsList>
						<TabsTrigger value="processes">
							Top 15 Running Apps &amp; Processes
						</TabsTrigger>
						<TabsTrigger value="systemd">
							Background Services ({latest?.failedUnits.length ?? 0} failed)
						</TabsTrigger>
					</TabsList>

					<TabsContent value="processes" className="mt-3 overflow-x-auto">
						<table className="w-full text-left text-xs tabular">
							<thead>
								<tr className="prune-row border-b border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
									<th className="py-1.5 pr-3">PID</th>
									<th className="py-1.5 pr-3">Process</th>
									<th className="py-1.5 pr-3 text-right">CPU %</th>
									<th className="py-1.5 pr-3 text-right">Mem %</th>
									<th className="py-1.5 text-right">Memory (RSS)</th>
								</tr>
							</thead>
							<tbody>
								{(latest?.topProcesses ?? []).length === 0 ? (
									<tr>
										<td
											colSpan={5}
											className="py-4 text-center text-[var(--ink-muted)]"
										>
											Loading running processes (updates every 5s)...
										</td>
									</tr>
								) : (
									latest?.topProcesses.map((p) => (
										<tr
											key={p.pid}
											className="prune-row border-b border-[var(--border-subtle)]/60"
										>
											<td className="py-1.5 pr-3 font-mono text-[var(--ink-muted)]">
												{p.pid}
											</td>
											<td className="py-1.5 pr-3 font-medium">{p.name}</td>
											<td className="py-1.5 pr-3 text-right font-mono">
												{p.cpuPct.toFixed(1)}%
											</td>
											<td className="py-1.5 pr-3 text-right font-mono text-[var(--ink-muted)]">
												{(p.memPct ?? 0).toFixed(1)}%
											</td>
											<td className="py-1.5 text-right font-mono">
												{formatBytes(p.rssBytes)}
											</td>
										</tr>
									))
								)}
							</tbody>
						</table>
					</TabsContent>

					<TabsContent value="systemd" className="mt-3 space-y-3 text-xs">
						<div className="flex flex-wrap items-center gap-3">
							<span className="text-xs text-[var(--ink-muted)] tabular">
								Startup Time:{" "}
								<strong className="font-medium text-[var(--ink-primary)]">
									{latest?.bootState === "booting"
										? "Still starting up"
										: formatDurationMs(latest?.bootTimeMs)}
								</strong>
							</span>
							{(latest?.failedUnits.length ?? 0) === 0 ? (
								<StatusIndicator tone="ok">
									All Services Healthy
								</StatusIndicator>
							) : (
								<>
									<Badge tone="danger">
										<AlertTriangle className="h-3 w-3" />
										{latest?.failedUnits.length} failed
									</Badge>
									{latest?.failedUnits.map((unit) => (
										<StatusIndicator
											key={unit}
											tone="danger"
											icon={<AlertTriangle />}
											textClassName="font-mono"
										>
											{unit}
										</StatusIndicator>
									))}
								</>
							)}
						</div>

						{(latest?.slowUnits ?? []).length > 0 && (
							<div className="space-y-1.5">
								<div className="text-xs font-medium text-[var(--ink-muted)]">
									Slowest Startup Services (systemd)
								</div>
								{latest?.slowUnits?.map((u) => {
									const maxMs = Math.max(1, latest.slowUnits?.[0]?.ms ?? u.ms);
									return (
										<div key={u.unit} className="space-y-0.5 tabular">
											<div className="flex justify-between font-mono text-xs">
												<span>{u.unit}</span>
												<span className="text-[var(--ink-muted)]">
													{formatDurationMs(u.ms)}
												</span>
											</div>
											<Progress value={(u.ms / maxMs) * 100} />
										</div>
									);
								})}
							</div>
						)}
					</TabsContent>
				</Tabs>
			</PanelCard>
		</div>
	);
}
