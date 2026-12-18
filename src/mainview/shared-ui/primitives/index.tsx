/**
 * @file primitives/index.tsx
 * @description Reusable UI primitive components, Radix wrappers, motion helpers, and reduced-motion hooks for Prune.
 * @architecture Built on Radix UI primitives, `motion/react`, `@number-flow/react`, and `./format` (`cn`), consumed by `shared-ui` and `features/*`.
 * @agent_note Motion helpers respect `SettingsDto["reducedMotion"]` precedence (`explicit > DOM dataset > OS preference`).
 */

import NumberFlow, { type NumberFlowProps } from "@number-flow/react";
import * as AccordionPrimitive from "@radix-ui/react-accordion";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import * as RadioGroupPrimitive from "@radix-ui/react-radio-group";
import * as ScrollAreaPrimitive from "@radix-ui/react-scroll-area";
import * as SeparatorPrimitive from "@radix-ui/react-separator";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { Check, ChevronDown, Copy, Terminal } from "lucide-react";
import { LayoutGroup, motion } from "motion/react";
import type React from "react";
import {
	createContext,
	forwardRef,
	useContext,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import type { SettingsDto } from "#shared/schemas/system.ts";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { useContextMenu } from "../ContextMenu";
import { cn } from "../format";

export const SPRING_TRANSITION = {
	type: "spring" as const,
	stiffness: 420,
	damping: 36,
	mass: 0.9,
};

export const MOTION_TOKEN_DEFAULTS = {
	microMs: 140,
	panelMs: 220,
	numberMs: 300,
	reducedMicroMs: 0,
	reducedPanelMs: 80,
	reducedNumberMs: 0,
	easeCubicBezier: [0.2, 0.8, 0.2, 1] as const,
	easeCssLabel: "cubic-bezier(0.2, 0.8, 0.2, 1)",
} as const;

function parseNonNegativeCssNumber(value: string): number | null {
	const trimmed = value.trim();
	if (!trimmed) return null;
	const parsed = Number(trimmed);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Reads a CSS `<time>` custom property in milliseconds, falling back on missing or invalid values.
 * @param tokenName - CSS custom property name (e.g. `"--duration-panel"`).
 * @param fallbackMs - Fallback duration in milliseconds when unavailable.
 * @returns Duration in milliseconds.
 */
export function readCssDurationMs(
	tokenName: string,
	fallbackMs: number,
): number {
	if (
		typeof document === "undefined" ||
		typeof getComputedStyle !== "function"
	) {
		return fallbackMs;
	}
	const raw = getComputedStyle(document.documentElement)
		.getPropertyValue(tokenName)
		.trim();
	if (!raw) return fallbackMs;
	if (raw.endsWith("ms")) {
		return parseNonNegativeCssNumber(raw.slice(0, -2)) ?? fallbackMs;
	}
	if (raw.endsWith("s")) {
		const seconds = parseNonNegativeCssNumber(raw.slice(0, -1));
		return seconds !== null ? seconds * 1000 : fallbackMs;
	}
	return parseNonNegativeCssNumber(raw) ?? fallbackMs;
}

/**
 * Validates a raw reduced-motion setting string from DOM dataset or storage.
 * @param value - Unknown raw value to validate.
 * @returns Validated `SettingsDto["reducedMotion"]` value, or `undefined`.
 */
export function parseReducedMotionSetting(
	value: unknown,
): SettingsDto["reducedMotion"] | undefined {
	if (value === "on" || value === "off" || value === "auto") {
		return value;
	}
	return undefined;
}

export function resolveReducedMotion(
	setting: SettingsDto["reducedMotion"] | undefined,
	osPrefersReduced: boolean,
): boolean {
	if (setting === "on") return true;
	if (setting === "off") return false;
	return osPrefersReduced;
}

/** Resolves effective reduced-motion preference with precedence: explicit > DOM attribute > OS preference. */
export function resolveReducedMotionPrecedence(
	explicitSetting: SettingsDto["reducedMotion"] | undefined,
	domSettingRaw: unknown,
	osPrefersReduced: boolean,
): boolean {
	const effective = explicitSetting ?? parseReducedMotionSetting(domSettingRaw);
	return resolveReducedMotion(effective, osPrefersReduced);
}

export function useReducedMotionPreference(
	explicitSetting?: SettingsDto["reducedMotion"],
): boolean {
	const [domSetting, setDomSetting] = useState<
		SettingsDto["reducedMotion"] | undefined
	>(() => {
		if (typeof document === "undefined") return explicitSetting;
		return (
			parseReducedMotionSetting(
				document.documentElement.dataset.reducedMotion,
			) ?? explicitSetting
		);
	});
	const [osReduced, setOsReduced] = useState<boolean>(() => {
		if (typeof window === "undefined" || !window.matchMedia) return false;
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	});

	useEffect(() => {
		if (typeof window === "undefined" || !window.matchMedia) return;
		const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
		setOsReduced(mq.matches);
		const onChange = (ev: MediaQueryListEvent) => setOsReduced(ev.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	useEffect(() => {
		if (explicitSetting !== undefined) {
			setDomSetting(explicitSetting);
			return;
		}
		if (typeof document === "undefined") return;
		const readAttr = () => {
			const parsed = parseReducedMotionSetting(
				document.documentElement.dataset.reducedMotion,
			);
			if (parsed) {
				setDomSetting(parsed);
			}
		};
		readAttr();
		const observer = new MutationObserver(readAttr);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-reduced-motion"],
		});
		return () => observer.disconnect();
	}, [explicitSetting]);

	return resolveReducedMotionPrecedence(explicitSetting, domSetting, osReduced);
}

export function useTokenDurationSec(
	tokenName: string,
	fallbackSec: number,
): number {
	const reduced = useReducedMotionPreference();
	const [sec, setSec] = useState<number>(
		() => readCssDurationMs(tokenName, fallbackSec * 1000) / 1000,
	);

	useEffect(() => {
		const ms = readCssDurationMs(tokenName, fallbackSec * 1000);
		setSec(reduced && tokenName === "--duration-micro" ? 0 : ms / 1000);
	}, [tokenName, fallbackSec, reduced]);

	return sec;
}

export function PruneNumberFlow({
	reducedMotion,
	...props
}: NumberFlowProps & {
	reducedMotion?: SettingsDto["reducedMotion"];
}) {
	const isReduced = useReducedMotionPreference(reducedMotion);
	const durationMs = isReduced
		? 0
		: readCssDurationMs("--duration-number", MOTION_TOKEN_DEFAULTS.numberMs);

	return (
		<NumberFlow
			{...props}
			respectMotionPreference={false}
			animated={!isReduced && durationMs > 0}
			transformTiming={{
				duration: durationMs,
				easing: MOTION_TOKEN_DEFAULTS.easeCssLabel,
			}}
			spinTiming={{
				duration: durationMs,
				easing: MOTION_TOKEN_DEFAULTS.easeCssLabel,
			}}
			opacityTiming={{
				duration: Math.max(0, Math.round(durationMs * 0.6)),
				easing: "ease-out",
			}}
		/>
	);
}

export const Button = forwardRef<
	HTMLButtonElement,
	React.ButtonHTMLAttributes<HTMLButtonElement> & {
		variant?: "primary" | "secondary" | "ghost" | "danger" | "outline";
		size?: "sm" | "md";
	}
>(({ className, variant = "secondary", size = "md", ...props }, ref) => (
	<button
		ref={ref}
		className={cn(
			"inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] font-medium transition-colors disabled:pointer-events-none disabled:opacity-45 cursor-pointer",
			size === "sm" ? "h-7 px-2.5 text-xs" : "h-8 px-3.5 text-xs",
			variant === "primary" &&
				"bg-[var(--accent-prune)] text-[var(--accent-prune-ink)] hover:bg-[var(--accent-prune-hover)]",
			variant === "secondary" &&
				"border border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]",
			variant === "outline" &&
				"border border-[var(--border-default)] bg-transparent text-[var(--ink-primary)] hover:bg-[var(--surface-hover)]",
			variant === "ghost" &&
				"bg-transparent text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]",
			variant === "danger" &&
				"border border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] text-[var(--signal-danger)] hover:bg-[var(--signal-danger)]/20",
			className,
		)}
		{...props}
	/>
));
Button.displayName = "Button";

export function Badge({
	children,
	tone = "neutral",
	className,
}: {
	children: React.ReactNode;
	tone?: "neutral" | "accent" | "ok" | "warn" | "danger" | "info";
	className?: string;
}) {
	return (
		<span
			className={cn(
				"inline-flex items-center gap-1 whitespace-nowrap rounded-[4px] border px-2 py-0.5 text-xs font-medium leading-tight",
				tone === "neutral" &&
					"border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--ink-muted)]",
				tone === "accent" &&
					"border-[var(--accent-prune)]/40 bg-[var(--accent-prune-soft)] text-[var(--accent-prune)]",
				tone === "ok" &&
					"border-[var(--signal-ok)]/35 bg-[var(--signal-ok-soft)] text-[var(--signal-ok)]",
				tone === "warn" &&
					"border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] text-[var(--signal-warn)]",
				tone === "danger" &&
					"border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] text-[var(--signal-danger)]",
				tone === "info" &&
					"border-[var(--signal-info)]/40 bg-[var(--signal-info-soft)] text-[var(--signal-info)]",
				className,
			)}
		>
			{children}
		</span>
	);
}

export type SemanticTone =
	"neutral" | "accent" | "ok" | "warn" | "danger" | "info";

const TONE_PIP_CLASSES: Record<SemanticTone, string> = {
	neutral: "bg-[var(--ink-subtle)]",
	accent: "bg-[var(--accent-prune)]",
	ok: "bg-[var(--signal-ok)]",
	warn: "bg-[var(--signal-warn)]",
	danger: "bg-[var(--signal-danger)]",
	info: "bg-[var(--signal-info)]",
};

const TONE_TEXT_CLASSES: Record<SemanticTone, string> = {
	neutral: "text-[var(--ink-muted)]",
	accent: "text-[var(--accent-prune)]",
	ok: "text-[var(--signal-ok)]",
	warn: "text-[var(--signal-warn)]",
	danger: "text-[var(--signal-danger)]",
	info: "text-[var(--signal-info)]",
};

/**
 * Lightweight inline status indicator (colored dot or 14px icon + plain text)
 * with no background fill or pill border, for tables, lists, and normal states.
 */
export function StatusIndicator({
	children,
	tone = "neutral",
	icon,
	textClassName,
	className,
}: {
	children: React.ReactNode;
	tone?: SemanticTone;
	icon?: React.ReactNode;
	textClassName?: string;
	className?: string;
}) {
	return (
		<span
			className={cn(
				"inline-flex items-center gap-1.5 text-xs font-medium leading-tight",
				TONE_TEXT_CLASSES[tone],
				className,
			)}
		>
			{icon ? (
				<span
					aria-hidden="true"
					className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center [&>svg]:h-3.5 [&>svg]:w-3.5"
				>
					{icon}
				</span>
			) : (
				<span
					aria-hidden="true"
					className={cn(
						"h-2 w-2 shrink-0 rounded-full",
						TONE_PIP_CLASSES[tone],
					)}
				/>
			)}
			<span className={textClassName}>{children}</span>
		</span>
	);
}

export function PrecisionTag({
	children,
	tone = "neutral",
	variant = "chip",
	className,
}: {
	children: React.ReactNode;
	tone?: SemanticTone;
	variant?: "chip" | "inline";
	className?: string;
}) {
	return (
		<span
			className={cn(
				"inline-flex items-center gap-1.5 leading-none tabular",
				variant === "chip"
					? "rounded-[4px] border border-[var(--border-subtle)] bg-[var(--surface-recessed)]/75 px-2 py-1 font-mono text-xs font-medium tracking-tight"
					: "text-sm font-medium",
				TONE_TEXT_CLASSES[tone],
				className,
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"h-1.5 w-1.5 shrink-0 rounded-[1.5px]",
					TONE_PIP_CLASSES[tone],
				)}
			/>
			<span>{children}</span>
		</span>
	);
}

export function PanelCard({
	children,
	className,
	spotlight = false,
	scanning = false,
	onClick,
	onContextMenu,
}: {
	children: React.ReactNode;
	className?: string;
	spotlight?: boolean;
	scanning?: boolean;
	onClick?: () => void;
	onContextMenu?: React.MouseEventHandler<HTMLDivElement>;
}) {
	const handleMove = (ev: React.MouseEvent<HTMLDivElement>) => {
		if (!spotlight) return;
		const rect = ev.currentTarget.getBoundingClientRect();
		ev.currentTarget.style.setProperty(
			"--spot-x",
			`${ev.clientX - rect.left}px`,
		);
		ev.currentTarget.style.setProperty(
			"--spot-y",
			`${ev.clientY - rect.top}px`,
		);
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: optional clickable panel container
		<div
			onMouseMove={handleMove}
			onClick={onClick}
			onContextMenu={onContextMenu}
			onKeyDown={
				onClick
					? (e) => {
							if (e.key === "Enter" || e.key === " ") {
								e.preventDefault();
								onClick();
							}
						}
					: undefined
			}
			role={onClick ? "button" : undefined}
			tabIndex={onClick ? 0 : undefined}
			data-active={scanning ? "true" : "false"}
			className={cn(
				"rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-4",
				spotlight && "prune-spotlight",
				scanning && "prune-scan-beam relative overflow-hidden",
				onClick &&
					"cursor-pointer transition-colors hover:border-[var(--border-strong)]",
				className,
			)}
		>
			{children}
		</div>
	);
}

export const Separator = forwardRef<
	React.ElementRef<typeof SeparatorPrimitive.Root>,
	React.ComponentPropsWithoutRef<typeof SeparatorPrimitive.Root>
>(({ className, orientation = "horizontal", ...props }, ref) => (
	<SeparatorPrimitive.Root
		ref={ref}
		decorative
		orientation={orientation}
		className={cn(
			"shrink-0 bg-[var(--border-subtle)]",
			orientation === "horizontal" ? "h-px w-full" : "h-full w-px",
			className,
		)}
		{...props}
	/>
));
Separator.displayName = "Separator";

export const Switch = forwardRef<
	React.ElementRef<typeof SwitchPrimitive.Root>,
	React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>
>(({ className, ...props }, ref) => (
	<SwitchPrimitive.Root
		ref={ref}
		className={cn(
			"peer inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-default)] bg-[var(--surface-recessed)] transition-colors duration-[var(--duration-micro)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus)] data-[state=checked]:border-[var(--accent-prune)] data-[state=checked]:bg-[var(--accent-prune)] disabled:cursor-not-allowed disabled:opacity-50",
			className,
		)}
		{...props}
	>
		<SwitchPrimitive.Thumb className="pointer-events-none block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-[var(--ink-primary)] transition-transform duration-[var(--duration-micro)] data-[state=checked]:translate-x-4 data-[state=checked]:bg-[var(--accent-prune-ink)]" />
	</SwitchPrimitive.Root>
));
Switch.displayName = "Switch";

export const Checkbox = forwardRef<
	React.ElementRef<typeof CheckboxPrimitive.Root>,
	React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, ...props }, ref) => (
	<CheckboxPrimitive.Root
		ref={ref}
		className={cn(
			"peer flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-[var(--border-strong)] bg-[var(--surface-recessed)] data-[state=checked]:border-[var(--accent-prune)] data-[state=checked]:bg-[var(--accent-prune)] data-[state=checked]:text-[var(--accent-prune-ink)] disabled:cursor-not-allowed disabled:opacity-50",
			className,
		)}
		{...props}
	>
		<CheckboxPrimitive.Indicator>
			<Check className="h-3 w-3 stroke-[2.5]" />
		</CheckboxPrimitive.Indicator>
	</CheckboxPrimitive.Root>
));
Checkbox.displayName = "Checkbox";

