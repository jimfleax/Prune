/**
 * @file input.tsx
 * @description Styled shadcn-pattern text input primitive bound to Prune's surface, border, and focus tokens.
 * @architecture UI primitive layer in `src/mainview/components/ui/`.
 * @agent_note Preserves keyboard focus-visible outline and `select-text` behavior.
 */
import * as React from "react";
import { cn } from "@/shared-ui/format";

const Input = React.forwardRef<
	HTMLInputElement,
	React.InputHTMLAttributes<HTMLInputElement>
>(({ className, type = "text", ...props }, ref) => (
	<input
		ref={ref}
		type={type}
		className={cn(
			"flex h-8 w-full rounded-[var(--radius-control)] border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--ink-primary)] placeholder:text-[var(--ink-subtle)] transition-colors focus:border-[var(--border-focus)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-45",
			className,
		)}
		{...props}
	/>
));
Input.displayName = "Input";

export { Input };
