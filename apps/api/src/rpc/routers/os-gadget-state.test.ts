import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { MAX_GADGET_STATE_KEYS } from "@tedix/db/queries/os-workspaces/gadget-state";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	osGadgetState,
	osGadgetStateMutations,
} from "@tedix/db/schema/os-gadget-state";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { osGadgets, osGadgetRevisions } from "@tedix/db/schema/os-gadgets";
import { osGadgetExecutions } from "@tedix/db/schema/os-gadget-executions";
import { skillRuns } from "@tedix/db/schema/cognitive";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import {
	osWorkspaceAccessEdges,
	osWorkspaceCollaborators,
	osWorkspaceShareLinks,
} from "@tedix/db/schema/os-collaborators";
import { tedis } from "@tedix/db/schema/tedis";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { authorizeDerivedOutputSources } from "../../services/os-derived-resource-access";
import type { BaseContext } from "../orpc";
const sources = vi.hoisted(() =>
	vi.fn<typeof authorizeDerivedOutputSources>(async () => true),
);
vi.mock(
	"../../services/os-derived-resource-access",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../services/os-derived-resource-access")
		>()),
		authorizeDerivedOutputSources: sources,
	}),
);
import { osGadgetStateContractRouter } from "./os-gadget-state";
const ws = "11111111-1111-4111-8111-111111111111",
	gadget = "22222222-2222-4222-8222-222222222222",
	revision = "33333333-3333-4333-8333-333333333333",
	execution = "44444444-4444-4444-8444-444444444444",
	run = "55555555-5555-4555-8555-555555555555";