export function Progress({
	value,
	className,
	barClassName,
	"aria-label": ariaLabel,
}: {
	value: number;
	className?: string;
	barClassName?: string;
	"aria-label"?: string;
}) {
	const pct = Math.max(0, Math.min(100, value));
	return (
		<div
			role="progressbar"
			aria-label={ariaLabel}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={Math.round(pct)}
			className={cn(
				"h-1.5 w-full overflow-hidden rounded-[var(--radius-pill)] bg-[var(--surface-recessed)]",
				className,
			)}
		>
			<div
				className={cn(
					"h-full bg-[var(--accent-prune)] transition-[width] duration-[var(--duration-micro)]",
					barClassName,
				)}
				style={{ width: `${pct}%` }}
			/>
		</div>
	);
}

export type TabsVariant = "pill" | "underline";

interface TabsStateContextValue {
	activeValue: string | undefined;
}

const TabsStateContext = createContext<TabsStateContextValue>({
	activeValue: undefined,
});

interface TabsListContextValue {
	variant: TabsVariant;
	indicatorId: string;
}

const TabsListContext = createContext<TabsListContextValue>({
	variant: "pill",
	indicatorId: "prune-tabs-default",
});

export function getTabsListVariantClasses(variant: TabsVariant): string {
	return variant === "underline"
		? "flex w-full items-center gap-1 overflow-x-auto border-b border-[var(--border-subtle)]"
		: "inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-1";
}

