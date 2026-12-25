import { run } from "./shell";

/** How a tool on this Mac lets Tedix Cloud follow its finished runs. */
export interface RunEventSource {
	/** The tool's own command that prints its MCP address as JSON. */
	addressCommand: readonly string[];
	/** The event the tool sends when a run ends. */
	event: string;
	/** The least access that lets Tedix read those events. */
	scopes: readonly string[];
	/** What to do when the tool cannot be reached from outside this Mac. */
	turnOnSay: string;
	/** What to do when the tool gives no address. */
	retrySay: string;
}

export interface RunEventAddress {
	address?: string;
	problem?: string;
}

/**
 * The address the tool itself reported, and only when the tool says it is its
 * remote one. Nothing here builds an address from a host name or a relay.
 */
export function parseRunEventAddress(
	output: string,
	source: RunEventSource,
): RunEventAddress {
	let value: unknown;
	try {
		value = JSON.parse(output);
	} catch {
		return { problem: source.retrySay };
	}
	const { url, connect } = (value ?? {}) as {
		url?: unknown;
		connect?: unknown;
	};
	if (typeof url !== "string" || typeof connect !== "boolean")
		return { problem: source.retrySay };
	if (!connect) return { problem: source.turnOnSay };
	const address = URL.parse(url);
	if (
		address?.protocol !== "https:" ||
		address.username ||
		address.password ||
		address.search ||
		address.hash
	)
		return { problem: source.retrySay };
	return { address: address.href };
}

export async function readRunEventAddress(
	command: string,
	source: RunEventSource,
): Promise<RunEventAddress> {
	const result = await run(command, [...source.addressCommand], {
		stdoutOnly: true,
		timeoutMs: 15_000,
	});
	return result.ok
		? parseRunEventAddress(result.output, source)
		: { problem: source.retrySay };
}

/** The Connections page, filled in with the tool's address for review. */
export function followRunsPath(
	address: string,
	name: string,
	source: RunEventSource,
): string {
	return `/admin/connections?${new URLSearchParams({
		server: address,
		serverName: name,
		scopes: source.scopes.join(","),
	})}`;
}
