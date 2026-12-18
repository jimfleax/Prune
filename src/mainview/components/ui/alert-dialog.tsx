/**
 * @file alert-dialog.tsx
 * @description Accessible destructive confirmation dialog primitives (`role="alertdialog"`) styled with Prune's theme tokens.
 * @architecture Built on `@radix-ui/react-dialog` with outside-click dismissal blocked and optional `busy` lock during async mutations.
 * @agent_note Prefer `AlertDialog` over generic `Dialog` for irreversible destructive confirmations (e.g. permanent Trash purge).
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as React from "react";
import { cn } from "@/shared-ui/format";

const AlertDialog = DialogPrimitive.Root;

const AlertDialogTrigger = DialogPrimitive.Trigger;

const AlertDialogPortal = DialogPrimitive.Portal;

const AlertDialogOverlay = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Overlay>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
	<DialogPrimitive.Overlay
		ref={ref}
		className={cn(
			"prune-window-overlay fixed inset-0 z-[var(--z-modal)] bg-[var(--surface-overlay)] transition-opacity duration-150 motion-reduce:transition-none",
			className,
		)}
		{...props}
	/>
));
AlertDialogOverlay.displayName = "AlertDialogOverlay";

const AlertDialogContent = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
		busy?: boolean;
	}
>(
	(
		{
			className,
			busy = false,
			onEscapeKeyDown,
			onPointerDownOutside,
			onInteractOutside,
			...props
		},
		ref,
	) => (
		<AlertDialogPortal>
			<AlertDialogOverlay />
			<div className="pointer-events-none fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4">
				<DialogPrimitive.Content
					ref={ref}
					role="alertdialog"
					onEscapeKeyDown={(event) => {
						if (busy) event.preventDefault();
						onEscapeKeyDown?.(event);
					}}
					onPointerDownOutside={(event) => {
						event.preventDefault();
						onPointerDownOutside?.(event);
					}}
					onInteractOutside={(event) => {
						event.preventDefault();
						onInteractOutside?.(event);
					}}
					className={cn(
						"pointer-events-auto relative grid w-[94vw] max-w-md gap-4 rounded-[var(--radius-sheet)] border border-[var(--border-default)] bg-[var(--surface-panel)] p-5 text-[var(--ink-primary)] [box-shadow:var(--shadow-overlay)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]",
						className,
					)}
					{...props}
				/>
			</div>
		</AlertDialogPortal>
	),
);
AlertDialogContent.displayName = "AlertDialogContent";

function AlertDialogHeader({
	className,
	...props
}: React.HTMLAttributes<HTMLDivElement>) {
	return (
		<div
			className={cn("flex flex-col gap-1.5 text-left", className)}
			{...props}
		/>
	);
}
AlertDialogHeader.displayName = "AlertDialogHeader";

function AlertDialogFooter({
	className,
	...props
}: React.HTMLAttributes<HTMLDivElement>) {
	return (
		<div
			className={cn(
				"flex flex-col-reverse gap-2 border-t border-[var(--border-subtle)] pt-3.5 sm:flex-row sm:justify-end",
				className,
			)}
			{...props}
		/>
	);
}
AlertDialogFooter.displayName = "AlertDialogFooter";

const AlertDialogTitle = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Title>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
	<DialogPrimitive.Title
		ref={ref}
		className={cn(
			"text-sm font-semibold leading-snug tracking-tight text-[var(--ink-primary)]",
			className,
		)}
		{...props}
	/>
));
AlertDialogTitle.displayName = "AlertDialogTitle";

const AlertDialogDescription = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Description>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
	<DialogPrimitive.Description
		ref={ref}
		className={cn(
			"text-xs leading-relaxed text-[var(--ink-muted)] select-text",
			className,
		)}
		{...props}
	/>
));
AlertDialogDescription.displayName = "AlertDialogDescription";

const AlertDialogCancel = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Close>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Close>
>(({ className, ...props }, ref) => (
	<DialogPrimitive.Close
		ref={ref}
		className={cn(
			"inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3.5 text-xs font-medium text-[var(--ink-primary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-45",
			className,
		)}
		{...props}
	/>
));
AlertDialogCancel.displayName = "AlertDialogCancel";

const AlertDialogAction = React.forwardRef<
	HTMLButtonElement,
	React.ButtonHTMLAttributes<HTMLButtonElement> & {
		variant?: "primary" | "danger";
	}
>(({ className, variant = "danger", type = "button", ...props }, ref) => (
	<button
		ref={ref}
		type={type}
		className={cn(
			"inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--radius-control)] px-3.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-45",
			variant === "danger"
				? "border border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] text-[var(--signal-danger)] hover:bg-[var(--signal-danger)]/20"
				: "bg-[var(--accent-prune)] text-[var(--accent-prune-ink)] hover:bg-[var(--accent-prune-hover)]",
			className,
		)}
		{...props}
	/>
));
AlertDialogAction.displayName = "AlertDialogAction";

export {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogOverlay,
	AlertDialogPortal,
	AlertDialogTitle,
	AlertDialogTrigger,
};