export function getTabsTriggerVariantClasses(variant: TabsVariant): string {
	return variant === "underline"
		? "px-3.5 py-2.5 text-xs"
		: "rounded-[4px] px-3 py-1.5 text-xs";
}

export const Tabs = forwardRef<
	React.ElementRef<typeof TabsPrimitive.Root>,
	React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(({ value, defaultValue, onValueChange, ...props }, ref) => {
	const [uncontrolledValue, setUncontrolledValue] = useState<
		string | undefined
	>(defaultValue);
	const isControlled = value !== undefined;
	const activeValue = isControlled ? value : uncontrolledValue;

	const handleValueChange = (nextValue: string) => {
		if (!isControlled) {
			setUncontrolledValue(nextValue);
		}
		onValueChange?.(nextValue);
	};

	return (
		<TabsStateContext.Provider value={{ activeValue }}>
			<TabsPrimitive.Root
				ref={ref}
				value={value}
				defaultValue={defaultValue}
				onValueChange={handleValueChange}
				{...props}
			/>
		</TabsStateContext.Provider>
	);
});
Tabs.displayName = "Tabs";

export const TabsList = forwardRef<
	React.ElementRef<typeof TabsPrimitive.List>,
	React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> & {
		variant?: TabsVariant;
	}
>(({ className, variant = "pill", children, ...props }, ref) => {
	const indicatorId = useId();
	return (
		<TabsListContext.Provider value={{ variant, indicatorId }}>
			<LayoutGroup id={indicatorId}>
				<TabsPrimitive.List
					ref={ref}
					className={cn(getTabsListVariantClasses(variant), className)}
					{...props}
				>
					{children}
				</TabsPrimitive.List>
			</LayoutGroup>
		</TabsListContext.Provider>
	);
});
TabsList.displayName = "TabsList";

