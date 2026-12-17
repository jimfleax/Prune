import * as ContextMenuPrimitive from "@radix-ui/react-context-menu";
import {
	Check,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	Circle,
} from "lucide-react";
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
			"flex cursor-pointer select-none items-center rounded-[4px] px-2.5 py-1.5 text-xs outline-none focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:text-[var(--ink-primary)]",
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
			"z-[var(--z-toast)] min-w-[10rem] overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 text-xs text-[var(--ink-primary)] select-none [box-shadow:var(--shadow-overlay)]",
			className,
		)}
		{...props}
	/>
));
ContextMenuSubContent.displayName = ContextMenuPrimitive.SubContent.displayName;

const ContextMenuContent = React.forwardRef<
	React.ElementRef<typeof ContextMenuPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof ContextMenuPrimitive.Content> & {
		maxHeightPx?: number;
	}
>(({ className, children, maxHeightPx = 360, style, ...props }, ref) => {
	const scrollRef = React.useRef<HTMLDivElement | null>(null);
	const [scrollFlags, setScrollFlags] = React.useState<{
		canScrollUp: boolean;
		canScrollDown: boolean;
	}>({ canScrollUp: false, canScrollDown: false });

	const syncScrollIndicators = React.useCallback(() => {
		const el = scrollRef.current;
		if (!el) {
			setScrollFlags({ canScrollUp: false, canScrollDown: false });
			return;
		}
		const maxScrollTop = el.scrollHeight - el.clientHeight;
		if (maxScrollTop <= 2) {
			setScrollFlags({ canScrollUp: false, canScrollDown: false });
			return;
		}
		setScrollFlags({
			canScrollUp: el.scrollTop > 2,
			canScrollDown: el.scrollTop < maxScrollTop - 2,
		});
	}, []);

	React.useLayoutEffect(() => {
		syncScrollIndicators();
	});

	return (
		<ContextMenuPrimitive.Portal>
			<ContextMenuPrimitive.Content
				ref={ref}
				collisionPadding={8}
				style={{
					...style,
					maxHeight: `min(${maxHeightPx}px, var(--radix-context-menu-content-available-height, ${maxHeightPx}px))`,
				}}
				className={cn(
					"relative z-[var(--z-toast)] flex min-w-[14rem] flex-col overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] text-xs text-[var(--ink-primary)] select-none [box-shadow:var(--shadow-overlay)]",
					className,
				)}
				{...props}
			>
				{scrollFlags.canScrollUp && (
					<div
						aria-hidden="true"
						className="pointer-events-none absolute inset-x-0 top-0 z-10 flex h-5 items-start justify-center bg-gradient-to-b from-[var(--surface-elevated)] via-[var(--surface-elevated)]/85 to-transparent pt-0.5 text-[var(--ink-subtle)]"
					>
						<ChevronUp className="h-3 w-3" />
					</div>
				)}
				<div
					ref={scrollRef}
					onScroll={syncScrollIndicators}
					className="prune-context-menu-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
				>
					{children}
				</div>
				{scrollFlags.canScrollDown && (
					<div
						aria-hidden="true"
						className="pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-5 items-end justify-center bg-gradient-to-t from-[var(--surface-elevated)] via-[var(--surface-elevated)]/85 to-transparent pb-0.5 text-[var(--ink-subtle)]"
					>
						<ChevronDown className="h-3 w-3" />
					</div>
				)}
			</ContextMenuPrimitive.Content>
		</ContextMenuPrimitive.Portal>
	);
});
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
			"relative flex cursor-pointer select-none items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-xs outline-none transition-colors data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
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
			"relative flex cursor-pointer select-none items-center gap-2 rounded-[4px] py-1.5 pl-2.5 pr-7 text-xs text-[var(--ink-primary)] outline-none transition-colors focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
			className,
		)}
		checked={checked}
		{...props}
	>
		{children}
		<span className="pointer-events-none absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
			<ContextMenuPrimitive.ItemIndicator>
				<Check className="h-3 w-3 text-[var(--accent-prune)]" />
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
			"relative flex cursor-pointer select-none items-center rounded-[4px] py-1.5 pl-8 pr-2.5 text-xs text-[var(--ink-primary)] outline-none transition-colors focus:bg-[var(--surface-hover)] focus:text-[var(--ink-primary)] data-[disabled]:pointer-events-none data-[disabled]:opacity-45",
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
		className={cn("my-1 h-px bg-[var(--border-subtle)]", className)}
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
				"pointer-events-none ml-auto inline-flex h-3.5 w-fit min-w-3.5 select-none items-center justify-center rounded-[3px] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-1 font-mono text-[9px] font-medium leading-none tracking-tight text-[var(--ink-subtle)]",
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
