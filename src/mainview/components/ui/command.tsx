/**
 * @file command.tsx
 * @description Styled `cmdk` command palette primitives wrapped with Prune's dialog and theme tokens.
 * @architecture UI primitive layer in `src/mainview/components/ui/` consumed by `CommandPalette` in `shared-ui/`.
 * @agent_note Built on `cmdk` and `@/components/ui/dialog`; keep keyboard navigation and ARIA roles intact.
 */
import type { DialogProps } from "@radix-ui/react-dialog";
import { Command as CommandPrimitive } from "cmdk";
import { Search } from "lucide-react";
import * as React from "react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/shared-ui/format";

const Command = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive>
>(({ className, ...props }, ref) => (
	<CommandPrimitive
		ref={ref}
		className={cn(
			"flex h-full w-full flex-col overflow-hidden rounded-[14px] bg-[var(--surface-panel)] text-[var(--ink-primary)]",
			className,
		)}
		{...props}
	/>
));
Command.displayName = CommandPrimitive.displayName;

interface CommandDialogProps extends DialogProps {
	label?: string;
	title?: string;
	description?: string;
	contentClassName?: string;
}

function CommandDialog({
	children,
	label = "Command Palette",
	title = "Command Palette",
	description = "Search for a command or view to jump to.",
	contentClassName,
	...props
}: CommandDialogProps) {
	return (
		<Dialog {...props}>
			<DialogContent
				showCloseButton={false}
				className={cn(
					"mt-[14vh] w-[92vw] max-w-[560px] self-start overflow-hidden rounded-[var(--radius-sheet)] border border-[var(--border-default)] bg-[var(--surface-panel)] p-0 [box-shadow:var(--shadow-overlay)]",
					contentClassName,
				)}
			>
				<DialogTitle className="sr-only">{title}</DialogTitle>
				<DialogDescription className="sr-only">{description}</DialogDescription>
				<Command
					label={label}
					className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-[var(--ink-muted)]"
				>
					{children}
				</Command>
			</DialogContent>
		</Dialog>
	);
}

const CommandInput = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.Input>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.Input> & {
		trailing?: React.ReactNode;
		wrapperClassName?: string;
	}
>(({ className, trailing, wrapperClassName, ...props }, ref) => (
	<div
		className={cn(
			"flex items-center gap-3 border-b border-[var(--border-subtle)] px-4 py-3.5",
			wrapperClassName,
		)}
		cmdk-input-wrapper=""
	>
		<Search className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
		<CommandPrimitive.Input
			ref={ref}
			className={cn(
				"flex h-8 w-full rounded-[var(--radius-control)] bg-transparent px-2 py-1 text-[13px] text-[var(--ink-primary)] placeholder:text-[var(--ink-muted)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-50",
				className,
			)}
			{...props}
		/>
		{trailing ? <div className="shrink-0">{trailing}</div> : null}
	</div>
));
CommandInput.displayName = CommandPrimitive.Input.displayName;

const CommandList = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.List>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.List>
>(({ className, ...props }, ref) => (
	<CommandPrimitive.List
		ref={ref}
		className={cn(
			"prune-context-menu-scroll max-h-[380px] overflow-y-auto overflow-x-hidden p-2.5",
			className,
		)}
		{...props}
	/>
));
CommandList.displayName = CommandPrimitive.List.displayName;

const CommandEmpty = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.Empty>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.Empty>
>(({ className, ...props }, ref) => (
	<CommandPrimitive.Empty
		ref={ref}
		className={cn(
			"py-10 text-center text-sm text-[var(--ink-muted)]",
			className,
		)}
		{...props}
	/>
));
CommandEmpty.displayName = CommandPrimitive.Empty.displayName;

const CommandGroup = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.Group>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.Group>
>(({ className, ...props }, ref) => (
	<CommandPrimitive.Group
		ref={ref}
		className={cn(
			"overflow-hidden p-1 text-[var(--ink-primary)] [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-[var(--ink-muted)] [&_[cmdk-group-items]]:space-y-0.5",
			className,
		)}
		{...props}
	/>
));
CommandGroup.displayName = CommandPrimitive.Group.displayName;

const CommandSeparator = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.Separator>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.Separator>
>(({ className, ...props }, ref) => (
	<CommandPrimitive.Separator
		ref={ref}
		className={cn("mx-2 my-2 h-px bg-[var(--border-subtle)]", className)}
		{...props}
	/>
));
CommandSeparator.displayName = CommandPrimitive.Separator.displayName;

const CommandItem = React.forwardRef<
	React.ElementRef<typeof CommandPrimitive.Item>,
	React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>
>(({ className, ...props }, ref) => (
	<CommandPrimitive.Item
		ref={ref}
		className={cn(
			"relative flex cursor-pointer select-none items-center gap-3 rounded-[8px] px-3 py-2.5 text-[13px] text-[var(--ink-primary)] outline-none transition-colors data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 data-[selected=true]:bg-[var(--surface-hover)] data-[selected=true]:text-[var(--accent-prune)] [&_svg]:pointer-events-none [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 [&_svg]:stroke-[1.6]",
			className,
		)}
		{...props}
	/>
));
CommandItem.displayName = CommandPrimitive.Item.displayName;

export {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandSeparator,
};
