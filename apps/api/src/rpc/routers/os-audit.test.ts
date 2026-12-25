import { createRouterClient, implement } from "@orpc/server";
import { osApprovalRulesContract } from "@tedix/api-contract/contracts/os-approval-rules";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { getAuditEventsByResource } from "@tedix/db/queries/audit/search";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { bindTestContexts } from "../test-context";
import { osAudit } from "../os-audit";
import { OS_APPROVAL_RULES_AUDIT } from "../os-audit-approval-rules";
import { auditContractRouter } from "./audit";
import { osApprovalRulesContractRouter } from "./os-approval-rules";
import { osSharesContractRouter } from "./os-shares";
import { osWorkspacesContractRouter } from "./os-workspaces";

async function fixture() {
	const { db, engine, url } = await createWorkspaceTestCore();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'First Org', 'first'), ('org-2', 'Second Org', 'second');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('${TEDI_ID}', 'org-1', 'Runner', 'runner');
	`);
	workspaceOutputFixture(db);
	const env = {
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
	} as unknown as CloudflareEnv;
	return { env, db, engine };
}

const AUDIT_HEADERS = {
	"CF-Connecting-IP": "203.0.113.7",
	"User-Agent": "os-audit-test/1.0",
};

const TEDI_ID = "3f1a5e4c-0d0a-4f6f-9a3e-3c1d2b7a9f01";
const AGENT_PRINCIPAL_ID = "6d6f0f2c-6b1e-4c0c-8b6e-2f9f4f0f5a11";
const AGENT_SESSION_ID = "b1c1a3f8-1e2c-4a11-9c5e-7a1e5c9d2b33";

// Let withAuth resolve the actor from the forwarded headers.
function gatewayContext(
	{ env, db }: Awaited<ReturnType<typeof fixture>>,
	headers: Record<string, string>,
): BaseContext {
	return {
		db,
		env,
		organizationId: "org-1",
		url: new URL("https://api.tedix.test/rpc/os-workspaces"),
		headers: new Headers({
			"User-Agent": "os-audit-test/1.0",
			"X-Service-Binding": "true",
			...headers,
		}),
	};
}

function tediContext(store: Awaited<ReturnType<typeof fixture>>): BaseContext {
	return gatewayContext(store, {
		"X-Tedix-Mcp-Tool-Id": "os:audit",
		"X-Tedix-Tedi-Id": TEDI_ID,
		"X-Tedix-Tedi-Scopes": "apps:read apps:write",
	});
}

function externalAgentContext(
	store: Awaited<ReturnType<typeof fixture>>,
): BaseContext {
	return gatewayContext(store, {
		"X-Tedix-Mcp-Tool-Id": "os:audit",
		"X-Tedix-Caller-Type": "mcp-edge-external-agent",
		"X-Tedix-External-Agent-Principal-Id": AGENT_PRINCIPAL_ID,
		"X-Tedix-External-Agent-Session-Id": AGENT_SESSION_ID,
		"X-Tedix-External-Agent-Client-Record-Id": "harness.claude-code",
		"X-Tedix-End-User-Id": "descope-user-9",
	});
}

function osClient(context: BaseContext) {
	return createRouterClient(osWorkspacesContractRouter, {
		context,
		interceptors: [workspaceTestRequest],
	});
}

function readAudit(
	env: CloudflareEnv,
	resourceType: string,
	resourceId: string,
) {
	return withCoreStore(env, () =>
		getAuditEventsByResource(coreDb(env), "org-1", resourceType, resourceId),
	);
}

async function countAllAuditRows({
	engine,
}: Awaited<ReturnType<typeof fixture>>) {
	const { rows } = await engine.query<{ total: string }>(
		"SELECT (SELECT COUNT(*) FROM audit_events) + (SELECT COUNT(*) FROM audit_delivery_outbox) AS total",
	);
	return Number(rows[0]?.total);
}

describe("Tedix OS audit emission", () => {
	let env: CloudflareEnv;
	let store: Awaited<ReturnType<typeof fixture>>;
	let userContext: ReturnType<typeof bindTestContexts>["userContext"];
	let apiKeyContext: ReturnType<typeof bindTestContexts>["apiKeyContext"];
	let os: ReturnType<typeof osClient>;

	beforeEach(async () => {
		store = await fixture();
		env = store.env;
		({ userContext, apiKeyContext } = bindTestContexts({
			env,
			db: store.db,
			headers: AUDIT_HEADERS,
			url: "https://api.tedix.test/rpc/os-workspaces",
			user: {
				permissions: [
					"os:read",
					"os:admin",
					"os:author",
					"os:publish",
					"os:run",
				],
			},
			apiKey: { keyName: "ci", scopes: ["apps:read", "apps:write"] },
		}));
		os = osClient(userContext({ env, organizationId: "org-1" }));
	});

	it("exposes workspace audit events only to authorized readers in the same organization", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		await os.workspaces.update({
			workspaceId: workspace.id,
			name: "Operations Center",
		});

		const input = { resourceType: "os_workspace", resourceId: workspace.id };
		const read = (organizationId: string, permissions: string[]) =>
			createRouterClient(auditContractRouter, {
				interceptors: [workspaceTestRequest],
				context: userContext({ env, organizationId, permissions }),
			}).getByResource(input);
		const { data } = await read("org-1", ["analytics:read"]);
		expect(
			data.find((row) => row.action === "os.workspace.updated"),
		).toMatchObject({
			ipAddress: AUDIT_HEADERS["CF-Connecting-IP"],
			userAgent: AUDIT_HEADERS["User-Agent"],
			metadata: { changed: ["name"] },
		});
		await expect(read("org-1", ["billing:read"])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(read("org-2", ["analytics:read"])).resolves.toEqual({
			data: [],
		});
	});

	it("finds denied execution and deletion records from the gadget id", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		const { gadget } = await os.gadgets.create({
			workspaceId: workspace.id,
			name: "Inbox Triage",
		});
		await os.gadgets.revise({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: { entry: "main.ts", capabilities: [] },
		});
		const { execution } = await os.gadgets.run({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			tediId: TEDI_ID,
			capabilities: ["test:undeclared"],
		});
		expect(execution.status).toBe("denied");

		expect(
			await readAudit(env, "os_gadget_execution", gadget.id),
		).toMatchObject([
			{
				action: "os.gadget_execution.requested",
				metadata: { executionId: execution.id },
			},
		]);
		// The delete response has no gadget id.
		await os.gadgets.archive({
			workspaceId: workspace.id,
			gadgetId: gadget.id,
		});
		await os.gadgets.delete({ workspaceId: workspace.id, gadgetId: gadget.id });
		expect(await readAudit(env, "os_gadget", gadget.id)).toContainEqual(
			expect.objectContaining({ action: "os.gadget.deleted" }),
		);
	});

	it("records slide patches without copying presentation contents into audit metadata", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		const created = await os.outputs.create({
			workspaceId: workspace.id,
			kind: "presentation",
			title: "Deck",
		});
		const patched = await os.outputs.patchSlides({
			outputId: created.output.id,
			ops: [
				{
					op: "insert",
					index: 0,
					slide: { title: "Private slide", bullets: ["Confidential text"] },
				},
			],
		});
		const rows = await readAudit(env, "os_output", created.output.id);
		const events = rows.filter(
			(row) => row.action === "os.output.slides_patched",
		);
		expect(events).toHaveLength(1);
		expect(events[0]?.metadata).toMatchObject({
			operations: 1,
			revision: patched.revision.revision,
		});
		expect(JSON.stringify(events[0]?.metadata)).not.toMatch(
			/Private slide|Confidential text/,
		);
	});

	it("records both sides of a blueprint instantiation", async () => {
		const { blueprint } = await os.blueprints.create({
			name: "Ops Starter",
		});
		await os.blueprints.revise({
			blueprintId: blueprint.id,
			definition: {
				version: 1,
				gadgets: [
					{
						name: "Triage",
						description: null,
						manifest: { entry: "main.ts", capabilities: [] },
					},
				],
			},
		});
		await os.blueprints.publish({ blueprintId: blueprint.id });
		const instantiated = await os.blueprints.instantiate({
			blueprintId: blueprint.id,
			workspaceName: "Ops From Blueprint",
		});

		expect(await readAudit(env, "os_blueprint", blueprint.id)).toContainEqual(
			expect.objectContaining({ action: "os.blueprint.instantiated" }),
		);
		expect(
			await readAudit(env, "os_workspace", instantiated.workspace.id),
		).toContainEqual(
			expect.objectContaining({
				action: "os.blueprint.instantiated",
				metadata: expect.objectContaining({ blueprintId: blueprint.id }),
			}),
		);
	});

	it("records share-link governance without ever recording the token", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		const shares = createRouterClient(osSharesContractRouter, {
			interceptors: [workspaceTestRequest],
			context: userContext({ env, organizationId: "org-1" }),
		});
		const created = await shares.shares.create({
			resourceType: "workspace",
			resourceId: workspace.id,
			role: "build",
			revisionMode: "living",
		});
		await shares.shares.restrict({
			shareId: created.share.id,
			maxRole: "use",
			reason: "policy review",
		});
		await shares.shares.revoke({ shareId: created.share.id });
		await shares.shares.delete({ shareId: created.share.id });

		const rows = await readAudit(env, "os_share_link", created.share.id);
		expect(rows.map((row) => row.action).sort()).toEqual([
			"os.share_link.created",
			"os.share_link.deleted",
			"os.share_link.restricted",
			"os.share_link.revoked",
		]);
		expect(JSON.stringify(rows)).not.toContain(created.token);
	});

	it("records the collaboration-proposal decision trail", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		const created = await os.outputs.create({
			workspaceId: workspace.id,
			kind: "document",
			title: "Draft",
			content: { kind: "document", blocks: [] },
		});
		const producer = osClient(externalAgentContext(store));
		const proposalOf = async () =>
			(
				await producer.collaboration.create({
					workspaceId: workspace.id,
					documentType: "output",
					documentId: created.output.id,
					sourceKind: "agent_session",
					sourceId: AGENT_SESSION_ID,
					content: {
						kind: "document",
						blocks: [{ type: "paragraph", text: "preview" }],
					},
				})
			).proposal;

		const merging = await proposalOf();
		await os.collaboration.accept({
			proposalId: merging.id,
			expectedSequence: 0,
			rationale: "Reviewed",
		});
		await os.collaboration.merge({
			proposalId: merging.id,
			expectedSequence: 0,
			rationale: "Approved for the immutable history",
		});
		const mergedRows = await readAudit(
			env,
			"os_collaboration_proposal",
			merging.id,
		);
		expect(mergedRows.map((row) => row.action).sort()).toEqual([
			"os.collaboration_proposal.accepted",
			"os.collaboration_proposal.created",
			"os.collaboration_proposal.merged",
		]);

		const rejected = await proposalOf();
		await os.collaboration.reject({
			proposalId: rejected.id,
			expectedSequence: 0,
			rationale: "Evidence did not support the edit",
		});
		expect(
			(await readAudit(env, "os_collaboration_proposal", rejected.id)).map(
				(row) => row.action,
			),
		).toContain("os.collaboration_proposal.rejected");
	});

	it("stores bounded, rule-specific audit metadata for a 500-resolution sweep result", async () => {
		const busyRuleId = crypto.randomUUID();
		const otherRuleId = crypto.randomUUID();
		const busyMatches = Array.from({ length: 480 }, () => ({
			approvalId: crypto.randomUUID(),
			ruleId: busyRuleId,
		}));
		const otherMatches = Array.from({ length: 20 }, () => ({
			approvalId: crypto.randomUUID(),
			ruleId: otherRuleId,
		}));
		const result = {
			resolved: 500,
			skipped: 0,
			ruleMatches: [...busyMatches, ...otherMatches],
		};
		// Stub only the sweep result so the audit writer is exercised above the
		// current sweep limit without changing that limit.
		const impl = implement(osApprovalRulesContract).$context<BaseContext>();
		const rules = createRouterClient(
			impl.router({
				...osApprovalRulesContractRouter,
				apply: impl.apply
					.use(osAudit(OS_APPROVAL_RULES_AUDIT))
					.handler(() => result),
			}),
			{
				context: userContext({ env, organizationId: "org-1" }),
				interceptors: [workspaceTestRequest],
			},
		);

		await rules.apply();

		expect(await readAudit(env, "os_approval_rule", busyRuleId)).toMatchObject([
			{
				action: "os.approval_rule.applied",
				metadata: {
					resolved: 500,
					matchCount: 480,
					matches: busyMatches.slice(0, 50),
				},
			},
		]);
		expect(await readAudit(env, "os_approval_rule", otherRuleId)).toMatchObject(
			[
				{
					action: "os.approval_rule.applied",
					metadata: { resolved: 500, matchCount: 20, matches: otherMatches },
				},
			],
		);
	});

	it("refuses to emit for a GET even when one is wired into a registry", async () => {
		// The read/write split is structural, not conventional: this deliberately
		// MIS-wires `workspaces.list` (GET) and the middleware still writes
		// nothing, because it reads the procedure's own declared method.
		const impl = implement(osWorkspacesContract).$context<BaseContext>();
		const misconfigured = impl
			.use(withAuth)
			.use(
				osAudit({
					"workspaces.list": {
						action: "os.workspace.listed",
						resourceType: "os_workspace",
						resourceId: () => "should-never-be-written",
					},
				}),
			)
			.use(AUTHZ.osRead);
		const client = createRouterClient(
			impl.router({
				workspaces: { list: misconfigured.workspaces.list.handler(() => list) },
			} as never),
			{
				context: userContext({ env, organizationId: "org-1" }),
				interceptors: [workspaceTestRequest],
			},
		) as { workspaces: { list: (input: unknown) => Promise<unknown> } };
		const list = { items: [], truncated: false };

		await client.workspaces.list({});

		expect(await countAllAuditRows(store)).toBe(0);
	});

	it("emits nothing when the mutation throws", async () => {
		const { workspace } = await os.workspaces.create({ name: "Operations" });
		const foreign = osClient(userContext({ env, organizationId: "org-2" }));
		const before = await countAllAuditRows(store);

		await expect(
			foreign.workspaces.update({ workspaceId: workspace.id, name: "Nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// A duplicate name fails inside the handler, after validation.
		await expect(
			os.workspaces.create({ name: "Operations" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// An authorization failure never reaches the handler at all.
		await expect(
			osClient(userContext({ env, permissions: [] })).workspaces.create({
				name: "Unauthorized",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		expect(await countAllAuditRows(store)).toBe(before);
	});

	it("distinguishes user, api_key, tedi and external_agent principals", async () => {
		const cases: [BaseContext, string, string][] = [
			[userContext({ env, organizationId: "org-1" }), "user", "user-1"],
			[apiKeyContext({ env }), "api_key", "key-1"],
			[tediContext(store), "tedi", TEDI_ID],
			[externalAgentContext(store), "external_agent", AGENT_PRINCIPAL_ID],
		];
		for (const [context, actorType, actorId] of cases) {
			const { workspace } = await osClient(context).workspaces.create({
				name: `Workspace ${actorType}`,
			});
			const [row] = await readAudit(env, "os_workspace", workspace.id);
			expect(row).toMatchObject({
				action: "os.workspace.created",
				actorType,
				actorId,
			});
		}
	});

	it("stamps agent attribution from a well-formed WebMCP invocation header", async () => {
		const attributed = userContext({ env, organizationId: "org-1" });
		attributed.headers.set(
			"X-Tedix-Webmcp-Invocation",
			"5B2F0F9C-7F68-4A3A-9A58-0B6A9A1C2D3E",
		);
		const { workspace } = await osClient(attributed).workspaces.create({
			name: "Agent Made This",
		});

		const [row] = await readAudit(env, "os_workspace", workspace.id);
		// Normalized to lowercase, actor identity untouched: the header is
		// telemetry metadata, never authority.
		expect(row).toMatchObject({ actorType: "user", actorId: "user-1" });
		expect(row?.metadata).toMatchObject({
			webmcpInvocationId: "5b2f0f9c-7f68-4a3a-9a58-0b6a9a1c2d3e",
			agentInitiated: true,
		});
	});

	it.each([
		{ scenario: "missing", header: null },
		{ scenario: "malformed", header: "private text, not an invocation id" },
	])(
		"keeps requests with a $scenario WebMCP header unmarked",
		async ({ header }) => {
			const context = userContext({ env });
			if (header !== null)
				context.headers.set("X-Tedix-Webmcp-Invocation", header);
			const { workspace } = await osClient(context).workspaces.create({
				name: "Not Attributable",
			});
			const [row] = await readAudit(env, "os_workspace", workspace.id);
			expect(row?.metadata).toEqual({ name: workspace.name });
		},
	);

	it("keeps the mutation successful when the audit write fails", async () => {
		await store.engine.exec(
			"DROP TABLE audit_delivery_outbox; DROP TABLE audit_events;",
		);
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { workspace } = await os.workspaces.create({ name: "Resilient" });
			expect(workspace.name).toBe("Resilient");
			expect(JSON.stringify(errors.mock.calls)).toContain(
				"os.workspace.created",
			);
		} finally {
			errors.mockRestore();
		}
	});
});
