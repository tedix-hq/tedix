import { DatabaseSync } from "node:sqlite";
import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import { kernelConversationGrants } from "@tedix/db/schema/kernel-conversations";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "@tedix/db/schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { describe, expect, it, vi } from "vite-plus/test";
import { createD1Facade } from "../../../../packages/db/src/test/d1-facade";
import { schemaDdl } from "../../../../packages/db/src/test/schema-ddl";
import type { BaseContext } from "../rpc/orpc";
import { mcpEventsContractRouter } from "../rpc/routers/mcp-events";
import { pollHomeRunFinished } from "./home-run-finished";

const resolveOwnerHostSession = vi.hoisted(() =>
	vi.fn(async (_db, input: { chatSessionKey?: string }) =>
		input.chatSessionKey === "claude-code:session:owner-host"
			? { session: { id: "owner-session" }, principal: { id: "principal" } }
			: null,
	),
);

vi.mock(
	"@tedix/db/queries/external-agent-identity/owner-host-sessions",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/external-agent-identity/owner-host-sessions")
		>()),
		resolveOwnerHostSession,
	}),
);

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			kernelRuntimeEvents,
			kernelRuntimeRuns,
			tediRuntimeEvents,
			kernelConversationGrants,
			organizationMembers,
		),
	);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	const db = createDbClient(createD1Facade(sqlite));
	const context = (sub: string) => ({ db, user: { sub } }) as BaseContext;
	const event = (
		id: string,
		run: string,
		kind = "run.completed",
		org = "org-example",
	) =>
		sqlite
			.prepare(
				"INSERT INTO kernel_runtime_events (id, organization_id, conversation_id, run_id, kind, created_at) VALUES (?,?,'private-chat',?,?,?)",
			)
			.run(id, org, run, kind, "2026-10-15T12:00:00.000Z");
	for (const [user, access] of [
		["owner-example", "owner"],
		["reader-example", "read"],
	]) {
		sqlite
			.prepare(
				"INSERT INTO kernel_conversation_grants (id,organization_id,conversation_id,grantee_descope_user_id,access,created_at,updated_at) VALUES (?,'org-example','private-chat',?,?,?,?)",
			)
			.run(user, user, access, "2026-10-15", "2026-10-15");
	}
	return { sqlite, context, event };
}

const start = { after: { at: "", id: "" }, limit: 10 };

it("returns HTTP 409 when a previously issued Home event cursor expires", async () => {
	const { sqlite, context, event } = fixture();
	const organizationId = "org-example";
	const caller = context("owner-example");
	event("event-example", "run-example");
	const { after } = await pollHomeRunFinished(caller, start, organizationId);
	expect(after?.id).toBeTruthy();
	sqlite.exec("DELETE FROM kernel_runtime_events");

	const handler = new RPCHandler({ mcpEvents: mcpEventsContractRouter });
	const result = await handler.handle(
		new Request("https://api.example.test/rpc/mcpEvents/pollHomeRunFinished", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ json: { after, limit: 10 } }),
		}),
		{
			prefix: "/rpc",
			context: {
				...caller,
				authType: "user",
				organizationId,
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as BaseContext["env"],
			},
		},
	);
	expect(result.response?.status).toBe(409);
	expect(await result.response?.json()).toMatchObject({
		json: {
			code: "CONFLICT",
			message: "Home event cursor is no longer available; start from now",
		},
	});
});

describe("Home completion feed visibility", () => {
	it("allows owner and shared readers, denies another member and a tedi, and isolates organizations", async () => {
		const { context, event } = fixture();
		event("event-example", "run-example");
		for (const user of ["owner-example", "reader-example"]) {
			const page = await pollHomeRunFinished(
				context(user),
				start,
				"org-example",
			);
			expect(page.events.map((e) => e.data.run_id)).toEqual(["run-example"]);
		}
		for (const user of ["other-member", "finance-tedi"]) {
			expect(
				(await pollHomeRunFinished(context(user), start, "org-example")).events,
			).toEqual([]);
		}
		expect(
			(await pollHomeRunFinished(context("owner-example"), start, "other-org"))
				.events,
		).toEqual([]);
	});

	it("does not deliver a session-targeted event without current chat access", async () => {
		const { sqlite, context, event } = fixture();
		event("event-example", "run-example");
		sqlite
			.prepare(
				"INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,role,status,created_at,updated_at) VALUES ('membership','org-example','runtime-tedi','user-runtime-tedi','runtime@example.invalid','tedi','active','2026-10-15','2026-10-15')",
			)
			.run();
		await expect(
			pollHomeRunFinished(
				context("runtime-tedi"),
				{ ...start, agentSessionKey: "claude-code:session:owner-host" },
				"org-example",
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("delivers only runs started by the polling owner-host session", async () => {
		const { sqlite, context, event } = fixture();
		sqlite
			.prepare(
				"INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,role,status,created_at,updated_at) VALUES ('membership','org-example','owner-example','user-owner','owner@example.invalid','viewer','active','2026-10-15','2026-10-15')",
			)
			.run();
		for (const [runId, sessionId] of [
			["own-run", "owner-session"],
			["other-run", "other-session"],
		]) {
			sqlite
				.prepare(
					"INSERT INTO kernel_runtime_runs (id,organization_id,conversation_id,metadata,created_at,updated_at) VALUES (?,'org-example','private-chat',?,'2026-10-15','2026-10-15')",
				)
				.run(runId, JSON.stringify({ ownerHostSessionId: sessionId }));
			event(`event-${runId}`, runId);
		}
		const page = await pollHomeRunFinished(
			context("owner-example"),
			{ ...start, agentSessionKey: "claude-code:session:owner-host" },
			"org-example",
		);
		expect(page.events.map((entry) => entry.data.run_id)).toEqual(["own-run"]);
		expect(resolveOwnerHostSession).toHaveBeenCalledWith(expect.anything(), {
			organizationId: "org-example",
			userId: "user-owner",
			chatSessionKey: "claude-code:session:owner-host",
		});
	});

	it("uses the parent grants for direct and plan-delegated children", async () => {
		const { sqlite, context } = fixture();
		for (const plan of [false, true]) {
			const parent = plan ? "plan-parent" : "direct-parent";
			const child = plan ? "plan-child" : "direct-child";
			sqlite
				.prepare(
					"INSERT INTO kernel_runtime_runs (id,organization_id,conversation_id,delegated_tedi_id,child_run_id,metadata,created_at,updated_at) VALUES (?,'org-example','private-chat',?,?,?,'2026-10-15','2026-10-15')",
				)
				.run(
					parent,
					plan ? null : "worker-example",
					plan ? null : child,
					JSON.stringify(
						plan
							? {
									homePlan: {
										assignments: [
											{ ownerTediId: "worker-example", childRunId: child },
										],
									},
								}
							: {},
					),
				);
			sqlite
				.prepare(
					"INSERT INTO tedi_runtime_events (id,organization_id,tedi_id,conversation_id,run_id,kind,runtime_backend,created_at) VALUES (?,'org-example','worker-example','child-chat',?,'run.completed','custom','2026-10-15T12:00:00.000Z')",
				)
				.run(child, child);
		}
		const page = await pollHomeRunFinished(
			context("owner-example"),
			start,
			"org-example",
		);
		expect(
			page.events.map((e) => [e.data.run_id, e.data.parent_run_id]).sort(),
		).toEqual([
			["direct-child", "direct-parent"],
			["plan-child", "plan-parent"],
		]);
		expect(
			(await pollHomeRunFinished(context("other-member"), start, "org-example"))
				.events,
		).toEqual([]);
	});
});