export const TabsTrigger = forwardRef<
	React.ElementRef<typeof TabsPrimitive.Trigger>,
	React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & {
		icon?: React.ReactNode;
	}
>(({ className, icon, children, value, ...props }, ref) => {
	const { activeValue } = useContext(TabsStateContext);
	const { variant, indicatorId } = useContext(TabsListContext);
	const reduced = useReducedMotionPreference();
	const isActive = activeValue === value;

	return (
		<TabsPrimitive.Trigger
			ref={ref}
			value={value}
			className={cn(
				"relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus)] data-[state=active]:text-[var(--ink-primary)] disabled:pointer-events-none disabled:opacity-45",
				getTabsTriggerVariantClasses(variant),
				className,
			)}
			{...props}
		>
			{isActive && variant === "pill" && (
				<motion.span
					layoutId={indicatorId}
					transition={reduced ? { duration: 0 } : SPRING_TRANSITION}
					className="absolute inset-0 rounded-[4px] border border-[var(--border-default)] bg-[var(--surface-elevated)] shadow-xs"
				/>
			)}
			{isActive && variant === "underline" && (
				<motion.span
					layoutId={indicatorId}
					transition={reduced ? { duration: 0 } : SPRING_TRANSITION}
					className="absolute inset-x-1.5 bottom-0 h-0.5 rounded-full bg-[var(--accent-prune)]"
				/>
			)}
			<span className="relative z-10 inline-flex items-center gap-1.5">
				{icon ? <span className="shrink-0">{icon}</span> : null}
				{children}
			</span>
		</TabsPrimitive.Trigger>
	);
});
TabsTrigger.displayName = "TabsTrigger";

