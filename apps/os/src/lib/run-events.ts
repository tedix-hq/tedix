import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { followsEveryEvent } from "@tedix/api-contract/schemas/provider-events";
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

export type RunEventState = {
	text: string;
	warn?: boolean;
	done?: boolean;
};

/**
 * The sign-in that can send events. The organization's default account cannot,
 * so being signed in there does not count.
 */
export function runEventConnection(
	rows: readonly ConnectionInventoryRow[],
	currentAccountId?: string | null,
): RunEventState & { accountId?: string } {
	const connected = rows.filter(
		({ connection }) => connection?.status === "connected",
	);
	const named = connected.filter((row) => row.connectionInstanceId);
	const row =
		named.find((row) => row.connectionInstanceId === currentAccountId) ??
		named[0];
	if (row)
		return {
			text: row.connection?.connectedAt
				? `signed in since ${formatDateTime(new Date(row.connection.connectedAt * 1000))}`
				: "signed in",
			done: true,
			accountId: row.connectionInstanceId,
		};
	if (connected.length)
		return {
			text: "signed in, but finished runs need their own sign-in. Choose Connect",
		};
	// Only a named account's trouble matters; the default one is not used here.
	const account = rows.find((row) => row.connectionInstanceId) ?? rows[0];
	if (!account || account.accountState === "missing")
		return { text: "not connected" };
	if (
		account.accountState === "unknown" ||
		account.accountState === "restricted"
	)
		return { text: "could not be checked", warn: true };
	return { text: "the sign-in has ended", warn: true };
}

/** The triggers that follow every finished run, newest first. */
export function runFollowers(
	triggers: readonly Trigger[],
	providerId: string,
	event: string,
): Trigger[] {
	return triggers.filter((trigger) =>
		followsEveryEvent(trigger, providerId, event),
	);
}

/**
 * What was seen of finished runs, and nothing more. A trigger that is switched
 * on proves no delivery, and an event that arrived may not have been passed on,
 * so this says "not set up" until one run really reached the chosen tedi.
 */
export function runEventDelivery(
	followers: readonly Trigger[],
	tediName: string,
): RunEventState {
	if (!followers.length)
		return { text: "not set up. No tedi follows finished runs yet." };
	const latest = (
		key: "lastDispatchAt" | "lastNotificationAt",
		from: readonly Trigger[],
	) =>
		from
			.map((trigger) => trigger[key])
			.filter((at) => at !== null)
			.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	const when = (at: string) => formatDateTime(new Date(at));
	// Only a trigger that received an event can have passed a real one on.
	const passed = latest(
		"lastDispatchAt",
		followers.filter((trigger) => trigger.lastNotificationAt),
	);
	const stopped = followers.every((trigger) => trigger.status === "error");
	if (passed) {
		const seen = `a finished run was last passed to ${tediName} on ${when(passed)}.`;
		return stopped
			? { text: `stopped by an error; ${seen}`, warn: true }
			: { text: seen, done: true };
	}
	if (stopped)
		return {
			text: `not set up. An error stopped it before a finished run reached ${tediName}.`,
			warn: true,
		};
	const received = latest("lastNotificationAt", followers);
	return {
		text: received
			? `not set up yet. An event arrived on ${when(received)}, but none was passed to ${tediName}.`
			: `not set up until a finished run reaches ${tediName}. None has arrived yet.`,
	};
}
