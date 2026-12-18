/**
 * @file dialog.tsx
 * @description Radix UI modal dialog primitives styled with Prune's surface, border, radius, and z-index tokens.
 * @architecture UI primitive layer in `src/mainview/components/ui/` used by `CommandDialog`, `ModalSheet`, and feature dialogs.
 * @agent_note Uses `--z-modal` and `--surface-overlay` CSS variables; keep `DialogTitle` accessible and preserve focus-visible rings.
 */
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import * as React from "react";
import { cn } from "@/shared-ui/format";

const Dialog = DialogPrimitive.Root;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

const DialogOverlay = React.forwardRef<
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
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef<
	React.ElementRef<typeof DialogPrimitive.Content>,
	React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
		showCloseButton?: boolean;
		preventClose?: boolean;
	}
>(
	(
		{
			className,
			children,
			showCloseButton = true,
			preventClose = false,
			onEscapeKeyDown,
			onPointerDownOutside,
			onInteractOutside,
			...props
		},
		ref,
	) => (
		<DialogPortal>
			<DialogOverlay />
			<div className="pointer-events-none fixed inset-0 z-[var(--z-modal)] flex items-center justify-center p-4">
				<DialogPrimitive.Content
					ref={ref}
					onEscapeKeyDown={(event) => {
						if (preventClose) event.preventDefault();
						onEscapeKeyDown?.(event);
					}}
					onPointerDownOutside={(event) => {
						if (preventClose) event.preventDefault();
						onPointerDownOutside?.(event);
					}}
					onInteractOutside={(event) => {
						if (preventClose) event.preventDefault();
						onInteractOutside?.(event);
					}}
					className={cn(
						"pointer-events-auto relative grid w-[94vw] max-w-lg gap-4 rounded-[var(--radius-sheet)] border border-[var(--border-default)] bg-[var(--surface-panel)] p-5 text-[var(--ink-primary)] [box-shadow:var(--shadow-overlay)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]",
						className,
					)}
					{...props}
				>
					{children}
					{showCloseButton && (
						<DialogPrimitive.Close
							disabled={preventClose}
							aria-label="Close"
							className="absolute right-4 top-4 cursor-pointer rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:pointer-events-none disabled:opacity-45"
						>
							<X className="h-4 w-4" />
							<span className="sr-only">Close</span>
						</DialogPrimitive.Close>
					)}
				</DialogPrimitive.Content>
			</div>
		</DialogPortal>
	),
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

function DialogHeader({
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
DialogHeader.displayName = "DialogHeader";

function DialogFooter({
	className,
	...props
}: React.HTMLAttributes<HTMLDivElement>) {
	return (
		<div
			className={cn(
				"flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
				className,
			)}
			{...props}
		/>
	);
}
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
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
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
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
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogOverlay,
	DialogPortal,
	DialogTitle,
	DialogTrigger,
};
