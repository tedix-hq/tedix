import { isRecord } from "@tedix/api-contract/utils/is-record";

type PersistedWidgetState = {
	__tedixWidgetState: {
		identity: string;
		interactionState: Record<string, unknown>;
		version: 1;
	};
};

function readNestedString(
	value: Record<string, unknown> | null | undefined,
	path: string[],
): string | null {
	let current: unknown = value;
	for (const key of path) {
		if (!isRecord(current)) return null;
		current = current[key];
	}
	return typeof current === "string" && current.length > 0 ? current : null;
}

export function stableSerialize(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
	}
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stableSerialize(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

export function hashString(value: string): string {
	let hash = 5381;
	for (let index = 0; index < value.length; index += 1) {
		hash = (hash * 33) ^ value.charCodeAt(index);
	}
	return (hash >>> 0).toString(36);
}

export function buildWidgetStateIdentity(options: {
	data: Record<string, unknown> | null | undefined;
	input: unknown;
	responseMeta: Record<string, unknown> | null;
	spec: Record<string, unknown> | null;
}): string {
	const resourceUri = readNestedString(options.responseMeta, [
		"ui",
		"resourceUri",
	]);
	const toolCallId =
		readNestedString(options.responseMeta, ["viewUUID"]) ??
		readNestedString(options.responseMeta, ["toolCallId"]) ??
		readNestedString(options.responseMeta, ["tool_call_id"]) ??
		readNestedString(options.responseMeta, ["callId"]);
	const route =
		typeof window !== "undefined"
			? `${window.location.pathname}${window.location.search}`
			: "ssr";

	return hashString(
		stableSerialize({
			data: options.data,
			input: options.input,
			resourceUri,
			route,
			spec: options.spec,
			toolCallId,
		}),
	);
}

export function readPersistedInteractionState(
	widgetState: Record<string, unknown>,
	identity: string,
): Record<string, unknown> {
	const envelope = widgetState.__tedixWidgetState;
	if (!isRecord(envelope)) return {};
	if (envelope.version !== 1 || envelope.identity !== identity) return {};
	return isRecord(envelope.interactionState) ? envelope.interactionState : {};
}

export function createPersistedWidgetState(
	identity: string,
	interactionState: Record<string, unknown>,
): PersistedWidgetState {
	return {
		__tedixWidgetState: {
			identity,
			interactionState,
			version: 1,
		},
	};
}

export function diffInteractionState(
	snapshot: Record<string, unknown>,
	baseState: Record<string, unknown>,
): Record<string, unknown> {
	const interactionState: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(snapshot)) {
		if (key === "_host" || key.startsWith("__")) continue;
		if (stableSerialize(value) !== stableSerialize(baseState[key])) {
			interactionState[key] = value;
		}
	}
	return interactionState;
}
