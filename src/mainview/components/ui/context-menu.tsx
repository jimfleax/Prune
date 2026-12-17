import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import { ChevronDown, ChevronRight, ChevronUp, Circle } from "lucide-react";
import * as React from "react";
import { cn } from "@/shared-ui/format";

const ContextMenu = ContextMenuPrimitive.Root;

const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

const ContextMenuGroup = ContextMenuPrimitive.Group;

const ContextMenuPortal = ContextMenuPrimitive.Portal;

const ContextMenuSub = ContextMenuPrimitive.Sub;

const ContextMenuRadioGroup = ContextMenuPrimitive.RadioGroup;

const ContextMenuSubTrigger = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.SubTrigger>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubTrigger> & {
		inset?: boolean;
	}
>(({ className, inset, children, ...props }, ref) => (
	<ContextMenuPrimitive.SubTrigger
		ref={ref}
		className={cn(
			"flex cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-xs outline-none focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--ink-primary)]",
			inset && "pl-8",
			className,
		)}
		{...props}
	>
		{children}
		<ChevronRight className="ml-auto h-3.5 w-3.5 text-[var(--ink-muted)]" />
	</ContextMenuPrimitive.SubTrigger>
));
ContextMenuSubTrigger.displayName = ContextMenuPrimitive.SubTrigger.displayName;

const ContextMenuSubContent = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.SubContent>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.SubContent>
>(({ className, ...props }, ref) => (
	<ContextMenuPrimitive.SubContent
		ref={ref}
		className={cn(
			"z-[var(--z-toast)] min-w-[11rem] overflow-hidden rounded-[10px] border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1.5 text-xs text-[var(--ink-primary)] select-none [box-shadow:var(--shadow-overlay)]",
			className,
		)}
		{...props}
	/>
));
ContextMenuSubContent.displayName = ContextMenuPrimitive.SubContent.displayName;

function ContextMenuScrollViewport({
	children,
	maxHeightPx,
}: {
	children: React.ReactNode;
	maxHeightPx: number;
}) {
	const scrollRef = React.useRef<HTMLDivElement | null>(null);
	const [scrollFlags, setScrollFlags] = React.useState<{
		canScrollUp: boolean;
		canScrollDown: boolean;
	}>({ canScrollUp: false, canScrollDown: false });

	const syncScrollIndicators = React.useCallback(() => {
		const el = scrollRef.current;
		let nextUp = false;
		let nextDown = false;
		if (el) {
			const maxScrollTop = el.scrollHeight - el.clientHeight;
			if (maxScrollTop > 2) {
				nextUp = el.scrollTop > 2;
				nextDown = el.scrollTop < maxScrollTop - 2;
			}
		}
		setScrollFlags((prev) =>
			prev.canScrollUp === nextUp && prev.canScrollDown === nextDown
				? prev
				: { canScrollUp: nextUp, canScrollDown: nextDown },
		);
	}, []);

	React.useLayoutEffect(() => {
		syncScrollIndicators();
		const el = scrollRef.current;
		if (!el) return;
		const ro =
			typeof ResizeObserver !== "undefined"
				? new ResizeObserver(syncScrollIndicators)
				: null;
		ro?.observe(el);
		const mo =
			typeof MutationObserver !== "undefined"
				? new MutationObserver(syncScrollIndicators)
				: null;
		mo?.observe(el, { childList: true, subtree: true });
		return () => {
			ro?.disconnect();
			mo?.disconnect();
		};
	}, [syncScrollIndicators]);

	const isScrollable = scrollFlags.canScrollUp || scrollFlags.canScrollDown;

	return (
		<>
			{scrollFlags.canScrollUp && (
				<div
					aria-hidden="true"
					className="pointer-events-none absolute top-0 right-2.5 left-0 z-10 flex h-5 items-start justify-center bg-gradient-to-b from-[var(--surface-elevated)] via-[var(--surface-elevated)]/85 to-transparent pt-0.5 text-[var(--ink-subtle)]"
				>
					<ChevronUp className="h-3 w-3" />
				</div>
			)}
			<div
				ref={scrollRef}
				onScroll={syncScrollIndicators}
				style={{
					maxHeight: `min(${maxHeightPx}px, var(--radix-context-menu-content-available-height, ${maxHeightPx}px))`,
				}}
				className={cn(
					"prune-context-menu-scroll space-y-0.5 overflow-y-auto overscroll-contain p-1.5",
					isScrollable && "pr-2",
				)}
			>
				{children}
			</div>
			{scrollFlags.canScrollDown && (
				<div
					aria-hidden="true"
					className="pointer-events-none absolute right-2.5 bottom-0 left-0 z-10 flex h-5 items-end justify-center bg-gradient-to-t from-[var(--surface-elevated)] via-[var(--surface-elevated)]/85 to-transparent pb-0.5 text-[var(--ink-subtle)]"
				>
					<ChevronDown className="h-3 w-3" />
				</div>
			)}
		</>
	);
}

const ContextMenuContent = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content> & {
		maxHeightPx?: number;
	}