export const TabsContent = TabsPrimitive.Content;

export interface SegmentedControlOption<T extends string = string> {
	value: T;
	label: React.ReactNode;
	icon?: React.ReactNode;
	title?: string;
	disabled?: boolean;
}

export function SegmentedControl<T extends string>({
	value,
	onValueChange,
	options,
	size = "md",
	ariaLabel,
	ariaLabelledBy,
	className,
}: {
	value: T;
	onValueChange: (value: T) => void;
	options: readonly SegmentedControlOption<T>[];
	size?: "sm" | "md";
	ariaLabel?: string;
	ariaLabelledBy?: string;
	className?: string;
}) {
	const groupId = useId();
	const reduced = useReducedMotionPreference();

	return (
		<LayoutGroup id={groupId}>
			<RadioGroupPrimitive.Root
				value={value}
				onValueChange={(next) => onValueChange(next as T)}
				aria-label={ariaLabel}
				aria-labelledby={ariaLabelledBy}
				className={cn(
					"inline-flex flex-wrap items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-1",
					className,
				)}
			>
				{options.map((option) => {
					const active = option.value === value;
					return (
						<RadioGroupPrimitive.Item
							key={option.value}
							value={option.value}
							disabled={option.disabled}
							title={option.title}
							className={cn(
								"relative inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-45",
								size === "sm" ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-xs",
								active
									? "text-[var(--ink-primary)]"
									: "text-[var(--ink-muted)] hover:text-[var(--ink-primary)]",
							)}
						>
							{active && (
								<motion.span
									layoutId={groupId}
									transition={reduced ? { duration: 0 } : SPRING_TRANSITION}
									className="absolute inset-0 rounded-[4px] border border-[var(--border-default)] bg-[var(--surface-elevated)] shadow-xs"
								/>
							)}
							<span className="relative z-10 inline-flex items-center gap-1.5">
								{option.icon ? (
									<span className="shrink-0">{option.icon}</span>
								) : null}
								<span>{option.label}</span>
							</span>
						</RadioGroupPrimitive.Item>
					);
				})}
			</RadioGroupPrimitive.Root>
		</LayoutGroup>
	);
}

