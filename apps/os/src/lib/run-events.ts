import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import type { osApi } from "@/lib/api";
import { formatDateTime } from "@/lib/time";

type Trigger = Awaited<ReturnType<typeof osApi.providerEvents.list>>[number];

/** The provider that signs in to exactly this MCP server, if there is one. */
export function providerForServer(
	providers: readonly ConnectionProvider[],
	server: string,
): ConnectionProvider | undefined {
	const address = URL.parse(server)?.href;
	return address
		? providers.find(
				({ mcpServerUrl }) =>
					mcpServerUrl && URL.parse(mcpServerUrl)?.href === address,
			)
		: undefined;
}

export type RunEventState = { text: string; warn?: boolean; done?: boolean };

export function runEventConnection(
	rows: readonly ConnectionInventoryRow[],
): RunEventState {
	const [row] = rows
		.filter(({ connection }) => connection?.status === "connected")
		.concat(rows);
	if (!row) return { text: "not connected" };
	if (row.connection?.status === "connected")
		return {
			text: row.connection.connectedAt
				? `signed in since ${formatDateTime(new Date(row.connection.connectedAt * 1000))}`
				: "signed in",
			done: true,
		};
	if (row.accountState === "missing") return { text: "not connected" };
	if (row.accountState === "unknown" || row.accountState === "restricted")
		return { text: "could not be checked", warn: true };
	return { text: "the sign-in has ended", warn: true };
}

/**
 * What was seen of finished runs, and nothing more. A trigger that is switched
 * on proves no delivery, and an event that arrived may not have been passed on.
 */
export function runEventDelivery(
	triggers: readonly Trigger[],
	providerId: string,
	event: string,
): RunEventState {
	const mine = triggers.filter(
		(trigger) =>
			trigger.adapter === "mcp_events" &&
			trigger.providerId === providerId &&
			trigger.resourceKey === event &&
			trigger.status !== "disabled",
	);
	if (!mine.length)
		return { text: "not set up. No tedi follows finished runs yet." };
	const latest = (key: "lastDispatchAt" | "lastNotificationAt") =>
		mine
			.map((trigger) => trigger[key])
			.filter((at) => at !== null)
			.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	const passed = latest("lastDispatchAt");
	const received = latest("lastNotificationAt");
	const seen = passed
		? `a finished run was last passed to a tedi on ${formatDateTime(new Date(passed))}`
		: received
			? `an event arrived on ${formatDateTime(new Date(received))}, but none was passed to a tedi yet`
			: "not confirmed. No finished run has arrived yet";
	if (mine.every((trigger) => trigger.status === "error"))
		return {
			text: `stopped by an error; ${seen}.`,
			warn: true,
		};
	return { text: `${seen}.`, done: Boolean(passed) };
}