>(({ className, children, maxHeightPx = 400, style, ...props }, ref) => (
	<ContextMenuPrimitive.Portal>
		<ContextMenuPrimitive.Content
			ref={ref}
			collisionPadding={8}
			style={style}
			className={cn(
				"relative z-[var(--z-toast)] min-w-[15rem] overflow-hidden rounded-[10px] border border-[var(--border-default)] bg-[var(--surface-elevated)] text-xs text-[var(--ink-primary)] select-none [box-shadow:var(--shadow-overlay)]",
				className,
			)}
			{...props}
		>
			<ContextMenuScrollViewport maxHeightPx={maxHeightPx}>
				{children}
			</ContextMenuScrollViewport>
		</ContextMenuPrimitive.Content>
	</ContextMenuPrimitive.Portal>
));
ContextMenuContent.displayName = ContextMenuPrimitive.Content.displayName;

const ContextMenuItem = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.Item>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Item> & {
		inset?: boolean;
		variant?: "default" | "destructive" | "accent";
	}
>(({ className, inset, variant = "default", ...props }, ref) => (
	<ContextMenuPrimitive.Item
		ref={ref}
		data-variant={variant}
		className={cn(
			"relative flex cursor-pointer select-none items-center gap-2.5 rounded-[6px] px-3 py-2 text-xs outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
			variant === "destructive"
				? "text-[var(--signal-danger)] focus:bg-[var(--signal-danger-soft)] focus:text-[var(--signal-danger)]"
				: variant === "accent"
					? "text-[var(--accent-prune)] focus:bg-[var(--accent-prune-soft)] focus:text-[var(--accent-prune)]"
					: "text-[var(--ink-primary)] focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)]",
			inset && "pl-8",
			className,
		)}
		{...props}
	/>
));
ContextMenuItem.displayName = ContextMenuPrimitive.Item.displayName;

const ContextMenuCheckboxItem = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.CheckboxItem>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.CheckboxItem>
>(({ className, children, checked, ...props }, ref) => (
	<ContextMenuPrimitive.CheckboxItem
		ref={ref}
		className={cn(
			"relative flex cursor-pointer select-none items-center gap-2.5 rounded-[6px] py-2 pl-3 pr-8 text-xs text-[var(--ink-primary)] outline-none transition-colors focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[state=checked]:bg-[var(--accent-prune-soft)] data-[state=checked]:font-medium data-[state=checked]:text-[var(--accent-prune)] data-[state=checked]:focus:bg-[var(--accent-prune-soft)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
			className,
		)}
		checked={checked}
		{...props}
	>
		{children}
		<span className="pointer-events-none absolute right-3 flex h-3.5 w-3.5 items-center justify-center">
			<ContextMenuPrimitive.ItemIndicator>
				<span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-prune)]" />
			</ContextMenuPrimitive.ItemIndicator>
		</span>
	</ContextMenuPrimitive.CheckboxItem>
));
ContextMenuCheckboxItem.displayName =
	ContextMenuPrimitive.CheckboxItem.displayName;

const ContextMenuRadioItem = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.RadioItem>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.RadioItem>
>(({ className, children, ...props }, ref) => (
	<ContextMenuPrimitive.RadioItem
		ref={ref}
		className={cn(
			"relative flex cursor-pointer select-none items-center rounded-[6px] py-2 pl-8 pr-3 text-xs text-[var(--ink-primary)] outline-none transition-colors focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
			className,
		)}
		{...props}
	>
		<span className="pointer-events-none absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
			<ContextMenuPrimitive.ItemIndicator>
				<Circle className="h-2 w-2 fill-current text-[var(--accent-prune)]" />
			</ContextMenuPrimitive.ItemIndicator>
		</span>
		{children}
	</ContextMenuPrimitive.RadioItem>
));
ContextMenuRadioItem.displayName = ContextMenuPrimitive.RadioItem.displayName;

const ContextMenuLabel = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.Label>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Label> & {
		inset?: boolean;
	}
>(({ className, inset, ...props }, ref) => (
	<ContextMenuPrimitive.Label
		ref={ref}
		className={cn(
			"px-2.5 pt-1.5 pb-0.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-subtle)]",
			inset && "pl-8",
			className,
		)}
		{...props}
	/>
));
ContextMenuLabel.displayName = ContextMenuPrimitive.Label.displayName;

const ContextMenuSeparator = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.Separator>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Separator>
>(({ className, ...props }, ref) => (
	<ContextMenuPrimitive.Separator
		ref={ref}
		className={cn("mx-1 my-1.5 h-px bg-[var(--border-subtle)]", className)}
		{...props}
	/>
));
ContextMenuSeparator.displayName = ContextMenuPrimitive.Separator.displayName;

function ContextMenuShortcut({
	className,
	...props
}: React.HTMLAttributes<HTMLElement>) {
	return (
		<kbd
			className={cn(
				"pointer-events-none ml-auto inline-flex h-4 w-fit min-w-4 select-none items-center justify-center rounded-[4px] bg-[var(--surface-recessed)] px-1.5 font-mono text-[9px] font-medium leading-none tracking-tight text-[var(--ink-subtle)]",
				className,
			)}
			{...props}
		/>
	);
}

export {
	ContextMenu,
	ContextMenuCheckboxItem,
	ContextMenuContent,
	ContextMenuGroup,
	ContextMenuItem,
	ContextMenuLabel,
	ContextMenuPortal,
	ContextMenuRadioGroup,
	ContextMenuRadioItem,
	ContextMenuSeparator,
	ContextMenuShortcut,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	ContextMenuTrigger,
};
