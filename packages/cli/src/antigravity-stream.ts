import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Result usage is cumulative; step usage must not be added to it again. */
export function antigravityStreamEvent(raw: unknown) {
	if (!isRecord(raw) || typeof raw.event !== "string") return undefined;
	const type = raw.event;
	const body = isRecord(raw[type]) ? raw[type] : {};
	const usage = isRecord(body.usage) ? body.usage : undefined;
	const count = (key: string) =>
		typeof usage?.[key] === "number" &&
		Number.isSafeInteger(usage[key]) &&
		usage[key] >= 0
			? usage[key]
			: 0;
	return {
		type,
		session:
			typeof raw.conversation_id === "string"
				? raw.conversation_id
				: typeof body.conversation_id === "string"
					? body.conversation_id
					: undefined,
		text:
			type === "result"
				? typeof body.response === "string"
					? body.response
					: ""
				: body.step_type === "agent_response" &&
					  typeof body.text_delta === "string"
					? body.text_delta
					: "",
		tool:
			body.step_type === "tool"
				? typeof body.tool_name === "string"
					? body.tool_name
					: isRecord(body.tool_info) && typeof body.tool_info.name === "string"
						? body.tool_info.name
						: undefined
				: undefined,
		step: body.step_index,
		failed: type === "result" && body.status !== "SUCCESS",
		error: typeof body.error === "string" ? body.error : undefined,
		turns: typeof body.num_turns === "number" ? body.num_turns : undefined,
		usage:
			type === "result" && usage
				? (() => {
						const cached = count("cache_read_tokens");
						const reasoning = count("thinking_tokens");
						return {
							// Antigravity reports uncached input_tokens separately from cache_read_tokens.
							input: count("input_tokens") + cached,
							output: Math.max(count("output_tokens"), reasoning),
							cached,
							reasoning,
						};
					})()
				: undefined,
	};
}