export interface RadioCardOption<T extends string = string> {
	value: T;
	label: React.ReactNode;
	description?: React.ReactNode;
	badge?: React.ReactNode;
	preview?: React.ReactNode;
	disabled?: boolean;
}

export function RadioCards<T extends string>({
	value,
	onValueChange,
	options,
	columns = 2,
	ariaLabel,
	ariaLabelledBy,
	className,
}: {
	value: T;
	onValueChange: (value: T) => void;
	options: readonly RadioCardOption<T>[];
	columns?: 1 | 2 | 3;
	ariaLabel?: string;
	ariaLabelledBy?: string;
	className?: string;
}) {
	return (
		<RadioGroupPrimitive.Root
			value={value}
			onValueChange={(next) => onValueChange(next as T)}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			className={cn(
				"grid gap-3",
				columns === 1 && "grid-cols-1",
				columns === 2 && "grid-cols-1 sm:grid-cols-2",
				columns === 3 && "grid-cols-1 sm:grid-cols-3",
				className,
			)}
		>
			{options.map((option) => {
				const selected = option.value === value;
				return (
					<RadioGroupPrimitive.Item
						key={option.value}
						value={option.value}
						disabled={option.disabled}
						className={cn(
							"group flex cursor-pointer flex-col overflow-hidden rounded-[var(--radius-card)] border text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-50",
							selected
								? "border-[var(--accent-prune)] bg-[var(--accent-prune-soft)]/35 ring-1 ring-[var(--accent-prune)]"
								: "border-[var(--border-subtle)] bg-[var(--surface-recessed)]/50 hover:border-[var(--border-strong)] hover:bg-[var(--surface-elevated)]/60",
						)}
					>
						{option.preview ? (
							<div className="w-full border-b border-[var(--border-subtle)] p-2.5">
								{option.preview}
							</div>
						) : null}
						<div className="flex w-full items-start justify-between gap-3 px-3.5 py-3">
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-xs font-semibold text-[var(--ink-primary)]">
										{option.label}
									</span>
									{option.badge}
								</div>
								{option.description ? (
									<div className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
										{option.description}
									</div>
								) : null}
							</div>
							<span
								aria-hidden="true"
								className={cn(
									"mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors",
									selected
										? "border-[var(--accent-prune)] bg-[var(--accent-prune)] text-[var(--accent-prune-ink)]"
										: "border-[var(--border-strong)] bg-[var(--surface-panel)]",
								)}
							>
								{selected ? <Check className="h-2.5 w-2.5 stroke-[3]" /> : null}
							</span>
						</div>
					</RadioGroupPrimitive.Item>
				);
			})}
		</RadioGroupPrimitive.Root>
	);
}

export function PreferenceGroup({
	title,
	description,
	icon,
	action,
	children,
	className,
}: {
	title: string;
	description?: string;
	icon?: React.ReactNode;
	action?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<section className={cn("space-y-2.5", className)}>
			<div className="flex flex-wrap items-end justify-between gap-2 px-0.5">
				<div className="min-w-0">
					<div className="flex items-center gap-2">
						{icon ? (
							<span className="shrink-0 text-[var(--accent-prune)]">
								{icon}
							</span>
						) : null}
						<h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
							{title}
						</h2>
					</div>
					{description ? (
						<p className="mt-0.5 text-xs text-[var(--ink-muted)]">
							{description}
						</p>
					) : null}
				</div>
				{action ? <div className="shrink-0">{action}</div> : null}
			</div>
			<PanelCard className="divide-y divide-[var(--border-subtle)] overflow-hidden p-0">
				{children}
			</PanelCard>
		</section>
	);
}

