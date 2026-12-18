import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { ChannelSubscription } from "./event-poll-client";

/** Parse `--param key=value` filters. */
export function parseChannelFilters(
	params: readonly string[] | undefined,
): Record<string, string> {
	const filters: Record<string, string> = {};
	for (const entry of params ?? []) {
		const equals = entry.indexOf("=");
		const key = equals > 0 ? entry.slice(0, equals).trim() : "";
		const value = equals > 0 ? entry.slice(equals + 1).trim() : "";
		if (!/^[a-z_]{1,64}$/.test(key) || !value || value.length > 128)
			throw new Error(`--param must be <key=value>, got "${entry}"`);
		if (key === "organization_id")
			throw new Error("organization_id comes from --organization, not --param");
		filters[key] = value;
	}
	return filters;
}

type EventDefinition = {
	name: string;
	delivery: string[];
	argumentKeys: string[];
};

function eventDefinitions(result: unknown): EventDefinition[] {
	if (!isRecord(result) || !Array.isArray(result.events)) return [];
	return result.events.flatMap((event) => {
		if (!isRecord(event) || typeof event.name !== "string") return [];
		const delivery = Array.isArray(event.delivery)
			? event.delivery.filter(
					(mode): mode is string => typeof mode === "string",
				)
			: [];
		const properties =
			isRecord(event.inputSchema) && isRecord(event.inputSchema.properties)
				? Object.keys(event.inputSchema.properties)
				: [];
		return [{ name: event.name, delivery, argumentKeys: properties }];
	});
}

/**
 * Choose the subscriptions: every pollable event (or the requested ones), each
 * with the organization and only the filters its inputSchema accepts.
 */
export function planSubscriptions(input: {
	agentSessionKey?: string;
	listResult: unknown;
	organizationId: string;
	requested: readonly string[];
	filters: Record<string, string>;
}): ChannelSubscription[] {
	const pollable = eventDefinitions(input.listResult).filter((event) =>
		event.delivery.includes("poll"),
	);
	const chosen = input.requested.length
		? input.requested.map((name) => {
				const found = pollable.find((event) => event.name === name);
				if (!found)
					throw new Error(
						`Event "${name}" is not offered for polling. Offered: ${pollable.map((event) => event.name).join(", ") || "none"}`,
					);
				return found;
			})
		: pollable;
	if (!chosen.length)
		throw new Error("The gateway offers no pollable events for this login");
	for (const key of Object.keys(input.filters)) {
		if (!chosen.some((event) => event.argumentKeys.includes(key)))
			throw new Error(`No selected event accepts the filter "${key}"`);
	}
	return chosen.map((event) => ({
		name: event.name,
		cursor: null,
		arguments: {
			organization_id: input.organizationId,
			...(event.name === "home.run.finished" &&
			input.agentSessionKey &&
			event.argumentKeys.includes("agent_session_key")
				? { agent_session_key: input.agentSessionKey }
				: {}),
			...Object.fromEntries(
				Object.entries(input.filters).filter(([key]) =>
					event.argumentKeys.includes(key),
				),
			),
		},
	}));
}
