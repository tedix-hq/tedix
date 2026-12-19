import { unwrapMcpContent } from "./chat-mcp-content";

/**
 * Parse `raw` as JSON, also accepting one level of string escaping
 * (`[{\"type\":\"text\"}]`), which is how a payload looks once it has been
 * embedded in another JSON string.
 */
function parseJsonLoose(raw: string): { value: unknown } | null {
	const trimmed = raw.trim();
	if (!/^[[{]/.test(trimmed)) return null;
	try {
		return { value: JSON.parse(trimmed) };
	} catch {
		// Fall through to the escaped reading.
	}
	if (!trimmed.includes('\\"')) return null;
	try {
		const unescaped: unknown = JSON.parse(`"${trimmed}"`);
		if (typeof unescaped !== "string") return null;
		return { value: JSON.parse(unescaped) };
	} catch {
		return null;
	}
}

export type JsonPayload =
	| { complete: true; value: unknown; raw: string }
	/** The server shortened the payload (`…`), so it no longer parses. */
	| { complete: false; raw: string };

/** Read a JSON payload that may have been cut short with a trailing `…`. */
function readJsonPayload(raw: string): JsonPayload | null {
	const trimmed = raw.trim();
	if (!/^[[{]/.test(trimmed)) return null;
	const parsed = parseJsonLoose(trimmed);
	if (parsed) return { complete: true, value: parsed.value, raw: trimmed };
	return { complete: false, raw: trimmed.replace(/…$/, "") };
}

export type WriteApprovalRequest = {
	/** The server's plain summary, e.g. `Create sheet “Plan”`. */
	summary: string;
	/** Extra paragraphs between the summary and the "Nothing has been executed" line. */
	note: string | null;
	/** "Nothing has been executed. Reply “approve” …", as the server wrote it. */
	instruction: string;
	toolName: string;
	appSlug: string | null;
	requestId: string | null;
	args: JsonPayload | null;
};

const NOT_EXECUTED = /Nothing has been executed\.?/;

/**
 * Read the Home write-approval message (`kernelWriteCardContent`):
 *
 *     Create sheet “Plan”.
 *     Nothing has been executed. Reply “approve” or “yes” to proceed, …
 *     ### Details
 *     Tool: `os.create_os_output` on acme
 *     Request: <uuid>
 *     Arguments: {…}
 *
 * Accepts the paragraph form the server writes and the same text flattened
 * to one line. Returns null for anything else.
 */
export function parseWriteApprovalRequest(
	text: string,
): WriteApprovalRequest | null {
	const notExecuted = NOT_EXECUTED.exec(text);
	if (!notExecuted) return null;
	const tool =
		/(?:^|\s)Tool:\s*`?([A-Za-z0-9_.:-]+?)`?(?:\s+on\s+([A-Za-z0-9_.-]+?))?\.?(?=\s|$)/.exec(
			text,
		);
	if (!tool || tool.index < notExecuted.index) return null;
	const argsMatch = /(?:^|\s)Arguments:\s*/.exec(text);
	const request = /(?:^|\s)Request:\s*([A-Za-z0-9_-]+)/.exec(text);
	const lead = text.slice(0, notExecuted.index).trim();
	const paragraphs = lead
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter(Boolean);
	const summary = (paragraphs[0] ?? "").replace(/\.$/, "").trim();
	if (!summary) return null;
	const details = /(?:#{1,6}\s*)?\bDetails\b:?/.exec(
		text.slice(notExecuted.index),
	);
	const instructionEnd = details
		? notExecuted.index + details.index
		: tool.index;
	return {
		summary,
		note: paragraphs.slice(1).join("\n\n") || null,
		instruction: text
			.slice(notExecuted.index, instructionEnd)
			.replace(/\s+/g, " ")
			.trim(),
		toolName: tool[1]!,
		appSlug: tool[2] ?? null,
		requestId: request?.[1] ?? null,
		args: argsMatch
			? readJsonPayload(text.slice(argsMatch.index + argsMatch[0].length))
			: null,
	};
}

export type WriteFailure = {
	toolName: string;
	appSlug: string | null;
	/** Plain error text, unwrapped from an MCP content array when it was one. */
	error: string;
};

/**
 * Read `Approved write <tool> on <app> failed: <error>`, where the error is
 * often a raw MCP content array.
 */
export function parseWriteFailure(text: string): WriteFailure | null {
	const match =
		/^\s*Approved write ([A-Za-z0-9_.:-]+)(?: on ([A-Za-z0-9_.-]+))? failed:\s*([\s\S]*)$/.exec(
			text,
		);
	if (!match) return null;
	return {
		toolName: match[1]!,
		appSlug: match[2] ?? null,
		error: plainError(match[3]!),
	};
}

/** Error text with any MCP content array or `{error|message}` object unwrapped. */
function plainError(raw: string): string {
	const trimmed = raw.trim();
	const parsed = parseJsonLoose(trimmed);
	if (parsed) {
		const text = unwrapMcpContent(parsed.value);
		if (text) return text;
		const record =
			parsed.value && typeof parsed.value === "object"
				? (parsed.value as Record<string, unknown>)
				: null;
		for (const key of ["message", "error"]) {
			if (typeof record?.[key] === "string" && record[key]) {
				return record[key] as string;
			}
		}
	}
	return trimmed || "No reason was given.";
}