export function PreferenceRow({
	title,
	description,
	control,
	htmlFor,
	titleId,
	children,
	className,
}: {
	title: React.ReactNode;
	description?: React.ReactNode;
	control?: React.ReactNode;
	htmlFor?: string;
	titleId?: string;
	children?: React.ReactNode;
	className?: string;
}) {
	return (
		<div className={cn("px-4 py-3.5 text-xs", className)}>
			<div
				className={cn(
					"grid grid-cols-1 items-center gap-x-6 gap-y-3",
					control ? "sm:grid-cols-[minmax(0,1fr)_auto]" : "grid-cols-1",
				)}
			>
				<div className="min-w-0">
					{htmlFor ? (
						<label
							id={titleId}
							htmlFor={htmlFor}
							className="block cursor-pointer text-xs font-medium text-[var(--ink-primary)]"
						>
							{title}
						</label>
					) : (
						<div
							id={titleId}
							className="text-xs font-medium text-[var(--ink-primary)]"
						>
							{title}
						</div>
					)}
					{description ? (
						<div className="mt-1 text-xs leading-relaxed text-[var(--ink-muted)]">
							{description}
						</div>
					) : null}
				</div>
				{control ? (
					<div className="flex shrink-0 items-center justify-start sm:justify-end">
						{control}
					</div>
				) : null}
			</div>
			{children ? <div className="mt-3.5">{children}</div> : null}
		</div>
	);
}

export const Accordion = AccordionPrimitive.Root;
export const AccordionItem = AccordionPrimitive.Item;

export const AccordionTrigger = forwardRef<
	React.ElementRef<typeof AccordionPrimitive.Trigger>,
	React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
	<AccordionPrimitive.Header className="flex">
		<AccordionPrimitive.Trigger
			ref={ref}
			className={cn(
				"prune-row flex flex-1 cursor-pointer items-center justify-between py-1.5 text-left text-xs font-medium transition-all [&[data-state=open]>svg]:rotate-180",
				className,
			)}
			{...props}
		>
			{children}
			<ChevronDown className="h-4 w-4 shrink-0 text-[var(--ink-muted)] transition-transform duration-[var(--duration-micro)]" />
		</AccordionPrimitive.Trigger>
	</AccordionPrimitive.Header>
));
AccordionTrigger.displayName = "AccordionTrigger";

export const AccordionContent = forwardRef<
	React.ElementRef<typeof AccordionPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof AccordionPrimitive.Content>
>(({ className, children, ...props }, ref) => (
	<AccordionPrimitive.Content
		ref={ref}
		className={cn("overflow-hidden text-xs", className)}
		{...props}
	>
		{children}
	</AccordionPrimitive.Content>
));
AccordionContent.displayName = "AccordionContent";

export const ScrollArea = forwardRef<
	React.ElementRef<typeof ScrollAreaPrimitive.Root>,
	React.ComponentPropsWithoutRef<typeof ScrollAreaPrimitive.Root>
>(({ className, children, ...props }, ref) => (
	<ScrollAreaPrimitive.Root
		ref={ref}
		className={cn("relative overflow-hidden", className)}
		{...props}
	>
		<ScrollAreaPrimitive.Viewport className="h-full w-full rounded-[inherit]">
			{children}
		</ScrollAreaPrimitive.Viewport>
		<ScrollAreaPrimitive.Scrollbar
			orientation="vertical"
			className="flex w-2 touch-none select-none p-0.5 transition-colors"
		>
			<ScrollAreaPrimitive.Thumb className="relative flex-1 rounded-full bg-[var(--border-strong)]" />
		</ScrollAreaPrimitive.Scrollbar>
	</ScrollAreaPrimitive.Root>
));
ScrollArea.displayName = "ScrollArea";

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export const TooltipContent = forwardRef<
	React.ElementRef<typeof TooltipPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
	<TooltipPrimitive.Portal>
		<TooltipPrimitive.Content
			ref={ref}
			data-slot="tooltip-content"
			sideOffset={sideOffset}
			className={cn(
				"z-[var(--z-popover)] max-w-xs rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] [box-shadow:var(--shadow-popover)]",
				className,
			)}
			{...props}
		/>
	</TooltipPrimitive.Portal>
));
TooltipContent.displayName = "TooltipContent";

export const Kbd = forwardRef<
	HTMLElement,
	React.ComponentPropsWithoutRef<"kbd"> & {
		variant?: "default" | "ghost";
	}
>(({ className, variant = "default", ...props }, ref) => (
	<kbd
		ref={ref}
		data-slot="kbd"
		className={cn(
			"pointer-events-none inline-flex h-3.5 w-fit min-w-3.5 select-none items-center justify-center gap-0.5 font-mono text-[9px] font-medium leading-none tracking-tight text-[var(--ink-subtle)]",
			"[&_svg:not([class*='size-'])]:size-2.5",
			variant === "default" &&
				"rounded-[3px] border border-[var(--border-subtle)] bg-[var(--surface-elevated)]/60 px-1 [[data-slot=tooltip-content]_&]:border-[var(--border-subtle)] [[data-slot=tooltip-content]_&]:bg-[var(--surface-recessed)] [[data-slot=tooltip-content]_&]:text-[var(--ink-muted)]",
			variant === "ghost" && "border-0 bg-transparent px-0",
			className,
		)}
		{...props}
	/>
));
Kbd.displayName = "Kbd";

