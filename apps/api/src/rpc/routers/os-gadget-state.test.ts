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
	const asClient = (overrides: Partial<BaseContext> = {}) =>
		createRouterClient(osGadgetStateContractRouter, {
			context: { ...context, ...overrides },
		});
	return {
		sqlite,
		client: asClient(),
		asClient,
		asPerson: (sub = "operator") =>
			asClient({
				authType: "user",
				headers: new Headers(),
				tediId: undefined,
				user: { sub, permissions: ["settings:manage"] } as BaseContext["user"],
			}),
		withHeader: (name: string, value: string) => {
			const headers = new Headers(context.headers);
			headers.set(name, value);
			return asClient({ headers });
		},
	};
}
const scope = { workspaceId: ws, gadgetId: gadget };
const recordKey = { ...scope, key: "sync:cursor" };
const put = {
	...recordKey,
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
		await client.put(put);

		await expect(
			client.put({ ...put, key: "overflow", idempotencyKey: "overflow" }),
		).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
			data: { reason: "key_limit_reached" },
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
	});
	it("enforces revision and idempotency fences across a runtime deletion", async () => {
		const { client } = fixture();
		const write = {
			...put,
			execution: { executionId: execution, executionEpoch: 0 },
		};
		const first = await client.put(write);
		await expect(
			client.put({ ...write, value: { cursor: 2 } }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await client.delete({
			...recordKey,
			expectedRevision: 1,
			idempotencyKey: "delete",
		});
		expect(await client.put(write)).toEqual(first);
		expect(await client.put({ ...put, idempotencyKey: "stale" })).toEqual({
			outcome: "conflict",
			record: null,
		});
		expect((await client.get(recordKey)).record).toMatchObject({
			revision: 2,
			deleted: true,
			value: null,
		});
	});
	it("permits human reads but rejects human runtime writes and cross-tenant reads", async () => {
		const { client, asClient, asPerson } = fixture();
		await client.put(put);
		await expect(
			asClient({ organizationId: "foreign" }).get(recordKey),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const human = asPerson();
		expect((await human.get(recordKey)).record?.value).toEqual(put.value);
		await expect(
			human.put({ ...put, expectedRevision: 1, idempotencyKey: "human" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
	it("uses host provenance to fence writes across an execution handoff", async () => {
		const { client, sqlite, withHeader } = fixture();
		await client.put(put);
		const update = {
			...put,
			expectedRevision: 1,
			idempotencyKey: "update",
			value: { cursor: 2 },
		};
		await expect(
			withHeader("X-Tedix-Workflow-Execution-Epoch", "1").put(update),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const nextRun = "66666666-6666-4666-8666-666666666666",
			nextExecution = "77777777-7777-4777-8777-777777777777";
		sqlite.exec("UPDATE skill_runs SET status='completed'");
		await expect(client.put(update)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		sqlite.exec(`UPDATE os_gadget_executions SET status='completed';
 INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,execution_epoch) VALUES('${nextRun}','org','skill','tedi','next-workflow','production','running',0);
 INSERT INTO os_gadget_executions(id,organization_id,workspace_id,gadget_id,revision_id,revision,status,granted_capabilities,policy_decision,run_id,tedi_id,runtime_environment,created_by_kind,created_by_id,resource_access_envelope,execution_epoch,created_at)
 SELECT '${nextExecution}',organization_id,workspace_id,gadget_id,revision_id,revision,'running',granted_capabilities,policy_decision,'${nextRun}',tedi_id,runtime_environment,created_by_kind,created_by_id,resource_access_envelope,execution_epoch,created_at FROM os_gadget_executions WHERE id='${execution}';`);
		const next = withHeader("X-Tedix-Skill-Run-Id", nextRun);
		expect((await next.put(update)).record).toMatchObject({
			revision: 2,
			executionId: nextExecution,
		});
	});

	it("returns readable pages and rejects a record whose source access was revoked", async () => {
		const { client, asPerson, sqlite } = fixture();
		await client.put({ ...put, key: "a" });
		await client.put({ ...put, key: "b", idempotencyKey: "b" });

		const envelope = {
			version: 1,
			sources: [
				{
					workspaceResourceId: revision,
					workspaceId: ws,
					providerId: "example",
					resourceType: "sheet",
					providerResourceId: "restricted",
					connectionScope: "tenant",
					requiredScopes: [],
					operations: ["read"],
				},
			],
		};
		sqlite
			.prepare("UPDATE os_gadget_state SET access_envelope = ? WHERE key = 'b'")
			.run(JSON.stringify(envelope));
		sources.mockImplementation(
			async (_context, request) =>
				request?.accessEnvelope.sources[0]?.providerResourceId !== "restricted",
		);
		const person = asPerson();
		const input = { ...scope, limit: 1 };
		const page = await person.list(input);
		expect(page).toMatchObject({ items: [{ key: "a" }], nextAfter: "a" });
		await expect(
			person.list({ ...input, after: page.nextAfter ?? undefined }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(client.get({ ...scope, key: "b" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("audits Data view deletion by an owner and denies a viewer or tedi", async () => {
		const { client, asPerson, sqlite } = fixture();
		await client.put(put);
		const owner = asPerson();
		const removal = {
			...recordKey,
			expectedRevision: 1,
			idempotencyKey: "data-view-delete",
		};
		sqlite.exec(
			"INSERT INTO organization_members(id,organization_id,descope_user_id,email,role,status) VALUES('viewer','org','reader','reader@example.test','viewer','active')",
		);
		await expect(asPerson("reader").ownerDelete(removal)).rejects.toMatchObject(
			{
				code: "FORBIDDEN",
			},
		);
		await expect(client.ownerDelete(removal)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(
			await owner.ownerDelete({
				...removal,
				expectedRevision: 2,
				idempotencyKey: "stale-delete",
			}),
		).toEqual({
			outcome: "conflict",
			record: null,
		});
		const deleted = await owner.ownerDelete(removal);
		expect(deleted.record).toMatchObject({
			revision: 2,
			deleted: true,
			executionId: execution,
		});
		expect(
			sqlite
				.prepare(
					"SELECT actor_id AS actor, resource_id AS resource FROM audit_events WHERE action='os.gadget_state.deleted'",
				)
				.all(),
		).toEqual([{ actor: "operator", resource: gadget }]);
		expect(
			await client.put({
				...put,
				idempotencyKey: "restore",
				expectedRevision: 2,
			}),
		).toMatchObject({
			outcome: "applied",
			record: { revision: 3, deleted: false },
		});
	});
	it("rejects oversized values before storage writes", async () => {
		const { client } = fixture();
		await expect(
			client.put({ ...put, value: "x".repeat(32769) }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(await client.get(recordKey)).toEqual({ record: null });
	});
});
