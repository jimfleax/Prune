export type LogLevel = "info" | "warn" | "error";

export interface RedactedLogEntry {
	ts: number;
	domain: string;
	level: LogLevel;
	message: string;
}

const MAX_RING_ENTRIES = 200;
const recentLogs: RedactedLogEntry[] = [];

const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]"],
	[/Authorization:\s*(?:Bearer\s+)?[^\s]+/gi, "Authorization: [REDACTED]"],
	[/(token|password|passwd|secret|api_key)=([^\s&"']+)/gi, "$1=[REDACTED]"],
	[/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1[REDACTED]:[REDACTED]@"],
];

export function redactSensitiveText(input: string): string {
	let output = input;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		output = output.replace(pattern, replacement);
	}
	return output;
}

export function log(domain: string, level: LogLevel, message: string): void {
	const safeMessage = redactSensitiveText(message);
	recentLogs.push({
		ts: Date.now(),
		domain,
		level,
		message: safeMessage,
	});
	if (recentLogs.length > MAX_RING_ENTRIES) {
		recentLogs.shift();
	}

	const line = `[prune:${domain}] ${safeMessage}`;
	if (level === "error") {
		console.error(line);
	} else if (level === "warn") {
		console.warn(line);
	} else {
		console.log(line);
	}
}

export function getRecentLogs(): RedactedLogEntry[] {
	return [...recentLogs];
}