export function ModalSheet({
	open,
	onOpenChange,
	title,
	description,
	icon,
	tone = "default",
	busy = false,
	role = "dialog",
	children,
	footer,
	maxWidthClass = "max-w-xl",
	className,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: string;
	icon?: React.ReactNode;
	tone?: "default" | "warn" | "danger";
	busy?: boolean;
	role?: "dialog" | "alertdialog";
	children: React.ReactNode;
	footer?: React.ReactNode;
	maxWidthClass?: string;
	className?: string;
}) {
	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (busy && !nextOpen) return;
				onOpenChange(nextOpen);
			}}
		>
			<DialogContent
				role={role}
				preventClose={busy}
				{...(!description ? { "aria-describedby": undefined } : {})}
				className={cn("gap-0 p-0 overflow-hidden", maxWidthClass, className)}
			>
				<DialogHeader className="px-5 pt-5 pb-3 pr-11">
					<div className="flex items-center gap-2">
						{icon && (
							<span
								aria-hidden="true"
								className={cn(
									"inline-flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:h-4 [&>svg]:w-4",
									tone === "warn" && "text-[var(--signal-warn)]",
									tone === "danger" && "text-[var(--signal-danger)]",
									tone === "default" && "text-[var(--accent-prune)]",
								)}
							>
								{icon}
							</span>
						)}
						<DialogTitle
							className={cn(tone === "danger" && "text-[var(--signal-danger)]")}
						>
							{title}
						</DialogTitle>
					</div>
					{description ? (
						<DialogDescription>{description}</DialogDescription>
					) : null}
				</DialogHeader>
				<div className="prune-context-menu-scroll max-h-[65vh] overflow-y-auto px-5 py-1">
					{children}
				</div>
				{footer ? (
					<DialogFooter className="mt-4 border-t border-[var(--border-subtle)] px-5 py-3.5">
						{footer}
					</DialogFooter>
				) : (
					<div className="h-4" aria-hidden="true" />
				)}
			</DialogContent>
		</Dialog>
	);
}

/**
 * Kibo-UI inspired monospaced argv / CLI command / log viewer block with copy feedback.
 */
export function KiboCodeBlock({
	label,
	lines,
	className,
}: {
	label: string;
	lines: string[];
	className?: string;
}) {
	const { openContextMenu } = useContextMenu();
	const [copied, setCopied] = useState(false);
	const preRef = useRef<HTMLPreElement | null>(null);
	const text = lines.join("\n");

	const handleCopy = async () => {
		try {
			await navigator.clipboard.writeText(text);
			setCopied(true);
			setTimeout(() => setCopied(false), 1400);
		} catch {
			// Ignore clipboard failures in restricted views.
		}
	};

	const handleSelectAll = () => {
		const el = preRef.current;
		if (!el || typeof window === "undefined") return;
		const selection = window.getSelection();
		if (!selection) return;
		const range = document.createRange();
		range.selectNodeContents(el);
		selection.removeAllRanges();
		selection.addRange(range);
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: code/log transcript exposes copy and select-all context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "codeblock-copy",
							label: `Copy ${label}`,
							icon: <Copy className="h-3.5 w-3.5" />,
							disabled: !text,
							onSelect: () => void handleCopy(),
						},
						{
							id: "codeblock-select-all",
							label: "Select All Text",
							shortcut: "Ctrl+A",
							disabled: !text,
							onSelect: handleSelectAll,
						},
					],
					{ ariaLabel: `${label} context menu` },
				)
			}
			className={cn(
				"rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)]",
				className,
			)}
		>
			<div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-2.5 py-1.5 text-xs text-[var(--ink-muted)]">
				<span className="inline-flex items-center gap-1.5 font-medium">
					<Terminal className="h-3 w-3" />
					{label}
				</span>
				<button
					type="button"
					onClick={() => void handleCopy()}
					className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-xs hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
				>
					{copied ? (
						<Check className="h-3 w-3 text-[var(--signal-ok)]" />
					) : (
						<Copy className="h-3 w-3" />
					)}
					{copied ? "Copied" : "Copy"}
				</button>
			</div>
			<pre
				ref={preRef}
				className="max-h-40 overflow-auto whitespace-pre-wrap break-all p-2.5 font-mono text-xs leading-relaxed text-[var(--ink-primary)] select-text"
			>
				{text || "—"}
			</pre>
		</div>
	);
}
