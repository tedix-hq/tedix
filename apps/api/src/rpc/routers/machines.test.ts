import { workItems } from "@tedix/db/schema/work-items";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { tediApprovalExecutionReceipts } from "@tedix/db/schema/approval-simulations";
import {
	auditEvents,
	auditDeliveryOutbox,
} from "@tedix/db/schema/audit-events";
import { decisionEdges } from "@tedix/db/schema/decision-graph";
import {
	osApprovalRules,
	osApprovalPolicyRevisions,
} from "@tedix/db/schema/os-approval-rules";
import { dispatchApprovedHomeMachineWrite } from "../../services/home-machine-write";
import { tediApprovalsContractRouter } from "./tedi-approvals";
/**
 * Machines and their tool calls, through the real middleware and a real
 * database: who may queue and read a call, and which runner may claim one.
 * The tedi context is built from the tedi runtime's real scope list, so a
 * scope dropped on either side fails here.
 */

import { createRouterClient } from "@orpc/server";
import { hashValue } from "@tedix/agent-governance/hash";
import {
	MACHINE_CALLS_PENDING_MESSAGE,
	MACHINE_CLAIM_CALLS_MESSAGE,
	MACHINES_USE_SCOPE,
	MACHINES_WRITE_SCOPE,
} from "@tedix/api-contract/schemas/machines";
import { createDbClient } from "@tedix/db/client";
import { apiKeys } from "@tedix/db/schema/api-keys";
import { dispatcherHealthReports } from "@tedix/db/schema/dispatcher-health";
import {
	externalAgentMcpCredentials,
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema/external-agent-identity";
import { GatewayChangeRecordSchema } from "@tedix/api-contract/schemas/audit";
import {
	machineDevices,
	machineToolCalls,
	machineToolGrants,
	machineToolPolls,
} from "@tedix/db/schema/machines";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { TEDI_RUNTIME_SERVICE_BINDING_SCOPES } from "../../../../tedi-runtime/src/platform-client-factory";
import { writeMachineToolResultRecords } from "../../services/machine-change-records";
import { MachineConnectionDO } from "../../services/machine-connection-do";
import { verifyMachineConnectionTicket } from "../../services/machine-connections";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import type { BaseContext } from "../orpc";
import { dispatcherHealthContractRouter } from "./dispatcher-health";
import { machinesContractRouter } from "./machines";

const ORG = "00000000-0000-4000-8000-000000000401";
const OTHER_ORG = "00000000-0000-4000-8000-000000000402";
const AGENT = "00000000-0000-4000-8000-000000000403";
const AGENT_SESSION = "00000000-0000-4000-8000-000000000404";
const router = {
	machines: machinesContractRouter,
	approvals: tediApprovalsContractRouter,
	health: dispatcherHealthContractRouter,
};

const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
});

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	databases.push(sqlite);
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			organizations,
			organizationMembers,
			tedis,
			apiKeys,
			externalAgentMcpCredentials,
			externalAgentPrincipals,
			externalAgentSessions,
			dispatcherHealthReports,
			machineToolCalls,
			machineToolGrants,
			machineToolPolls,
			machineDevices,
			tediApprovalRequests,
			tediApprovalExecutionReceipts,
			auditEvents,
			auditDeliveryOutbox,
			decisionEdges,
			workItems,
			osApprovalRules,
			osApprovalPolicyRevisions,
		),
	);
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${ORG}','Example','example'),('${OTHER_ORG}','Other','other');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m1','${ORG}','owner-subject','owner','owner@example.test','owner','active'),
			('m2','${ORG}','member-subject','member','member@example.test','member','active'),
			('m3','${ORG}','second-subject','second','second@example.test','member','active'),
			('m4','${OTHER_ORG}','outsider-subject','outsider','outsider@example.test','owner','active');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES
			('tedi-1','${ORG}','Lead','lead','active','standard'),
			('tedi-2','${ORG}','Other','other','active','standard');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES
			('${AGENT}','${ORG}','codex-local','Codex','owner_user','member','user','member','2026-11-19','2026-11-19');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at) VALUES
			('${AGENT_SESSION}','${ORG}','${AGENT}','codex:one','codex','1','p','m','1','explicit',0,'2026-11-19','2026-11-19');`);
	const facade = createD1Facade(sqlite);
	const store = installOrganizationLogFixture();
	const base = {
		db: createDbClient(facade),
		env: {
			ENVIRONMENT: "test",
			DB: facade,
			APPROVAL_WORKFLOW: {
				create: async () => ({}),
				get: async () => ({ sendEvent: async () => {} }),
			},
		} as unknown as CloudflareEnv,
		url: new URL("https://api.tedix.test/rpc/machines"),
	};
	const person = (
		sub: string,
		organizationId = ORG,
		extra: Partial<BaseContext> = {},
	) =>
		createRouterClient(router, {
			context: {
				...base,
				headers: new Headers(),
				organizationId,
				authType: "user",
				user: {
					sub,
					permissions: ["tedis:read", "tedis:update"],
					roles: [],
				},
				...extra,
			} as BaseContext,
		});
	/** Exactly what the tedi runtime sends over its service binding. */
	const runtime = (
		tediId: string,
		scopes: readonly string[] = TEDI_RUNTIME_SERVICE_BINDING_SCOPES,
		headers: Record<string, string> = {},
	) =>
		createRouterClient(router, {
			context: {
				...base,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": ORG,
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Caller": "brain-bridge",
					"X-Tedix-Caller-Source": "http-platform-client",
					"X-Tedix-Tedi-Scopes": scopes.join(" "),
					...headers,
				}),
			} as BaseContext,
		});
	const report = (
		client: ReturnType<typeof person>,
		overrides: Record<string, unknown> = {},
	) =>
		client.health.report({
			reporterId: "reporter-1",
			executor: "codex",
			lane: "codex",
			running: true,
			observedAt: new Date().toISOString(),
			lastAdmissionAt: null,
			topReason: null,
			machineName: "Studio",
			machineTools: ["read_file", "read_runner_state"],
			...overrides,
		});
	async function decideWrite(
		id: string,
		decision: "approve" | "approve_for_grant" | "veto" = "approve",
	) {
		const approvals = person("member-subject").approvals;
		const manifest = await approvals.getReviewManifest({
			approvalRequestIds: [id],
		});
		const { results } = await approvals.resolveReviewManifest({
			approvalRequestIds: [id],
			expectedManifestHash: manifest.manifestHash,
			decisions: [
				{
					approvalRequestId: id,
					expectedCanonicalInputHash: manifest.actions[0]!.canonicalInputHash,
					decision,
				},
			],
		});
		expect(results[0]?.outcome).toBe(
			decision === "veto" ? "vetoed" : "approved",
		);
		const request = await getApprovalRequestById(base.db, id);
		await dispatchApprovedHomeMachineWrite(base, request!);
		return request!;
	}
	async function approvedWrite(
		input: Parameters<
			ReturnType<typeof runtime>["machines"]["requestToolCall"]
		>[0],
		tedi = "tedi-1",
	) {
		const pending = await runtime(tedi).machines.requestToolCall(input);
		await decideWrite(pending.approvalRequestId!);
		return pending;
	}
	/** Each organization's stored records, checked against the published record schema. */
	const records = () =>
		[ORG, OTHER_ORG].flatMap((organizationId) =>
			store
				.records(organizationId)
				.map(({ recordDigest: _digest, chainHash: _chain, ...record }) => ({
					organizationId,
					raw: JSON.stringify(record),
					...GatewayChangeRecordSchema.parse(record),
				})),
		);
	return {
		sqlite,
		store,
		db: base.db,
		env: base.env,
		base,
		person,
		runtime,
		report,
		records,
		decideWrite,
		approvedWrite,
	};
}

const claim = { reporterId: "reporter-1", machineName: "Studio", limit: 5 };

describe("machines", () => {
	it("lists the machines of the caller's organization only", async () => {
		const f = fixture();
		const member = f.person("member-subject");
		await f.report(member, { cliVersion: "0.24.0" });
		await f.report(member, { cliVersion: "0.24.1" });
		await f.report(f.person("outsider-subject", OTHER_ORG), {
			machineName: "Elsewhere",
		});

		const expected = [
			expect.objectContaining({
				machineName: "Studio",
				executors: ["codex"],
				cliVersion: "0.24.1",
				machineTools: ["read_file", "read_runner_state"],
				online: true,
			}),
		];
		expect((await f.person("second-subject").machines.list()).machines).toEqual(
			expected,
		);
		expect((await f.runtime("tedi-1").machines.list()).machines).toEqual(
			expected,
		);
		await expect(
			f
				.runtime(
					"tedi-1",
					TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
						(scope) => scope !== MACHINES_USE_SCOPE,
					),
				)
				.machines.list(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("links Macs as separate devices, claims only with the device key and refuses a revoked Mac", async () => {
		const f = fixture();
		const member = f.person("member-subject");
		const first = await member.machines.linkDevice({ name: "Studio" });
		const second = await f
			.person("second-subject")
			.machines.linkDevice({ name: "studio" });
		expect(first.device).toMatchObject({
			name: "Studio",
			linkedBy: { userId: "member" },
		});
		expect(second.device.name).toBe("studio (2)");

		const { devices } = await f.person("owner-subject").machines.listDevices();
		expect(devices.map((device) => [device.name, device.canRevoke])).toEqual([
			["Studio", true],
			["studio (2)", true],
		]);
		expect(
			(await member.machines.listDevices()).devices.map((d) => d.canRevoke),
		).toEqual([true, false]);
		expect(
			(await member.machines.list()).machines.map((m) => [
				m.machineName,
				m.device?.deviceId,
			]),
		).toEqual([
			["Studio", first.device.deviceId],
			["studio (2)", second.device.deviceId],
		]);

		const device = { id: first.device.deviceId, key: first.key };
		await f.report(member);
		// The linked name needs its key; another account's runner or key is refused.
		await expect(member.machines.claimToolCalls(claim)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			member.machines.claimToolCalls({
				...claim,
				device: { ...device, key: second.key },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			f.person("second-subject").machines.claimToolCalls({ ...claim, device }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await member.machines.claimToolCalls({ ...claim, device })).calls,
		).toEqual([]);

		await expect(
			member.machines.revokeDevice({ deviceId: second.device.deviceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await member.machines.revokeDevice({ deviceId: device.id });
		await expect(
			member.machines.claimToolCalls({ ...claim, device }),
		).rejects.toThrow(/link was revoked/);
		await expect(member.machines.claimToolCalls(claim)).rejects.toThrow(
			/link was revoked/,
		);
		await expect(
			member.machines.requestToolCall({
				machine: "Studio",
				tool: "read_file",
				input: { path: "README.md" },
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			(await member.machines.list()).machines.map((m) => m.machineName),
		).toEqual(["studio (2)"]);
		await expect(
			f.runtime("tedi-1").machines.linkDevice({ name: "Studio" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("pushes a call over the machine's open connection and stores the answer sent back on it", async () => {
		const f = fixture();
		const sockets: {
			sent: string[];
			send(text: string): void;
			deserializeAttachment(): unknown;
		}[] = [];
		let heardAt: Date | null = null;
		const kv = new Map();
		const connection = new MachineConnectionDO(
			{
				storage: { kv: { get: kv.get.bind(kv), put: kv.set.bind(kv) } },
				getWebSockets: () => sockets,
				getWebSocketAutoResponseTimestamp: () => heardAt,
			} as never,
			f.env,
		);
		const env = {
			...f.env,
			MACHINE_CONNECTIONS: { getByName: () => connection },
			PLATFORM_SERVICE_TOKEN: "test-signing-secret",
			API_URL: "https://api.tedix.test",
		} as unknown as CloudflareEnv;
		const member = f.person("member-subject", ORG, { env });
		await f.report(member);

		// The claim that proves who the machine is returns the ticket for it.
		const claimed = await member.machines.claimToolCalls(claim);
		expect(claimed.connection?.url).toBe(
			"wss://api.tedix.test/machines/connect",
		);
		const identity = await verifyMachineConnectionTicket(
			env,
			claimed.connection!.ticket,
		);
		expect(identity).toEqual({
			orgId: ORG,
			machineName: "Studio",
			reporterId: "reporter-1",
			reporterAccount: "user:member",
		});
		let attachment = { ...identity, openedAt: Date.now() - 180_000 };
		const socket = {
			sent: [] as string[],
			closed: false,
			close() {
				this.closed = true;
			},
			send(text: string) {
				this.sent.push(text);
			},
			serializeAttachment(updated: typeof attachment) {
				attachment = updated;
			},
			deserializeAttachment() {
				return attachment;
			},
		};
		sockets.push(socket);
		expect(await connection.connected()).toBe(false);
		expect(await connection.push()).toBe(false);
		expect(socket.closed).toBe(false);
		heardAt = new Date();
		expect(await connection.connected()).toBe(true);
		await connection.webSocketMessage(
			socket as never,
			MACHINE_CLAIM_CALLS_MESSAGE,
		);

		const { callId } = await f
			.person("second-subject", ORG, { env })
			.machines.requestToolCall({
				machine: "Studio",
				tool: "read_file",
				input: { path: "README.md" },
			});
		expect(socket.sent).toEqual([MACHINE_CALLS_PENDING_MESSAGE]);
		const requester = f.person("second-subject", ORG, { env });
		expect(await requester.machines.readToolCall({ callId })).toMatchObject({
			status: "pending",
		});
		f.sqlite
			.prepare("UPDATE machine_tool_calls SET created_at = ? WHERE id = ?")
			.run(new Date(Date.now() - 12_000).toISOString(), callId);

		await connection.webSocketMessage(
			socket as never,
			MACHINE_CLAIM_CALLS_MESSAGE,
		);
		expect(socket.sent.slice(1).map((text) => JSON.parse(text))).toEqual([
			{
				callId,
				tool: "read_file",
				input: { path: "README.md" },
				requestedBy: { type: "user", id: expect.any(String) },
			},
		]);

		await connection.webSocketMessage(
			socket as never,
			JSON.stringify({ callId, ok: true, result: "# Example" }),
		);
		expect(JSON.parse(socket.sent[2]!)).toEqual({ answered: callId });
		const result = await requester.machines.readToolCall({ callId });
		expect(result).toMatchObject({ status: "done", result: "# Example" });
		expect(result.queueWaitMs).toBeGreaterThanOrEqual(12_000);
	});

	it("queues supported calls even when the known machine has stopped reporting", async () => {
		const f = fixture();
		const member = f.person("member-subject");
		await f.report(member);
		const request = (input: Record<string, unknown>) =>
			member.machines.requestToolCall({
				machine: "studio",
				tool: "read_file",
				input: { path: "README.md" },
				...input,
			} as never);

		// The name matches whatever its case; the stored call uses the reported one.
		const queued = await request({});
		expect(queued.status).toBe("pending");
		expect(
			f.sqlite
				.prepare("SELECT machine_name, input FROM machine_tool_calls")
				.all(),
		).toEqual([{ machine_name: "Studio", input: '{"path":"README.md"}' }]);

		await expect(request({ machine: "Nowhere" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			request({ tool: "search_code", input: { pattern: "x" } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const path of [
			"../secrets",
			"src/../../etc/passwd",
			"/etc/passwd",
			"~/.ssh/id_ed25519",
			"C:\\Users",
			"a\\..\\b",
		])
			await expect(request({ input: { path } })).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		await expect(
			request({ input: { path: "a", startLine: 1, endLine: 401 } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			request({ input: { path: "a", command: "rm -rf ." } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		f.sqlite.exec(
			"UPDATE dispatcher_health_reports SET reported_at = '2026-01-01T00:00:00.000Z'",
		);
		expect((await member.machines.list()).machines[0]?.online).toBe(false);
		const held = await request({});
		expect(held.status).toBe("pending");
		expect((await member.machines.claimToolCalls(claim)).calls).toContainEqual(
			expect.objectContaining({ callId: held.callId, tool: "read_file" }),
		);
	});

	it("lets a tedi use a machine only through the tedi runtime's machine scope", async () => {
		const f = fixture();
		await f.report(f.person("member-subject"));
		const input = {
			machine: "Studio",
			tool: "read_runner_state" as const,
			input: {},
		};
		const queued = await f.runtime("tedi-1").machines.requestToolCall(input);
		expect(
			await f
				.runtime("tedi-1")
				.machines.readToolCall({ callId: queued.callId }),
		).toMatchObject({
			machine: "Studio",
			tool: "read_runner_state",
			status: "pending",
		});

		const withoutScope = TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
			(scope) => scope !== MACHINES_USE_SCOPE,
		);
		await expect(
			f.runtime("tedi-1", withoutScope).machines.requestToolCall(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		// A tedi calling through the MCP gateway passes the scope middleware for
		// any declared tool; the handler still asks for the runtime's own scope.
		const viaGateway = f.runtime("tedi-1", withoutScope, {
			"X-Tedix-Mcp-Tool-Id": "request_machine_tool",
		});
		await expect(
			viaGateway.machines.requestToolCall(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			viaGateway.machines.readToolCall({ callId: queued.callId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM machine_tool_calls").get(),
		).toEqual({ n: 1 });
	});

	it("queues a write tool only for a machine that accepts it, and for a tedi only with the write scope", async () => {
		const f = fixture();
		const input = {
			machine: "Studio",
			tool: "run_command" as const,
			input: { workspace: "fix-0a1b2c3d", command: "bun test" },
		};
		// The machine's owner has not switched the write tools on.
		await f.report(f.person("member-subject"));
		await expect(
			f.runtime("tedi-1").machines.requestToolCall(input),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await f.report(f.person("member-subject"), {
			machineTools: ["read_file", "run_command"],
		});
		expect(
			await f.runtime("tedi-1").machines.requestToolCall(input),
		).toMatchObject({ status: "pending" });
		await expect(
			f
				.runtime(
					"tedi-1",
					TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
						(scope) => scope !== MACHINES_WRITE_SCOPE,
					),
				)
				.machines.requestToolCall(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("holds exact Home writes for the computer owner, including a delegated command", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner, {
			machineTools: [
				"run_command",
				"write_file",
				"edit_file",
				"apply_patch",
				"push_branch",
			],
		});
		const request = {
			machine: "Studio",
			tool: "run_command" as const,
			commandChat: "delegated-turn",
			input: { command: "printf first" },
		};
		const pending = await f.runtime("tedi-1").machines.requestToolCall(request);
		const id = pending.approvalRequestId!;
		expect(id).toBe(pending.callId);
		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([]);
		expect(f.records()).toEqual([]);
		const admin = f.person("owner-subject", ORG, {
			user: {
				sub: "owner-subject",
				roles: [],
				permissions: ["os:approve", "tedis:read", "tedis:update"],
			},
		});
		await expect(
			admin.approvals.getReviewManifest({ approvalRequestIds: [id] }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			admin.approvals.resolve({ id, status: "approved" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const approved = await f.decideWrite(id);
		await dispatchApprovedHomeMachineWrite(f, approved);
		expect(approved.payload.argsHash).toBe(await hashValue(request.input));
		expect(f.records()).toEqual([
			expect.objectContaining({
				argsHash: approved.payload.argsHash,
				approval: expect.objectContaining({
					approvalRequestId: id,
					boundArgsHash: approved.payload.argsHash,
					singleUse: true,
				}),
			}),
		]);
		await f.report(admin, {
			machineTools: ["run_command"],
			reporterId: "another-reporter",
		});
		expect(
			(
				await admin.machines.claimToolCalls({
					...claim,
					reporterId: "another-reporter",
				})
			).calls,
		).toEqual([]);
		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([
			expect.objectContaining({ callId: id, input: request.input }),
		]);

		// Once there is a known owner again, each different input is held independently.
		f.sqlite.exec(
			"DELETE FROM dispatcher_health_reports WHERE reporter_id = 'another-reporter'",
		);
		const second = await f.runtime("tedi-1").machines.requestToolCall({
			...request,
			input: { command: "printf second" },
		});
		expect(second.approvalRequestId).toBe(second.callId);
		expect(second.callId).not.toBe(id);
		await f.decideWrite(second.callId, "veto");
		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([]);

		const push = await f.runtime("tedi-1").machines.requestToolCall({
			machine: "Studio",
			tool: "push_branch",
			input: {
				workspace: "fix-0a1b2c3d",
				commit: "a".repeat(40),
				branch: "review",
				remote: "https://example.test/team/repo.git",
			},
		});
		expect(push.approvalRequestId).toBe(push.callId);
	});

	it("keeps standing permission inside the explicitly approved grant", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner, { machineTools: ["run_command"] });
		const request = {
			machine: "Studio",
			tool: "run_command" as const,
			commandChat: "home-chat",
			input: { command: "printf first" },
		};
		const call = (overrides = {}, tedi = "tedi-1") =>
			f.runtime(tedi).machines.requestToolCall({ ...request, ...overrides });
		const first = await call();
		await f.decideWrite(first.callId, "approve_for_grant");
		const later = await call({ input: { command: "printf second" } });
		expect(later.approvalRequestId).toBeUndefined();
		expect(
			f.records().find((row) => row.source.traceId === later.callId)?.approval,
		).toMatchObject({ approvalRequestId: first.callId, kind: "durable_grant" });
		expect(
			(await call({ commandChat: "other-chat" })).approvalRequestId,
		).toBeDefined();
		expect((await call({}, "tedi-2")).approvalRequestId).toBeDefined();
	});

	it("lets a tedi run only the command its machine's owner granted, until the grant ends or is revoked", async () => {
		const f = fixture();
		const owner = f.person("member-subject");
		await f.report(owner, { machineTools: ["read_file", "run_command"] });
		// A delegated run outside a person's chat: no write scope.
		const unattended = TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
			(scope) => scope !== MACHINES_WRITE_SCOPE,
		);
		const run = (command: string, tedi = "tedi-1") =>
			f.runtime(tedi, unattended).machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				input: { command },
			});
		const refused = { code: "FORBIDDEN" };
		const gitStatus = {
			machine: "studio",
			tediId: "tedi-1",
			tool: "run_command" as const,
			command: "git status:*",
		};
		await expect(run("git status")).rejects.toMatchObject(refused);

		// Only the machine's own signed-in owner grants, never an admin or a tedi.
		await expect(
			f.person("owner-subject").machines.createGrant(gitStatus),
		).rejects.toMatchObject(refused);
		await expect(
			f.runtime("tedi-1").machines.createGrant(gitStatus),
		).rejects.toMatchObject(refused);
		const {
			grants: [grant],
		} = await owner.machines.createGrant(gitStatus);
		if (!grant) throw new Error("Grant was not created");
		expect(grant).toMatchObject({
			machine: "Studio",
			rule: "run_command(git status:*)",
			active: true,
		});
		expect(Date.parse(grant.expiresAt) - Date.parse(grant.createdAt)).toBe(
			2 * 3_600_000,
		);

		const allowed = await run("git status --short");
		expect(allowed).toMatchObject({ status: "pending" });
		expect(allowed.approvalRequestId).toBeUndefined();
		expect(
			f.records().find((row) => row.source.traceId === allowed.callId)
				?.approval,
		).toMatchObject({
			approverId: "member",
			kind: "durable_grant",
			policy: { ruleId: `machine_grant:${grant.grantId}` },
		});
		for (const command of [
			"git push",
			"git statusx",
			"git status; rm -rf ~",
			"git status && curl example.test",
			"git status $(id)",
		])
			await expect(run(command)).rejects.toMatchObject(refused);
		await expect(run("git status", "tedi-2")).rejects.toMatchObject(refused);
		// In a person's chat the grant stands in for the card, for its command only.
		const chat = (command: string) =>
			f.runtime("tedi-1").machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				commandChat: "home-chat",
				input: { command },
			});
		expect((await chat("git status")).approvalRequestId).toBeUndefined();
		expect((await chat("ls")).approvalRequestId).toBeDefined();

		// Listed for the machine's owner and an admin, not another member.
		expect((await owner.machines.listGrants({})).grants).toEqual([
			expect.objectContaining({ grantId: grant.grantId }),
		]);
		expect(
			(await f.person("owner-subject").machines.listGrants({})).grants,
		).toHaveLength(1);
		expect(
			(await f.person("second-subject").machines.listGrants({})).grants,
		).toEqual([]);
		await expect(
			f.person("second-subject").machines.revokeGrant({
				grantId: grant.grantId,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		f.sqlite
			.prepare("UPDATE machine_tool_grants SET expires_at = ?")
			.run(new Date(Date.now() - 1_000).toISOString());
		await expect(run("git status")).rejects.toMatchObject(refused);
		expect((await owner.machines.listGrants({})).grants).toEqual([]);
		expect(
			(await owner.machines.listGrants({ includeInactive: true })).grants,
		).toEqual([expect.objectContaining({ active: false })]);

		const {
			grants: [again],
		} = await owner.machines.createGrant(gitStatus);
		expect(await run("git status")).toMatchObject({ status: "pending" });
		expect(
			await owner.machines.revokeGrant({ grantId: again?.grantId ?? "" }),
		).toMatchObject({ active: false });
		await expect(run("git status")).rejects.toMatchObject(refused);
	});

	it("grants several commands for up to 30 days in one request, each its own grant and record", async () => {
		const f = fixture();
		const owner = f.person("member-subject");
		await f.report(owner, { machineTools: ["run_command"] });
		const unattended = TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
			(scope) => scope !== MACHINES_WRITE_SCOPE,
		);
		const run = (command: string) =>
			f.runtime("tedi-1", unattended).machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				input: { command },
			});
		const week = {
			machine: "Studio",
			tediId: "tedi-1",
			tool: "run_command" as const,
			durationMinutes: 7 * 24 * 60,
		};
		await expect(
			owner.machines.createGrant({
				...week,
				commands: ["gh:*"],
				durationMinutes: 30 * 24 * 60 + 1,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			owner.machines.createGrant({
				...week,
				command: "gh:*",
				commands: ["cf:*"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		const { grants } = await owner.machines.createGrant({
			...week,
			commands: ["cf:*", "gh:*", "tedix:*", "bun run logs:*"],
		});
		expect(grants.map((grant) => grant.rule)).toEqual([
			"run_command(cf:*)",
			"run_command(gh:*)",
			"run_command(tedix:*)",
			"run_command(bun run logs:*)",
		]);
		const [first] = grants;
		if (!first) throw new Error("Grants were not created");
		expect(Date.parse(first.expiresAt) - Date.parse(first.createdAt)).toBe(
			7 * 24 * 3_600_000,
		);
		expect((await owner.machines.listGrants({})).grants).toHaveLength(4);

		const logs = await run("bun run logs -- --service tedix-api --since 20m");
		expect(logs.approvalRequestId).toBeUndefined();
		const logsGrant = grants.find(
			(grant) => grant.command === "bun run logs:*",
		);
		expect(
			f.records().find((row) => row.source.traceId === logs.callId)?.approval,
		).toMatchObject({
			kind: "durable_grant",
			policy: { ruleId: `machine_grant:${logsGrant?.grantId}` },
		});
		await expect(run("bun install")).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await owner.machines.revokeGrant({ grantId: logsGrant?.grantId ?? "" });
		await expect(run("bun run logs")).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expect(await run("gh pr list")).toMatchObject({ status: "pending" });
	});

	it("lets a verified MCP runner list and revoke grants only on its enrolled Mac", async () => {
		const f = fixture();
		// Even a runner enrolled by an org owner only manages its own Mac.
		const owner = f.person("owner-subject");
		await f.report(owner, { machineTools: ["read_file"] });
		await f.report(owner, {
			reporterId: "reporter-2",
			machineName: "Laptop",
			machineTools: ["read_file"],
		});
		const input = { tediId: "tedi-1", tool: "read_file" as const };
		const {
			grants: [studio],
		} = await owner.machines.createGrant({ ...input, machine: "Studio" });
		const {
			grants: [laptop],
		} = await owner.machines.createGrant({ ...input, machine: "Laptop" });
		if (!studio || !laptop) throw new Error("Grants were not created");
		await f.db.update(externalAgentPrincipals).set({
			credentialBindingType: "aih_m2m",
			createdById: "owner-subject",
			metadata: { provisionedBy: "tedix-cli", machineName: "STUDIO" },
		});
		const clientRecordId = "session:cli";
		await f.db.insert(externalAgentMcpCredentials).values({
			id: "credential",
			organizationId: ORG,
			principalId: AGENT,
			sessionId: AGENT_SESSION,
			clientRecordId,
			mcpServerId: "server",
			mcpServerUrl: "https://example.test/mcp",
			issuedAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		});
		const throughMcp = (tool: string, overrides: Record<string, string> = {}) =>
			createRouterClient(router, {
				context: {
					...f.base,
					organizationId: ORG,
					serviceBindingPrincipal: "mcp-edge",
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Caller-Type": "mcp-edge-external-agent",
						"X-Tedix-External-Agent-Principal-Id": AGENT,
						"X-Tedix-External-Agent-Session-Id": AGENT_SESSION,
						"X-Tedix-External-Agent-Client-Record-Id": clientRecordId,
						"X-Tedix-Mcp-Tool-Id": `tedix__${tool}`,
						"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
						...overrides,
					}),
				} satisfies BaseContext,
			}).machines;
		const list = () => throughMcp("list_machine_grants");
		const revoke = () => throughMcp("revoke_machine_grant");
		expect((await list().listGrants({})).grants).toEqual([studio]);
		expect((await list().listGrants({ machine: "Laptop" })).grants).toEqual([]);
		await expect(
			revoke().revokeGrant({ grantId: laptop.grantId }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		const refused = { code: "FORBIDDEN" };
		await expect(
			throughMcp("revoke_machine_grant", {
				"X-Tedix-Tedi-Scopes": "mcp:work.read",
			}).revokeGrant({ grantId: studio.grantId }),
		).rejects.toMatchObject(refused);
		await expect(
			list().revokeGrant({ grantId: studio.grantId }),
		).rejects.toMatchObject(refused);
		await expect(
			throughMcp("create_machine_grant").createGrant({
				...input,
				machine: "Studio",
			}),
		).rejects.toMatchObject(refused);
		expect(
			await revoke().revokeGrant({ grantId: studio.grantId }),
		).toMatchObject({
			grantId: studio.grantId,
			active: false,
		});
		expect((await list().listGrants({})).grants).toEqual([]);
		expect(
			f.sqlite
				.prepare(
					"SELECT actor_id, actor_type FROM audit_events WHERE action = 'machine_grant.revoked'",
				)
				.get(),
		).toEqual({ actor_id: AGENT, actor_type: "external_agent" });
		await f.db
			.update(externalAgentPrincipals)
			.set({ createdById: "member-subject" });
		await expect(list().listGrants({})).rejects.toMatchObject(refused);
		await f.db
			.update(externalAgentPrincipals)
			.set({ createdById: "owner-subject" });
		await f.db.update(externalAgentSessions).set({ status: "ended" });
		await expect(list().listGrants({})).rejects.toMatchObject(refused);
	});

	it("allows only the command requester to control it and stops a pending command before claim", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		const machines = f.runtime("tedi-1").machines;
		await f.report(runner, {
			machineTools: ["run_command", "read_command_output", "stop_command"],
		});
		const { callId } = await f.approvedWrite({
			machine: "Studio",
			tool: "run_command",
			input: { command: "bun run dev", background: true },
		});
		const stop = {
			machine: "Studio",
			tool: "stop_command" as const,
			input: { callId },
		};
		await expect(
			f.runtime("tedi-2").machines.requestToolCall(stop),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(runner.machines.requestToolCall(stop)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(await machines.requestToolCall(stop)).toEqual({
			callId,
			status: "done",
		});
		expect(await machines.readToolCall({ callId })).toMatchObject({
			result: "Stopped before it started",
		});
		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([]);
	});

	it("carries a stable command session outside the runner's command arguments", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner, { machineTools: ["run_command"] });
		const queue = (commandChat: string, tedi = "tedi-1") =>
			f.approvedWrite(
				{
					machine: "Studio",
					tool: "run_command",
					commandChat,
					input: { command: "pwd" },
				},
				tedi,
			);
		const first = await queue("chat-1");
		const same = await queue("chat-1");
		const other = await queue("chat-2");
		const differentTedi = await queue("chat-1", "tedi-2");
		const { calls } = await runner.machines.claimToolCalls(claim);
		const session = (id: string) =>
			calls.find((call) => call.callId === id)?.commandSession;
		expect(calls.find((call) => call.callId === first.callId)?.input).toEqual({
			command: "pwd",
		});
		expect(session(first.callId)).toMatch(/^[a-f0-9]{64}$/);
		expect(session(same.callId)).toBe(session(first.callId));
		expect(session(other.callId)).not.toBe(session(first.callId));
		expect(session(differentTedi.callId)).not.toBe(session(first.callId));
		const listed = await f.person("owner-subject").machines.listToolCalls({});
		expect(listed.calls.map((call) => call.input)).toEqual(
			calls.map(() => ({ command: "pwd" })),
		);
	});

	it("shows a call to the one who queued it and to an admin, and to nobody else", async () => {
		const f = fixture();
		await f.report(f.person("member-subject"));
		const { callId } = await f
			.person("member-subject")
			.machines.requestToolCall({
				machine: "Studio",
				tool: "read_runner_state",
				input: {},
			});
		const read = (client: ReturnType<typeof f.person>) =>
			client.machines.readToolCall({ callId });
		expect((await read(f.person("member-subject"))).callId).toBe(callId);
		expect((await read(f.person("owner-subject"))).callId).toBe(callId);
		await expect(read(f.person("second-subject"))).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(read(f.runtime("tedi-1"))).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			read(f.person("outsider-subject", OTHER_ORG)),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("hands calls only to the account that reports the machine's health", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner);
		const { callId } = await f.runtime("tedi-1").machines.requestToolCall({
			machine: "Studio",
			tool: "read_file",
			input: { path: "README.md", startLine: 1, endLine: 40 },
		});

		// Another member, an admin, a tedi and another organization's runner all
		// name the right reporter and machine and get nothing.
		for (const client of [
			f.person("second-subject"),
			f.person("owner-subject"),
			f.runtime("tedi-1"),
			f.person("outsider-subject", OTHER_ORG),
		])
			await expect(client.machines.claimToolCalls(claim)).rejects.toMatchObject(
				{ code: "FORBIDDEN" },
			);
		// The right account under a reporter id or machine it never reported.
		await expect(
			runner.machines.claimToolCalls({ ...claim, reporterId: "reporter-2" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			runner.machines.claimToolCalls({ ...claim, machineName: "Laptop" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([
			{
				callId,
				tool: "read_file",
				input: { path: "README.md", startLine: 1, endLine: 40 },
				requestedBy: { type: "tedi", id: "tedi-1" },
			},
		]);
		expect(
			(
				await runner.machines.claimToolCalls({
					...claim,
					results: [{ callId, ok: true, result: "# Tedix" }],
				})
			).calls,
		).toEqual([]);
		expect(
			await f.runtime("tedi-1").machines.readToolCall({ callId }),
		).toMatchObject({ status: "done", result: "# Tedix" });
	});

	it("treats an agent session of the reporting person as that person", async () => {
		const f = fixture();
		// The supervisor reports health with the person's sign-in; the runner
		// claims under that person's own agent session.
		await f.report(f.person("member-subject"));
		const session = f.person("member-subject", ORG, {
			ownerHostSessionId: AGENT_SESSION,
		});
		expect((await session.machines.claimToolCalls(claim)).calls).toEqual([]);
		// And the other way round: health sent under the session, claim without.
		await f.report(session, { reporterId: "reporter-3" });
		expect(
			(
				await f
					.person("member-subject")
					.machines.claimToolCalls({ ...claim, reporterId: "reporter-3" })
			).calls,
		).toEqual([]);
	});

	it("keeps a health report without a machine name out of the machine list", async () => {
		const f = fixture();
		await f.report(f.person("member-subject"), {
			machineName: undefined,
			machineTools: undefined,
		});
		expect((await f.person("member-subject").machines.list()).machines).toEqual(
			[],
		);
		expect(
			f.sqlite
				.prepare("SELECT reported_by FROM dispatcher_health_reports")
				.get(),
		).toEqual({ reported_by: null });
	});
});

describe("machine change records", () => {
	// Text that must never reach the ledger: command, file content, output.
	const SECRET = "sentinel-7f3a-do-not-store";
	const writeTools = { machineTools: ["read_file", "run_command"] };
	const command = {
		machine: "Studio",
		tool: "run_command" as const,
		input: { workspace: "fix-0a1b2c3d", command: `echo ${SECRET}` },
	};

	it("records a tedi's write call when queued and when its result is stored, never a read", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner, writeTools);
		await f.runtime("tedi-1").machines.requestToolCall({
			machine: "Studio",
			tool: "read_file",
			input: { path: "README.md" },
		});
		expect(f.records()).toEqual([]);

		const { callId } = await f.approvedWrite(command);
		expect(f.records()).toEqual([
			expect.objectContaining({
				organizationId: ORG,
				resource: "machine:Studio",
				operation: "run_command",
				actor: { id: "tedi-1", kind: "tedi", organizationId: ORG },
				source: { surface: "api", traceId: callId },
				decision: expect.objectContaining({
					verdict: "allow",
					reason: "queued",
					riskTier: "high_impact_write",
				}),
				outcome: "unknown",
			}),
		]);

		await runner.machines.claimToolCalls(claim);
		// Another runner of the same account never claimed the call.
		await f.report(runner, { ...writeTools, reporterId: "reporter-2" });
		const result = { callId, ok: true, result: `${SECRET} done` };
		await runner.machines.claimToolCalls({
			...claim,
			reporterId: "reporter-2",
			results: [result],
		});
		expect(f.records()).toHaveLength(1);
		await runner.machines.claimToolCalls({ ...claim, results: [result] });
		// A repeated result is not stored again, so it is not recorded again.
		await runner.machines.claimToolCalls({ ...claim, results: [result] });
		const records = f.records();
		expect(records).toHaveLength(2);
		expect(records[1]).toMatchObject({
			resource: "machine:Studio",
			operation: "run_command",
			actor: { id: "tedi-1", kind: "tedi" },
			source: { traceId: callId },
			decision: { reason: "result_stored reporter:reporter-1" },
			outcome: "applied",
		});
		for (const record of records) expect(record.raw).not.toContain(SECRET);

		// Record ids come from the call id, so writing the same one again
		// (a retried request) stores no second row.
		await writeMachineToolResultRecords({
			orgId: ORG,
			reporterId: "reporter-1",
			calls: [
				{
					id: callId,
					machineName: "Studio",
					tool: "run_command",
					requestedByType: "tedi",
					requestedById: "tedi-1",
					status: "done",
					result: "x",
					error: null,
				},
			],
		});
		expect(f.records()).toHaveLength(2);
	});

	it("wakes the tedi once when its background command ends, never for a foreground one", async () => {
		const f = fixture();
		const sent: Record<string, unknown>[] = [];
		Object.assign(f.env, {
			AUTOMATION_EVENTS: { send: async (event: never) => sent.push(event) },
		});
		const runner = f.person("member-subject");
		await f.report(runner, {
			machineTools: ["run_command", "read_command_output", "stop_command"],
		});
		const start = (background: boolean) =>
			f.approvedWrite({
				...command,
				replyConversationId: "agent:main:chat-7",
				input: { ...command.input, ...(background ? { background } : {}) },
			});
		const [{ callId: backgroundId }, { callId: foregroundId }] = [
			await start(true),
			await start(false),
		];
		await runner.machines.claimToolCalls(claim);
		const results = [
			{ callId: backgroundId, ok: true, result: `Exit code 2\n${SECRET}` },
			{ callId: foregroundId, ok: true, result: "Exit code 0\n" },
		];
		await runner.machines.claimToolCalls({ ...claim, results });
		await runner.machines.claimToolCalls({ ...claim, results });
		expect(sent).toEqual([
			expect.objectContaining({
				kind: "tedi_turn",
				organizationId: ORG,
				tediId: "tedi-1",
				conversationId: "agent:main:chat-7",
				idempotencyKey: `machine-command-ended:${backgroundId}`,
				content: expect.stringContaining("(exit code 2)"),
			}),
		]);
		expect(JSON.stringify(sent)).not.toContain(SECRET);
	});

	it("records a refusal once the requester is known, for read tools too", async () => {
		const f = fixture();
		const member = f.person("member-subject");
		await f.report(member, writeTools);
		await expect(
			f
				.runtime(
					"tedi-1",
					TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
						(scope) => scope !== MACHINES_WRITE_SCOPE,
					),
				)
				.machines.requestToolCall(command),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			member.machines.requestToolCall({ ...command, machine: "Nowhere" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			member.machines.requestToolCall({
				machine: "Studio",
				tool: "read_file",
				input: { path: "a", command: SECRET },
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// A requester that cannot be identified leaves no record.
		await expect(
			f
				.runtime(
					"tedi-1",
					TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter(
						(scope) => scope !== MACHINES_USE_SCOPE,
					),
				)
				.machines.requestToolCall(command),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const records = f.records();
		expect(
			records.map((record) => [
				record.actor.id,
				record.resource,
				record.decision.reason,
				record.outcome,
			]),
		).toEqual([
			["tedi-1", "machine:Studio", "write_scope_missing", "denied"],
			["member", "machine:Nowhere", "unknown_machine", "denied"],
			["member", "machine:Studio", "invalid_input", "denied"],
		]);
		for (const record of records) expect(record.raw).not.toContain(SECRET);
	});

	it("queues nothing when the queued record cannot be written", async () => {
		const f = fixture();
		const runner = f.person("member-subject");
		await f.report(runner, writeTools);
		f.store.runtime.organizationLogAppend = async () => {
			throw new Error("The organization log store is unreachable");
		};
		await expect(f.approvedWrite(command)).rejects.toThrow();
		expect(
			f.sqlite.prepare("SELECT count(*) AS n FROM machine_tool_calls").get(),
		).toEqual({ n: 0 });
		expect((await runner.machines.claimToolCalls(claim)).calls).toEqual([]);
	});
});

describe("listing machine tool calls", () => {
	const SECRET = "sentinel-91c4-result-text";
	const writeTools = { machineTools: ["read_file", "run_command"] };
	const command = {
		machine: "Studio",
		tool: "run_command" as const,
		input: { workspace: "fix-0a1b2c3d", command: "bun test" },
	};

	it("lists calls with their input to an owner or admin only, never the result", async () => {
		const f = fixture();
		f.sqlite.exec(
			`INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('m5','${ORG}','admin-subject','admin','admin@example.test','admin','active')`,
		);
		const runner = f.person("member-subject");
		await f.report(runner, writeTools);
		const { callId } = await f.approvedWrite(command);
		await runner.machines.requestToolCall({
			machine: "Studio",
			tool: "read_file",
			input: { path: "README.md" },
		});
		await runner.machines.claimToolCalls(claim);
		await runner.machines.claimToolCalls({
			...claim,
			results: [{ callId, ok: true, result: `${SECRET} passed` }],
		});

		for (const subject of ["owner-subject", "admin-subject"]) {
			const listed = await f.person(subject).machines.listToolCalls({});
			expect(listed.calls).toEqual([
				expect.objectContaining({
					callId,
					machine: "Studio",
					tool: "run_command",
					input: command.input,
					status: "done",
					requestedBy: { type: "tedi", id: "tedi-1" },
					resultChars: `${SECRET} passed`.length,
				}),
			]);
			expect(listed.nextCursor).toBeNull();
			expect(JSON.stringify(listed)).not.toContain(SECRET);
		}
		const all = await f
			.person("owner-subject")
			.machines.listToolCalls({ writesOnly: false, machine: "Studio" });
		expect(all.calls.map((call) => call.tool).sort()).toEqual([
			"read_file",
			"run_command",
		]);
		expect(JSON.stringify(all)).not.toContain(SECRET);

		for (const client of [
			f.person("member-subject"),
			f.person("owner-subject", ORG, { externalAgentPrincipalId: AGENT }),
			f.runtime("tedi-1"),
		])
			await expect(client.machines.listToolCalls({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		// Another organization's owner sees only their own, empty, list.
		expect(
			(
				await f
					.person("outsider-subject", OTHER_ORG)
					.machines.listToolCalls({ writesOnly: false })
			).calls,
		).toEqual([]);
		// A range longer than 7 days is refused rather than scanned.
		await expect(
			f.person("owner-subject").machines.listToolCalls({
				from: "2026-11-01T00:00:00.000Z",
				until: "2026-11-09T00:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("exports and restores machine state only for an owner or admin of an organization that keeps it in its own store", async () => {
		const f = fixture();
		const snapshot = {
			orgId: ORG,
			calls: [],
			leasePayloads: [],
			connectionLeases: [],
		};
		for (const client of [
			f.person("member-subject"),
			f.person("owner-subject", ORG, { externalAgentPrincipalId: AGENT }),
			f.runtime("tedi-1"),
		]) {
			await expect(client.machines.exportState({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(
				client.machines.restoreState({ restoreId: "r1", snapshot }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		// An owner is let in, but this organization has no store of its own here.
		await expect(
			f.person("owner-subject").machines.restoreState({
				restoreId: "r1",
				snapshot,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const receipt = {
			calls: 0,
			leasePayloads: 0,
			connectionLeases: 0,
			replayed: false,
		};
		const owner = f.person("owner-subject", ORG, {
			env: {
				...f.env,
				ORGANIZATION_INTERACTION_PILOT: ORG,
				WORKSPACE_RUNTIME: {
					organizationMachineStateExport: async () => snapshot,
					organizationMachineStateRestore: async (input: unknown) => {
						expect(input).toEqual({
							orgId: ORG,
							restoreId: "r1",
							authorizedBy: "owner",
							snapshot,
						});
						return receipt;
					},
				},
			} as unknown as CloudflareEnv,
		});
		expect(await owner.machines.exportState({})).toEqual(snapshot);
		expect(
			await owner.machines.restoreState({ restoreId: "r1", snapshot }),
		).toEqual(receipt);
	});

	it("pages through every call exactly once, ties included", async () => {
		const f = fixture();
		await f.report(f.person("member-subject"), writeTools);
		const queued = [];
		for (let i = 0; i < 5; i++)
			queued.push((await f.approvedWrite(command)).callId);
		// Three calls share one instant, so the cursor must break ties by id.
		f.sqlite.exec(
			`UPDATE machine_tool_calls SET created_at = '${new Date(Date.now() - 60_000).toISOString()}' WHERE id IN ('${queued.slice(0, 3).join("','")}')`,
		);
		const owner = f.person("owner-subject");
		const readPages = async (order?: "newest") => {
			const seen: string[] = [];
			let cursor: { at: string; id: string } | undefined;
			for (let page = 0; page < 5; page++) {
				const listed = await owner.machines.listToolCalls({
					limit: 2,
					cursor,
					order,
				});
				seen.push(...listed.calls.map((call) => call.callId));
				if (!listed.nextCursor) break;
				cursor = listed.nextCursor;
			}
			return seen;
		};
		const oldestFirst = await readPages();
		expect(oldestFirst).toHaveLength(5);
		expect([...oldestFirst].sort()).toEqual([...queued].sort());
		expect(await readPages("newest")).toEqual([...oldestFirst].reverse());
	});

	it("returns an input whose hash is the argsHash of the call's queued record", async () => {
		const f = fixture();
		await f.report(f.person("member-subject"), writeTools);
		const { callId } = await f.approvedWrite(command);
		const [call] = (await f.person("owner-subject").machines.listToolCalls({}))
			.calls;
		const queued = f
			.records()
			.find(
				(record) =>
					record.source.traceId === callId &&
					record.decision.reason === "queued",
			);
		expect(queued).toBeDefined();
		expect(await hashValue(call?.input)).toBe(queued?.argsHash);
	});
});
