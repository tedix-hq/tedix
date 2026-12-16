export interface WorkersAiTransportToolCall {
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

interface RecoverableResult {
	text: string;
	toolCalls: WorkersAiTransportToolCall[];
}

/** Coerce a provider tool-call argument blob (string or object) to an object. */
export function toArgsObject(raw: unknown): Record<string, unknown> {
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		return raw as Record<string, unknown>;
	}
	if (typeof raw === "string") {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			/* fall through */
		}
	}
	return {};
}

const TOOL_CALL_BEGIN = "<|tool_call_begin|>";
const TOOL_CALL_ARGUMENT_BEGIN = "<|tool_call_argument_begin|>";
const TOOL_CALL_END = "<|tool_call_end|>";
const TOOL_CALL_NAME_RE = /\s*([\w.:-]+)\s*/y;

/**
 * Replace each `BEGIN name ARGUMENT_BEGIN args END` span, as the regex
 * `BEGIN\s*([\w.:-]+)\s*ARGUMENT_BEGIN([\s\S]*?)END` would, in linear time.
 * A lazy-body regex rescans the remainder once per unterminated BEGIN token.
 */
function replaceInlineToolCallTokens(
	text: string,
	replace: (rawName: string, rawArgs: string) => string,
): string {
	let output = "";
	let position = 0;
	let searchFrom = 0;
	// Cached next END position; it only moves forward.
	let endAt = -1;
	for (;;) {
		const begin = text.indexOf(TOOL_CALL_BEGIN, searchFrom);
		if (begin === -1) break;
		TOOL_CALL_NAME_RE.lastIndex = begin + TOOL_CALL_BEGIN.length;
		const name = TOOL_CALL_NAME_RE.exec(text);
		if (
			!name?.[1] ||
			!text.startsWith(TOOL_CALL_ARGUMENT_BEGIN, TOOL_CALL_NAME_RE.lastIndex)
		) {
			searchFrom = begin + 1;
			continue;
		}
		const argsStart =
			TOOL_CALL_NAME_RE.lastIndex + TOOL_CALL_ARGUMENT_BEGIN.length;
		if (endAt < argsStart) endAt = text.indexOf(TOOL_CALL_END, argsStart);
		if (endAt === -1) break;
		output +=
			text.slice(position, begin) +
			replace(name[1], text.slice(argsStart, endAt));
		position = endAt + TOOL_CALL_END.length;
		searchFrom = position;
	}
	return output + text.slice(position);
}

/**
 * Fallback for models that emit their native chat-template tool-call tokens
 * inline in `content` instead of populating the structured `tool_calls` field
 * (observed live: Kimi-K2-style
 * `<|tool_calls_section_begin|><|tool_call_begin|>functions.name:0<|tool_call_argument_begin|>{…}<|tool_call_end|><|tool_calls_section_end|>`).
 * Reconstructs `toolCalls` from the tokens and strips them from `text` so raw
 * special tokens never surface as assistant prose.
 */
export function recoverInlineToolCallTokens<T extends RecoverableResult>(
	result: T,
): T {
	if (!result.text.includes("<|tool_call_begin|>")) {
		return result;
	}
	const recovered: WorkersAiTransportToolCall[] = [];
	const text = replaceInlineToolCallTokens(result.text, (rawName, rawArgs) => {
		// `functions.list_skills:0` → `list_skills`
		const name = rawName.replace(/^functions\./, "").replace(/:\d+$/, "");
		recovered.push({
			id: `call_${result.toolCalls.length + recovered.length}_${name || "tool"}`,
			name,
			arguments: toArgsObject(rawArgs.trim()),
		});
		return "";
	})
		.replace(/<\|tool_calls_section_(?:begin|end)\|>/g, "")
		.trim();
	return {
		...result,
		text,
		toolCalls: [...result.toolCalls, ...recovered],
	};
}

/**
 * Leading shape of a bare-JSON attempted tool call emitted as prose. Key
 * variants observed live: `"name"` + `"parameters"|"arguments"` (OpenAI shape)
 * and `"tool"` + `"args"` (the
 * model answered `{"tool": "artifact_write_file", "args": {…}}` as literal text
 * and a name-only regex let it through to the operator — and stripped its
 * truncated siblings to EMPTY assistant messages).
 */
const BARE_JSON_TOOL_CALL_RE =
	/^\s*\{\s*"(?:name|tool)"\s*:\s*"([\w.:-]+)"\s*,\s*"(?:parameters|arguments|args|input)"\s*:/;

/** Strip a ```json …``` / ``` …``` fence so fenced bare calls also recover. */
function stripCodeFence(text: string): string {
	// String scan instead of a lazy-body regex, which is quadratic on long
	// whitespace runs in model output.
	if (!text.startsWith("```")) return text;
	const end = text.trimEnd();
	if (end.length < 6 || !end.endsWith("```")) return text;
	let body = end.slice(3, -3);
	if (body.startsWith("json")) body = body.slice(4);
	return body.trim() || text;
}

/**
 * Fallback for models that emit an OpenAI-shaped tool call as literal TEXT
 * instead of populating the structured `tool_calls` field (observed live: a
 * delegated tedi answered with `{"name": "tedix_mcp_code", "parameters": {…}}`
 * as its final message). Only applied when the request offered tools — a plain
 * JSON ANSWER of coincidentally similar shape is possible, but a tool-offered
 * turn starting with `{"name": "...", "parameters": ...}` is overwhelmingly an
 * attempted call.
 *
 * A parseable blob becomes a real tool call. An UNPARSEABLE one (typically
 * truncated at max_tokens) is stripped to empty text — surfacing nothing lets
 * the caller's empty-round guard retry, instead of showing hallucinated JSON
 * prose to the operator.
 */
export function recoverBareJsonToolCallText<T extends RecoverableResult>(
	result: T,
): T {
	if (result.toolCalls.length > 0) return result;
	const text = stripCodeFence(result.text.trim());
	if (!BARE_JSON_TOOL_CALL_RE.test(text)) return result;
	try {
		const parsed = JSON.parse(text) as {
			name?: unknown;
			tool?: unknown;
			parameters?: unknown;
			arguments?: unknown;
			args?: unknown;
			input?: unknown;
		};
		const name =
			typeof parsed.name === "string" && parsed.name.length > 0
				? parsed.name
				: typeof parsed.tool === "string" && parsed.tool.length > 0
					? parsed.tool
					: null;
		if (name) {
			return {
				...result,
				text: "",
				toolCalls: [
					{
						id: `call_0_${name}`,
						name,
						arguments: toArgsObject(
							parsed.parameters ??
								parsed.arguments ??
								parsed.args ??
								parsed.input,
						),
					},
				],
			};
		}
		return result;
	} catch {
		return { ...result, text: "" };
	}
}
