import { expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	agentSessionEvents,
	agentSessionRequests,
} from "../schema/agent-session-requests";
import { createMemoryEventBodies } from "../test/memory-event-bodies";
import { createMigratedPostgres } from "../test/test-postgres";
import { getAgentSessionRequestPrompts } from "./agent-session-turn-reads";

const owner = { organizationId: "org-example", userId: "user-ada" };
const session = {
	...owner,
	harness: "claude-code",
	sessionKey: "session",
} as const;
const at = (minute: string) => `2026-11-09T10:${minute}:00.000Z`;

function event(
	id: string,
	minute: string,
	overrides: Partial<typeof agentSessionEvents.$inferInsert> = {},
) {
	return {
		...session,
		id,
		sourceKey: id,
		sourceAt: at(minute),
		kind: "prompt" as const,
		status: "processed" as const,
		...overrides,
	};
}

function request(
	id: string,
	minute: string,
	overrides: Partial<typeof agentSessionRequests.$inferInsert> = {},
) {
	return {
		...session,
		id,
		sourceKey: id,
		sourceAt: at(minute),
		statusChangedAt: at(minute),
		kind: "request" as const,
		status: "open" as const,
		text: "Review the changes",
		...overrides,
	};
}

it("recovers the scoped prompt body across timestamps, statuses, and ties", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('org-example', 'org-example', 'org-example'), ('org-other', 'org-other', 'org-other');`,
	);

	const events = [
		event("initial", "01"),
		event("follow-up", "04", { status: "pending" }),
		event("later-turn", "05", { kind: "turn" }),
		event("tie-a", "06"),
		event("tie-b", "06", { status: "failed" }),
		event("tie-z-turn", "06", { kind: "turn" }),
		event("zz-other-harness", "06", { harness: "codex" }),
		event("zz-other-user", "06", { userId: "user-grace" }),
		event("zz-other-org", "06", { organizationId: "org-other" }),
		event("other-session-turn", "05", { sessionKey: "other", kind: "turn" }),
	];
	const eventBodies = createMemoryEventBodies();
	await db.insert(coreTable(db, agentSessionEvents)).values(
		await Promise.all(
			events.map(async (row) => ({
				...row,
				body: "",
				bodyR2Key: await eventBodies.write(row, {
					body: `Body of ${row.id}`,
					activity: null,
					lessonReflection: null,
				}),
			})),
		),
	);

	const requests = [
		request("before-first-prompt", "00"),
		request("between-prompts", "05"),
		request("initial-scope", "02"),
		request("only-turns", "06", { sessionKey: "other" }),
		request("same-time-as-prompt", "06"),
		request("other-organization", "06", { organizationId: "org-other" }),
		request("other-user", "06", { userId: "user-grace" }),
	];
	await db.insert(coreTable(db, agentSessionRequests)).values(requests);

	const prompts = await getAgentSessionRequestPrompts(db, {
		...owner,
		eventBodies,
		ids: requests.map(({ id }) => id),
	});

	expect(prompts.sort((a, b) => a.id.localeCompare(b.id))).toEqual([
		{ id: "before-first-prompt", message: null },
		{ id: "between-prompts", message: "Body of follow-up" },
		{ id: "initial-scope", message: "Body of initial" },
		{ id: "only-turns", message: null },
		{ id: "same-time-as-prompt", message: "Body of tie-b" },
	]);
});
