import { getAgentSessionRequestPrompts } from "@tedix/db/queries/agent-session-turn-reads";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { AgentSessionRequestRow } from "@tedix/db/schema/agent-session-requests";
import { refs, type SessionScope } from "./agent-session-ledger-scope";

export async function groupLedgerRequests(
	db: DbQueryClient,
	scope: SessionScope,
	active: readonly AgentSessionRequestRow[],
	resolved: readonly AgentSessionRequestRow[],
) {
	const { prompt, byRef } = refs([...active, ...resolved]);
	const origins = await getAgentSessionRequestPrompts(db, {
		...scope,
		ids: active
			.filter(
				(row) =>
					row.kind === "request" ||
					row.kind === "question" ||
					row.kind === "decision" ||
					row.kind === "idea" ||
					row.kind === "issue",
			)
			.map((row) => row.id),
	});
	const originById = new Map(origins.map(({ id, message }) => [id, message]));
	const refsByMessage = new Map<string, string[]>();
	for (const [index, row] of active.entries()) {
		const message = originById.get(row.id);
		if (!message) continue;
		const ref = prompt[index]!.ref;
		const group = refsByMessage.get(message) ?? [];
		group.push(ref);
		refsByMessage.set(message, group);
	}
	return {
		prompt,
		byRef,
		openRefs: new Set(prompt.slice(0, active.length).map((row) => row.ref)),
		originGroups: [...refsByMessage]
			.map(([message, refs]) => `${refs.join(", ")}:\n${message}`)
			.join("\n\n"),
	};
}
