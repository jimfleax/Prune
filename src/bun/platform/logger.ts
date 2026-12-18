/**
 * @file logger.ts
 * @description Structured domain logger with automatic redaction of bearer tokens, credentials, and URL passwords.
 * @architecture Platform-layer logging utility in `src/bun/platform/` used across backend engine and domain modules.
 * @agent_note Always route diagnostic messages through `log()` or `redactSensitiveText()` before printing or persisting.
 */

/** Supported log severity levels. */
export type LogLevel = "info" | "warn" | "error";

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]"],
	[/Authorization:\s*(?:Bearer\s+)?[^\s]+/gi, "Authorization: [REDACTED]"],
	[/(token|password|passwd|secret|api_key)=([^\s&"']+)/gi, "$1=[REDACTED]"],
	[/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED]:[REDACTED]@"],
];

/**
 * Redacts common secret patterns (Bearer tokens, Basic auth, query/env secrets, URL credentials) from log text.
 * @param input - Raw log message.
 * @returns Sanitized string with secrets replaced by `[REDACTED]`.
 */
export function redactSensitiveText(input: string): string {
	let output = input;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		output = output.replace(pattern, replacement);
	}
	return output;
}

/**
 * Logs a redacted message prefixed with `[prune:<domain>]` to stdout/stderr.
 * @param domain - Logical subsystem or domain name.
 * @param level - Severity level (`info`, `warn`, or `error`).
 * @param message - Message text to redact and emit.
 */
export function log(domain: string, level: LogLevel, message: string): void {
	const safeMessage = redactSensitiveText(message);
	const line = `[prune:${domain}] ${safeMessage}`;
	if (level === "error") {
		console.error(line);
	} else if (level === "warn") {
		console.warn(line);
	} else {
		console.log(line);
	}
}