function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			osGadgetState,
			osGadgetStateMutations,
			osWorkspaces,
			osGadgets,
			osGadgetRevisions,
			osGadgetExecutions,
			skillRuns,
			tedis,
			organizationMembers,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			auditEvents,
		),
	);
	sqlite.exec(`INSERT INTO os_workspaces(id,organization_id,name,status,created_by_kind,created_by_id,created_at,updated_at) VALUES('${ws}','org','Operations','active','user','operator','2030-01-01','2030-01-01');
 INSERT INTO os_gadgets(id,organization_id,workspace_id,name,status,current_revision_id,created_by_kind,created_by_id,created_at,updated_at) VALUES('${gadget}','org','${ws}','Coordinator','active','${revision}','user','operator','2030-01-01','2030-01-01');
 INSERT INTO os_gadget_revisions(id,organization_id,gadget_id,revision,manifest,created_by_kind,created_by_id,created_at) VALUES('${revision}','org','${gadget}',1,'{"entry":"coordinator","capabilities":["os.gadget.state.read","os.gadget.state.write"]}','user','operator','2030-01-01');
 INSERT INTO organization_members(id,organization_id,descope_user_id,email,role,status) VALUES('member','org','operator','operator@example.test','owner','active');
 INSERT INTO tedis(id,organization_id,name,slug,status,scope) VALUES('tedi','org','Coordinator tedi','coordinator','active','organization');
 INSERT INTO os_workspace_access_edges(id,organization_id,workspace_id,target_user_id,kind,edge_key,sharer_user_id,role,created_at) VALUES('edge','org','${ws}','tedi','tedi','user:operator','operator','build','2030-01-01');
 INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,execution_epoch) VALUES('${run}','org','skill','tedi','workflow','production','running',0);
 INSERT INTO os_gadget_executions(id,organization_id,workspace_id,gadget_id,revision_id,revision,status,granted_capabilities,policy_decision,run_id,tedi_id,runtime_environment,created_by_kind,created_by_id,resource_access_envelope,execution_epoch,created_at) VALUES('${execution}','org','${ws}','${gadget}','${revision}',1,'running','["os.gadget.state.read","os.gadget.state.write"]','{"allowed":true}','${run}','tedi','production','tedi','tedi','{"version":1,"sources":[]}',0,'2030-01-01');`);
	const DB = createD1Facade(sqlite);
	const context = {
		authType: "service-binding",
		tediId: "tedi",
		tediScopes: ["apps:read", "apps:write"],
		organizationId: "org",
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Mcp-Tool-Id": "osGadgetState.put",
			"X-Tedix-Skill-Run-Id": run,
			"X-Tedix-Workflow-Execution-Epoch": "0",
		}),
		env: { DB, ENVIRONMENT: "production" },
		db: createDbClient(DB),
		url: new URL("https://api.example.test/rpc/osGadgetState"),
	} as unknown as BaseContext;
	return {
		sqlite,
		context,
		client: createRouterClient(osGadgetStateContractRouter, { context }),
	};
}
const scope = {
	workspaceId: ws,
	gadgetId: gadget,
	execution: { executionId: execution, executionEpoch: 0 },
};
const put = {
	...scope,
	key: "sync:cursor",
	expectedRevision: 0,
	idempotencyKey: "first",
	value: { cursor: 1 },
};
beforeEach(() => sources.mockResolvedValue(true));
describe("Gadget state canonical router", () => {
	it("rejects a new key at the cap with a stable error but allows an update", async () => {
		const { client, sqlite } = fixture();
		sqlite.exec(`WITH RECURSIVE keys(n) AS (
			SELECT 1 UNION ALL SELECT n+1 FROM keys WHERE n < ${MAX_GADGET_STATE_KEYS - 1}
		)
		INSERT INTO os_gadget_state (
			organization_id, workspace_id, gadget_id, key, revision, value, deleted,
			access_envelope, execution_id, last_mutation_id, updated_at
		)
		SELECT 'org', '${ws}', '${gadget}', 'seed:' || n, 1, NULL, TRUE,
			'{"version":1,"sources":[]}', '${execution}', 'seed', '2030-01-01' FROM keys`);
		expect((await client.put(put)).outcome).toBe("applied");

		const overflow = { ...put, key: "overflow", idempotencyKey: "overflow" };
		const error = {
			code: "UNPROCESSABLE_CONTENT",
			data: { reason: "key_limit_reached" },
		};
		await expect(client.put(overflow)).rejects.toMatchObject(error);
		expect(await client.get({ ...scope, key: overflow.key })).toEqual({
			record: null,
		});
		expect(
			await client.put({
				...put,
				expectedRevision: 1,
				idempotencyKey: "update",
				value: { cursor: 2 },
			}),
		).toMatchObject({
			outcome: "applied",
			record: { revision: 2, value: { cursor: 2 } },
		});
		await expect(client.put(overflow)).rejects.toMatchObject(error);
	});
	it("persists across calls, replays exact result and preserves deletion revision", async () => {
		const { client } = fixture();
		const first = await client.put(put);
		expect(first).toMatchObject({
			outcome: "applied",
			record: { revision: 1, value: { cursor: 1 }, deleted: false },
		});
		expect(await client.put(put)).toEqual(first);
		await expect(
			client.put({ ...put, value: { cursor: 2 } }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			(
				await client.delete({
					...scope,
					key: put.key,
					expectedRevision: 1,
					idempotencyKey: "delete",
				})
			).record,
		).toMatchObject({ revision: 2, deleted: true, value: null });
		expect(
			(await client.get({ ...scope, key: put.key })).record?.revision,
		).toBe(2);
		expect(
			(
				await client.put({
					...put,
					idempotencyKey: "restore",
					expectedRevision: 2,
				})
			).record?.revision,
		).toBe(3);
	});
	it("paginates and refuses cross tenant, stale run and human writes", async () => {
		const { client, context, sqlite } = fixture();
		for (const key of ["a", "b", "c"])
			await client.put({ ...put, key, idempotencyKey: key });
		const page = await client.list({ ...scope, limit: 2 });
		expect(page.items.map((row) => row.key)).toEqual(["a", "b"]);
		expect(page.nextAfter).toBe("b");
		expect(
			(await client.list({ ...scope, limit: 2, after: "b" })).items.map(
				(row) => row.key,
			),
		).toEqual(["c"]);
		const foreign = createRouterClient(osGadgetStateContractRouter, {
			context: { ...context, organizationId: "foreign" },
		});
		await expect(foreign.get({ ...scope, key: "a" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const human = createRouterClient(osGadgetStateContractRouter, {
			context: {
				...context,
				authType: "user",
				headers: new Headers(),
				tediId: undefined,
				user: { sub: "human", permissions: ["settings:manage"] },
			} as BaseContext,
		});
		expect(
			(await human.get({ workspaceId: ws, gadgetId: gadget, key: "a" })).record
				?.revision,
		).toBe(1);
		await expect(human.put(put)).rejects.toMatchObject({ code: "FORBIDDEN" });
		sqlite.exec("UPDATE skill_runs SET status='completed'");
		await expect(
			client.put({ ...put, idempotencyKey: "late" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("carries application state between distinct admitted executions", async () => {
		const { client, context, sqlite } = fixture();
		await client.put(put);
		const nextRun = "66666666-6666-4666-8666-666666666666",
			nextExecution = "77777777-7777-4777-8777-777777777777";
		sqlite.exec(`UPDATE skill_runs SET status='completed'; UPDATE os_gadget_executions SET status='completed';
 INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,execution_epoch) VALUES('${nextRun}','org','skill','tedi','next-workflow','production','running',0);
 INSERT INTO os_gadget_executions(id,organization_id,workspace_id,gadget_id,revision_id,revision,status,granted_capabilities,policy_decision,run_id,tedi_id,runtime_environment,created_by_kind,created_by_id,resource_access_envelope,execution_epoch,created_at)
 SELECT '${nextExecution}',organization_id,workspace_id,gadget_id,revision_id,revision,'running',granted_capabilities,policy_decision,'${nextRun}',tedi_id,runtime_environment,created_by_kind,created_by_id,resource_access_envelope,execution_epoch,created_at FROM os_gadget_executions WHERE id='${execution}';`);
		const headers = new Headers(context.headers);
		headers.set("X-Tedix-Skill-Run-Id", nextRun);
		const second = createRouterClient(osGadgetStateContractRouter, {
			context: { ...context, headers },
		});
		expect(
			(await second.get({ workspaceId: ws, gadgetId: gadget, key: put.key }))
				.record?.value,
		).toEqual({ cursor: 1 });
		expect(
			(
				await second.put({
					workspaceId: ws,
					gadgetId: gadget,
					key: put.key,
					expectedRevision: 1,
					idempotencyKey: "next-execution",
					value: { cursor: 2 },
				})
			).record,
		).toMatchObject({ revision: 2, executionId: nextExecution });
	});

	it("uses host run provenance without tenant identity arguments and refuses a forged epoch", async () => {
		const { client, context } = fixture();
		const withoutHint = {
			workspaceId: ws,
			gadgetId: gadget,
			key: put.key,
			expectedRevision: 0,
			idempotencyKey: "host-provenance",
			value: put.value,
		};
		expect((await client.put(withoutHint)).outcome).toBe("applied");
		const forged = createRouterClient(osGadgetStateContractRouter, {
			context: {
				...context,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Mcp-Tool-Id": "osGadgetState.put",
					"X-Tedix-Skill-Run-Id": run,
					"X-Tedix-Workflow-Execution-Epoch": "1",
				}),
			},
		});
		await expect(
			forged.put({
				...withoutHint,
				idempotencyKey: "forged",
				expectedRevision: 1,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("checks each visible access envelope once and leaves the lookahead unchecked", async () => {
		const { client, context, sqlite } = fixture();
		for (const key of ["a", "b", "c", "d"])
			await client.put({ ...put, key, idempotencyKey: key });

		const envelope = (providerResourceId: string) => ({
			version: 1,
			sources: [
				{
					workspaceResourceId: revision,
					workspaceId: ws,
					providerId: "example",
					resourceType: "sheet",
					providerResourceId,
					connectionScope: "tenant",
					requiredScopes: [],
					operations: ["read"],
				},
			],
		});
		const shared = envelope("shared");
		const other = envelope("other");
		const unreadable = envelope("unreadable");
		const update = sqlite.prepare(
			"UPDATE os_gadget_state SET access_envelope = ? WHERE key = ?",
		);
		update.run(JSON.stringify(shared), "a");
		update.run(JSON.stringify(shared), "b");
		update.run(JSON.stringify(other), "c");
		update.run(JSON.stringify(unreadable), "d");

		sources.mockClear();
		sources.mockImplementation(
			async (_context, request) =>
				request?.accessEnvelope.sources[0]?.providerResourceId !== "unreadable",
		);
		const person = createRouterClient(osGadgetStateContractRouter, {
			context: {
				...context,
				authType: "user",
				headers: new Headers(),
				tediId: undefined,
				user: { sub: "operator", permissions: ["settings:manage"] },
			} as BaseContext,
		});
		const input = { workspaceId: ws, gadgetId: gadget, limit: 3 };
		const page = await person.list(input);
		expect(page.items.map(({ key }) => key)).toEqual(["a", "b", "c"]);
		expect(page.nextAfter).toBe("c");
		expect(sources.mock.calls.map(([, input]) => input.accessEnvelope)).toEqual(
			[shared, other],
		);
		await expect(person.list({ ...input, after: "c" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("does not disclose state after source access is revoked", async () => {
		const { client } = fixture();
		await client.put(put);
		sources.mockResolvedValue(false);
		await expect(client.get({ ...scope, key: put.key })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("lets an owner or builder delete a record from the Data view, never a use role", async () => {
		const { client, context, sqlite } = fixture();
		await client.put(put);
		const person = (sub: string) =>
			createRouterClient(osGadgetStateContractRouter, {
				context: {
					...context,
					authType: "user",
					headers: new Headers(),
					tediId: undefined,
					user: { sub, permissions: ["settings:manage"] },
				} as BaseContext,
			});
		const owner = person("operator");
		const removal = {
			workspaceId: ws,
			gadgetId: gadget,
			key: put.key,
			expectedRevision: 1,
			idempotencyKey: "data-view-delete",
		};
		sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,descope_user_id,email,role,status) VALUES('viewer','org','reader','reader@example.test','viewer','active')",
		);
		await expect(person("reader").ownerDelete(removal)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(client.ownerDelete(removal)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const deleted = await owner.ownerDelete(removal);
		expect(deleted).toMatchObject({
			outcome: "applied",
			record: {
				revision: 2,
				deleted: true,
				value: null,
				executionId: execution,
			},
		});
		expect(await owner.ownerDelete(removal)).toEqual(deleted);
		expect(
			sqlite
				.prepare(
					"SELECT actor_id AS actor, resource_id AS resource FROM audit_events WHERE action='os.gadget_state.deleted'",
				)
				.all(),
		).toEqual([{ actor: "operator", resource: gadget }]);
		// A stale revision is a conflict, not an overwrite.
		expect(
			await owner.ownerDelete({ ...removal, idempotencyKey: "stale" }),
		).toEqual({ outcome: "conflict", record: null });
		await expect(
			owner.ownerDelete({ ...removal, expectedRevision: 2 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// The running app keeps writing after the tombstone.
		expect(
			(
				await client.put({
					...put,
					idempotencyKey: "after-delete",
					expectedRevision: 2,
				})
			).record?.revision,
		).toBe(3);
	});
	it("rejects oversized values before storage writes", async () => {
		const { client, sqlite } = fixture();
		await expect(
			client.put({ ...put, value: "x".repeat(32769) }),
		).rejects.toThrow();
		expect(
			sqlite.prepare("SELECT count(*) AS count FROM os_gadget_state").get()
				?.count,
		).toBe(0);
	});
});
