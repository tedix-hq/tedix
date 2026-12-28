import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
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
} from "@tedix/api-contract/schemas/machine-constants";
import {
	MACHINE_ATTEMPT_ISOLATION,
	MACHINE_ATTEMPT_ISOLATION_ENDED,
	MACHINE_CHECKOUT_ISOLATION,
	MACHINE_CHECKOUT_ISOLATION_KEY,
	machineAttemptWorkspace,
} from "@tedix/api-contract/schemas/machine-grants";
import {
	externalAgentMcpCredentials,
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema-pg/tables/external-agents";
import { GatewayChangeRecordSchema } from "@tedix/api-contract/schemas/audit";
import { describe, expect, it, vi } from "vite-plus/test";
import { TEDI_RUNTIME_SERVICE_BINDING_SCOPES } from "../../../../tedi-runtime/src/platform-client-factory";
import { MachineConnectionDO } from "../../services/machine-connection-do";
import { acquireMachineConnectionLease } from "../../services/machine-connection-lease";
import { verifyMachineConnectionTicket } from "../../services/machine-connections";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createPostgresSessionStore } from "@tedix/db/test/test-postgres";
import { migratedCoreFixture } from "../../../test/core-postgres";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import { createOrganizationMachineFixture } from "../../../test/organization-machine-fixture";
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
const claim = { reporterId: "reporter-1", machineName: "Studio", limit: 5 };
const readFile = {
	machine: "Studio",
	tool: "read_file" as const,
	input: { path: "README.md" },
};
const writeTools = ["read_file", "run_command"];
const backgroundTools = ["run_command", "read_command_output", "stop_command"];
// Text that must never reach the ledger: command, file content, output.
const SECRET = "sentinel-7f3a-do-not-store";
const command = {
	machine: "Studio",
	tool: "run_command" as const,
	input: { workspace: "fix-0a1b2c3d", command: `echo ${SECRET}` },
};
/** The tedi runtime's scopes less one. */
const without = (scope: string) =>
	TEDI_RUNTIME_SERVICE_BINDING_SCOPES.filter((s) => s !== scope);
const refuses = (call: Promise<unknown>, code = "FORBIDDEN") =>
	expect(call).rejects.toMatchObject({ code });

async function fixture() {
	const core = await migratedCoreFixture();
	const query = async (sql: string, params: unknown[] = []) =>
		(await core.engine.query(sql, params)).rows;
	await core.engine
		.exec(`INSERT INTO organizations(id,name,slug) VALUES('${ORG}','Example','example'),('${OTHER_ORG}','Other','other');
		INSERT INTO organization_members(id,organization_id,user_id,email,role,status) VALUES
			('m1','${ORG}','owner','owner@example.test','owner','active'),
			('m2','${ORG}','member','member@example.test','member','active'),
			('m3','${ORG}','second','second@example.test','member','active'),
			('m4','${OTHER_ORG}','outsider','outsider@example.test','owner','active'),
			('m5','${ORG}','admin','admin@example.test','admin','active');
		${signInIdentities({ owner: "owner-subject", member: "member-subject", second: "second-subject", outsider: "outsider-subject", admin: "admin-subject" })}
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile) VALUES
			('tedi-1','${ORG}','Lead','lead','active','standard'),
			('tedi-2','${ORG}','Other','other','active','standard');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id,created_at,updated_at) VALUES
			('${AGENT}','${ORG}','codex-local','Codex','owner_user','member','user','member','2026-11-19','2026-11-19');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at) VALUES
			('${AGENT_SESSION}','${ORG}','${AGENT}','codex:one','codex','1','p','m','1','explicit',false,'2026-11-19','2026-11-19');`);
	const store = installOrganizationLogFixture();
	const machines = createOrganizationMachineFixture();
	const base = {
		db: core.db,
		env: {
			ENVIRONMENT: "test",
			// The machine connection and command wake open their own core scope.
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: core.url,
			WORKSPACE_RUNTIME: machines.runtime,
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
	const callCount = () =>
		machines.query(ORG, "SELECT count(*) AS n FROM machine_tool_calls")[0];
	type Client = ReturnType<typeof person>;
	type Claim = Parameters<Client["machines"]["claimToolCalls"]>[0];
	/** The calls a runner claims as reporter-1 of Studio, unless told otherwise. */
	const claims = async (client: Client, extra: Partial<Claim> = {}) =>
		(await client.machines.claimToolCalls({ ...claim, ...extra })).calls;
	return {
		url: core.url,
		query,
		machines,
		store,
		base,
		person,
		runtime,
		report,
		records,
		callCount,
		claims,
		decideWrite,
		approvedWrite,
	};
}

async function reportingFixture(machineTools?: string[]) {
	const f = await fixture();
	const runner = f.person("member-subject");
	await f.report(runner, machineTools === undefined ? {} : { machineTools });
	return { ...f, runner };
}

/** Seeds running Attempts of a tedi directly; admission is outside this suite. */
async function attemptSeeder(
	f: Pick<Awaited<ReturnType<typeof fixture>>, "query">,
) {
	await f.query(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);
	return async (id: string, tedi: string, machineName: string) => {
		const session = crypto.randomUUID();
		await f.query(
			`INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,credit_eligible,started_at,last_seen_at)
			VALUES($1,$2,$3,$4,'tedi','1','tedix',$5,'1','explicit',false,'2026-11-19','2026-11-19')`,
			[session, ORG, AGENT, `tedi:${id}`, tedi],
		);
		await f.query(
			"INSERT INTO work_items(id,org_id,title,created_at,admission_spec_revision,disposition) VALUES($1,$2,'Example','2026-11-19','test','accepted')",
			[id, ORG],
		);
		await f.query(
			`INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at,metadata)
			VALUES($1,$2,$3,'external_agent',$4,$5,$6,1,'2026-11-19','2026-11-19',$7,$8::jsonb)`,
			[
				id,
				id,
				ORG,
				AGENT,
				session,
				`tedi:${id}`,
				new Date(Date.now() + 60_000).toISOString(),
				JSON.stringify({ machineName, dispatchVersion: 1 }),
			],
		);
		return session;
	};
}

/** Calls the router as the MCP edge does for this agent session. */
async function mcpSession(
	{ base }: Pick<Awaited<ReturnType<typeof fixture>>, "base">,
	sessionId: string,
) {
	const clientRecordId = `session:${sessionId}`;
	await base.db.insert(externalAgentMcpCredentials).values({
		id: `credential:${sessionId}`,
		organizationId: ORG,
		principalId: AGENT,
		sessionId,
		clientRecordId,
		mcpServerId: "server",
		mcpServerUrl: "https://example.test/mcp",
		issuedAt: new Date().toISOString(),
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	});
	return (tool: string, overrides: Record<string, string> = {}) =>
		createRouterClient(router, {
			context: {
				...base,
				organizationId: ORG,
				serviceBindingPrincipal: "mcp-edge",
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Caller-Type": "mcp-edge-external-agent",
					"X-Tedix-External-Agent-Principal-Id": AGENT,
					"X-Tedix-External-Agent-Session-Id": sessionId,
					"X-Tedix-External-Agent-Client-Record-Id": clientRecordId,
					"X-Tedix-Mcp-Tool-Id": `tedix__${tool}`,
					"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
					...overrides,
				}),
			} satisfies BaseContext,
		}).machines;
}

describe("machines", () => {
	it("lists the machines of the caller's organization only", async () => {
		const f = await fixture();
		const member = f.person("member-subject");
		await f.report(member, { cliVersion: "0.24.0" });
		await f.report(member, { cliVersion: "0.24.1" });
		// A health report without a machine name lists no machine.
		await f.report(member, {
			reporterId: "reporter-2",
			machineName: undefined,
			machineTools: undefined,
		});
		await f.report(f.person("outsider-subject", OTHER_ORG), {
			machineName: "Elsewhere",
		});

		for (const client of [f.person("second-subject"), f.runtime("tedi-1")])
			expect((await client.machines.list()).machines).toEqual([
				expect.objectContaining({
					machineName: "Studio",
					executors: ["codex"],
					cliVersion: "0.24.1",
					machineTools: ["read_file", "read_runner_state"],
					online: true,
				}),
			]);
		await refuses(
			f.runtime("tedi-1", without(MACHINES_USE_SCOPE)).machines.list(),
		);
		// Through the MCP gateway the scope middleware passes any declared tool;
		// the handler still asks for the runtime's own machine scope.
		const { callId } = await f
			.runtime("tedi-1")
			.machines.requestToolCall(readFile);
		const viaGateway = f.runtime("tedi-1", without(MACHINES_USE_SCOPE), {
			"X-Tedix-Mcp-Tool-Id": "request_machine_tool",
		}).machines;
		await refuses(viaGateway.requestToolCall(readFile));
		await refuses(viaGateway.readToolCall({ callId }));
		expect(await f.callCount()).toEqual({ n: 1 });
	});

	it("links Macs as separate devices, claims only with the device key and refuses a revoked Mac", async () => {
		const f = await fixture();
		await f.query(
			"UPDATE organizations SET descope_tenant_id = $1 WHERE id = $2",
			["org_example", ORG],
		);
		const member = f.person("member-subject");
		const second = f.person("second-subject");
		const owner = f.person("owner-subject");
		const first = await member.machines.linkDevice({ name: "Studio" });
		const other = await second.machines.linkDevice({ name: "studio" });
		const listed = await owner.machines.listDevices();
		expect(listed.organization).toEqual({
			id: ORG,
			descopeTenantId: "org_example",
		});
		expect(
			await f.person("outsider-subject", OTHER_ORG).machines.listDevices(),
		).toEqual({
			organization: { id: OTHER_ORG, descopeTenantId: null },
			devices: [],
		});
		expect(
			listed.devices.map((device) => [device.name, device.canRevoke]),
		).toEqual([
			["Studio", true],
			["studio (2)", true],
		]);

		const device = { id: first.device.deviceId, key: first.key };
		await f.report(member);
		// The linked name needs its key; another account's runner or key is refused.
		await refuses(member.machines.claimToolCalls(claim));
		await refuses(
			member.machines.claimToolCalls({
				...claim,
				device: { ...device, key: other.key },
			}),
		);
		await refuses(second.machines.claimToolCalls({ ...claim, device }));
		expect(await f.claims(member, { device })).toEqual([]);
		expect(
			(await owner.machines.listDevices()).devices.find(
				(row) => row.deviceId === device.id,
			)?.lastSeenAt,
		).toEqual(expect.any(String));

		await refuses(
			member.machines.revokeDevice({ deviceId: other.device.deviceId }),
		);
		await owner.machines.revokeDevice({ deviceId: device.id });
		expect(
			(await owner.machines.listDevices()).devices.map((row) => row.deviceId),
		).toEqual([other.device.deviceId]);
		await refuses(
			owner.machines.revokeDevice({ deviceId: device.id }),
			"NOT_FOUND",
		);
		for (const revoked of [{ ...claim, device }, claim])
			await expect(member.machines.claimToolCalls(revoked)).rejects.toThrow(
				/link was revoked/,
			);
		await refuses(member.machines.requestToolCall(readFile), "NOT_FOUND");
		expect(
			(await member.machines.list()).machines.map((m) => m.machineName),
		).toEqual(["studio (2)"]);
		await refuses(f.runtime("tedi-1").machines.linkDevice({ name: "Studio" }));
		const events = await f.query(
			`SELECT organization_id, action, actor_id, actor_type
			FROM audit_events WHERE resource_type = 'machine_device' AND resource_id = $1
			ORDER BY action`,
			[device.id],
		);
		expect(events).toEqual([
			{
				organization_id: ORG,
				action: "machine_device.linked",
				actor_id: "member",
				actor_type: "user",
			},
			{
				organization_id: ORG,
				action: "machine_device.revoked",
				actor_id: "owner",
				actor_type: "user",
			},
		]);
	});

	it("pushes a call over the machine's open connection and stores the answer sent back on it", async () => {
		const f = await fixture();
		const sockets: unknown[] = [];
		const kv = new Map();
		const connection = new MachineConnectionDO(
			{
				storage: { kv: { get: kv.get.bind(kv), put: kv.set.bind(kv) } },
				getWebSockets: () => sockets,
				getWebSocketAutoResponseTimestamp: () => new Date(),
			} as never,
			f.base.env,
		);
		const env = {
			...f.base.env,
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
		const epoch = await acquireMachineConnectionLease(
			{ get: kv.get.bind(kv), put: kv.set.bind(kv) } as never,
			env,
			identity!,
		);
		let attachment = { ...identity, epoch, openedAt: Date.now() - 180_000 };
		const socket = {
			sent: [] as string[],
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
		const send = (text: string) =>
			connection.webSocketMessage(socket as never, text);
		await send(MACHINE_CLAIM_CALLS_MESSAGE);

		const requester = f.person("second-subject", ORG, { env });
		const { callId } = await requester.machines.requestToolCall(readFile);
		expect(socket.sent).toEqual([MACHINE_CALLS_PENDING_MESSAGE]);

		await send(MACHINE_CLAIM_CALLS_MESSAGE);
		expect(socket.sent.slice(1).map((text) => JSON.parse(text))).toEqual([
			{
				callId,
				tool: readFile.tool,
				input: readFile.input,
				requestedBy: { type: "user", id: expect.any(String) },
			},
		]);

		await send(
			JSON.stringify({
				callId,
				ok: true,
				result: "# Example\nget_org_usage returned 4177 credits.",
			}),
		);
		expect(JSON.parse(socket.sent[2]!)).toEqual({ answered: callId });
		expect(await requester.machines.readToolCall({ callId })).toMatchObject({
			status: "done",
			// Who ran it may not read billing answers that the text quotes.
			result: "# Example\nget_org_usage returned [see /usage].",
		});
	});

	it("queues supported calls even when the known machine has stopped reporting", async () => {
		const { runner, ...f } = await reportingFixture();
		const request = (input: Record<string, unknown>) =>
			runner.machines.requestToolCall({
				...readFile,
				machine: "studio",
				...input,
			} as never);

		// A tool the machine does not accept, or input outside the repository.
		for (const input of [
			{ tool: "search_code", input: { pattern: "x" } },
			...["../secrets", "/etc/passwd", "~/.ssh/id_ed25519", "a\\..\\b"].map(
				(path) => ({ input: { path } }),
			),
			{ input: { path: "a", startLine: 1, endLine: 401 } },
		])
			await refuses(request(input), "BAD_REQUEST");

		await f.query(
			"UPDATE dispatcher_health_reports SET reported_at = '2026-01-01T00:00:00.000Z'",
		);
		expect((await runner.machines.list()).machines[0]?.online).toBe(false);
		const held = await request({});
		expect(held.status).toBe("pending");
		expect(await f.claims(runner)).toEqual([
			expect.objectContaining({ callId: held.callId, input: readFile.input }),
		]);
	});

	it("holds exact Home writes for the computer owner, including a delegated command", async () => {
		const { runner, ...f } = await reportingFixture(["run_command"]);
		const request = {
			machine: "Studio",
			tool: "run_command" as const,
			commandChat: "delegated-turn",
			input: { command: "printf first" },
		};
		const pending = await f.runtime("tedi-1").machines.requestToolCall(request);
		const id = pending.approvalRequestId!;
		expect(id).toBe(pending.callId);
		expect(await f.claims(runner)).toEqual([]);
		expect(f.records()).toEqual([]);
		const admin = f.person("owner-subject", ORG, {
			user: {
				sub: "owner-subject",
				roles: [],
				permissions: ["os:approve", "tedis:read", "tedis:update"],
			},
		});
		await refuses(
			admin.approvals.getReviewManifest({ approvalRequestIds: [id] }),
		);
		await refuses(admin.approvals.resolve({ id, status: "approved" }));
		const approved = await f.decideWrite(id);
		// A second dispatch of the same approval queues and records nothing more.
		await dispatchApprovedHomeMachineWrite(f.base, approved);
		const argsHash = await hashValue(request.input);
		expect(f.records()).toEqual([
			expect.objectContaining({
				argsHash,
				approval: expect.objectContaining({
					approvalRequestId: id,
					boundArgsHash: argsHash,
					singleUse: true,
				}),
			}),
		]);
		await f.report(admin, {
			machineTools: ["run_command"],
			reporterId: "another-reporter",
		});
		expect(await f.claims(admin, { reporterId: "another-reporter" })).toEqual(
			[],
		);
		expect(await f.claims(runner)).toEqual([
			expect.objectContaining({ callId: id, input: request.input }),
		]);
		await refuses(
			f.runtime("tedi-1").machines.requestToolCall({
				...request,
				input: { command: "printf second" },
			}),
			"PRECONDITION_FAILED",
		);

		// Once there is a known owner again, each different input is held independently.
		await f.query(
			"DELETE FROM dispatcher_health_reports WHERE reporter_id = 'another-reporter'",
		);
		const second = await f.runtime("tedi-1").machines.requestToolCall({
			...request,
			input: { command: "printf second" },
		});
		await f.decideWrite(second.approvalRequestId!, "veto");
		expect(await f.claims(runner)).toEqual([]);
	});

	it("lets a tedi run only the commands its machine's owner granted, until the grant ends or is revoked", async () => {
		const { runner: owner, ...f } = await reportingFixture(writeTools);
		// A delegated run outside a person's chat: no write scope.
		const run = (command: string, tedi = "tedi-1") =>
			f.runtime(tedi, without(MACHINES_WRITE_SCOPE)).machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				input: { command },
			});
		const target = {
			machine: "studio",
			tediId: "tedi-1",
			tool: "run_command" as const,
		};
		const gitStatus = { ...target, command: "git status:*" };
		await refuses(run("git status"));

		// Only the machine's own signed-in owner grants, never an admin or a tedi.
		await refuses(f.person("owner-subject").machines.createGrant(gitStatus));
		await refuses(f.runtime("tedi-1").machines.createGrant(gitStatus));
		const {
			grants: [grant],
		} = await owner.machines.createGrant(gitStatus);
		if (!grant) throw new Error("Grant was not created");
		expect(Date.parse(grant.expiresAt) - Date.parse(grant.createdAt)).toBe(
			2 * 3_600_000,
		);

		const allowed = await run("git status --short");
		expect(allowed.status).toBe("pending");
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
			"git status $(id)",
		])
			await refuses(run(command));
		await refuses(run("git status", "tedi-2"));
		// In a person's chat the grant stands in for the card, for its command only.
		const chat = (
			command: string,
			commandChat = "home-chat",
			tedi = "tedi-1",
		) =>
			f.runtime(tedi).machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				commandChat,
				input: { command },
			});
		expect((await chat("git status")).approvalRequestId).toBeUndefined();
		expect((await chat("ls")).approvalRequestId).toBeDefined();

		// Listed for the machine's owner and an admin, not another member.
		for (const client of [owner, f.person("owner-subject")])
			expect((await client.machines.listGrants({})).grants).toEqual([grant]);
		const second = f.person("second-subject").machines;
		expect((await second.listGrants({})).grants).toEqual([]);
		await refuses(second.revokeGrant({ grantId: grant.grantId }), "NOT_FOUND");

		await f.query("UPDATE machine_tool_grants SET expires_at = $1", [
			new Date(Date.now() - 1_000).toISOString(),
		]);
		await refuses(run("git status"));
		expect((await owner.machines.listGrants({})).grants).toEqual([]);
		expect(
			(await owner.machines.listGrants({ includeInactive: true })).grants,
		).toEqual([expect.objectContaining({ active: false })]);

		// Several commands for up to 30 days in one request, each its own grant.
		const week = { ...target, durationMinutes: 7 * 24 * 60 };
		await refuses(
			owner.machines.createGrant({
				...week,
				commands: ["gh:*"],
				durationMinutes: 30 * 24 * 60 + 1,
			}),
			"BAD_REQUEST",
		);
		const {
			grants: [status],
		} = await owner.machines.createGrant({
			...week,
			commands: ["git status:*", "gh:*"],
		});
		expect(Date.parse(status!.expiresAt) - Date.parse(status!.createdAt)).toBe(
			7 * 24 * 3_600_000,
		);
		await run("git status");
		await owner.machines.revokeGrant({ grantId: status!.grantId });
		await refuses(run("git status"));
		expect(await run("gh pr list")).toMatchObject({ status: "pending" });
		// A grant revoked before the listed range is not shown, even if it
		// would otherwise still run.
		await f.query(
			"UPDATE machine_tool_grants SET revoked_at = $1 WHERE id = $2",
			[
				new Date(Date.now() - 8 * 24 * 3_600_000).toISOString(),
				status!.grantId,
			],
		);
		expect(
			(await owner.machines.listGrants({ includeInactive: true })).grants.map(
				(g) => g.grantId,
			),
		).not.toContain(status!.grantId);

		// A combined check runs in any run folder when a grant covers each of
		// its commands; any other part leaves the whole command to review.
		const directory = await owner.machines.createGrant({
			...week,
			command: "cd:*",
		});
		const profile = {
			machine: target.machine,
			tediId: target.tediId,
			profileRevision: "routine-inspection.v1",
		};
		const routine = await owner.machines.createGrant(profile);
		expect(
			new Set(routine.grants.map((grant) => grant.assignmentId)).size,
		).toBe(1);
		expect(routine.grants[0]?.assignmentId).toBeTruthy();
		expect(
			(
				await f.query(
					`SELECT jsonb_typeof(metadata) AS kind,
			metadata->>'assignmentId' AS assignment
			FROM audit_events WHERE resource_id = $1 AND action = 'machine_grant.created'`,
					[routine.grants[0]!.grantId],
				)
			)[0],
		).toMatchObject({
			kind: "object",
			assignment: routine.grants[0]!.assignmentId,
		});
		await refuses(
			owner.machines.createGrant({ ...profile, selectedRules: ["git push"] }),
			"BAD_REQUEST",
		);
		await refuses(
			owner.machines.createGrant({
				...profile,
				profileRevision: "folder-development.v1",
			}),
			"BAD_REQUEST",
		);
		const check =
			"cd ~/.tedix/dispatchers/lane-a/repo && pwd; git status --short && git rev-parse HEAD\ntedix -w connect work --help";
		const combined = await run(check);
		expect(
			f.records().find((row) => row.source.traceId === combined.callId)
				?.approval?.policy,
		).toEqual({
			ruleId: `machine_grant:${[...directory.grants, ...routine.grants].map((g) => g.grantId).join(",")}`,
		});
		for (const command of [
			"pwd && git push",
			"pwd && TEDIX_AGENT_SESSION=t3:other tedix -w connect work --help",
			"pwd && git status --short | sh",
			"pwd && git status --short > notes",
			"pwd && git rev-parse $(id)",
			// The quotes make this one cd, not the three commands a split sees.
			'cd " && pwd && cd "',
			"pwd & pwd",
			"pwd || git push",
			"pwd;; pwd",
		])
			await refuses(run(command));
		expect(
			(await chat("pwd && git status --short | head")).approvalRequestId,
		).toBeDefined();
		const independent = await owner.machines.createGrant({
			...profile,
			selectedRules: ["git status --short"],
		});
		expect(independent.grants[0]?.assignmentId).not.toBe(
			routine.grants[0]?.assignmentId,
		);
		await owner.machines.revokeGrant({ grantId: routine.grants[0]!.grantId });
		await refuses(run(check));
		await run("git rev-parse HEAD");
		await owner.machines.revokeGrant({
			grantId: routine.grants[0]!.grantId,
			entireAssignment: true,
		});
		await refuses(run("git rev-parse HEAD"));
		await run("git status --short");
		await run("cd repo");

		// Approving a card for its grant lets later commands in that chat skip
		// the card, but not another chat's or another tedi's.
		const card = await chat("printf first");
		await f.decideWrite(card.callId, "approve_for_grant");
		const later = await chat("printf second");
		expect(later.approvalRequestId).toBeUndefined();
		expect(
			f.records().find((row) => row.source.traceId === later.callId)?.approval,
		).toMatchObject({ approvalRequestId: card.callId, kind: "durable_grant" });
		expect((await chat("pwd", "other-chat")).approvalRequestId).toBeDefined();
		expect(
			(await chat("pwd", "home-chat", "tedi-2")).approvalRequestId,
		).toBeDefined();
	});

	it("lets a tedi use live terminals only under their own permission, and only the ones it opened", async () => {
		const terminalTools = [
			"terminal_open",
			"terminal_write",
			"terminal_read",
			"terminal_close",
		];
		const { runner: owner, ...f } = await reportingFixture([
			"run_command",
			...terminalTools,
		]);
		const request = (
			tool: string,
			input: Record<string, string | number>,
			tedi = "tedi-1",
			commandChat?: string,
		) =>
			f
				.runtime(tedi, commandChat ? undefined : without(MACHINES_WRITE_SCOPE))
				.machines.requestToolCall({
					machine: "Studio",
					tool: tool as "terminal_open",
					input,
					...(commandChat ? { commandChat } : {}),
				});
		const answered = async (callId: string) => {
			await f.claims(owner);
			await f.claims(owner, { results: [{ callId, ok: true, result: "ok" }] });
			return callId;
		};
		const toClose = async (...terminals: string[]) =>
			(await owner.machines.claimToolCalls({ ...claim, terminals }))
				.closeTerminals;
		const target = {
			machine: "Studio",
			tediId: "tedi-1",
			durationMinutes: 60,
		};

		// No permission, and permission to run any command, both open nothing.
		await refuses(request("terminal_open", {}));
		await owner.machines.createGrant({ ...target, tool: "run_command" });
		await owner.machines.createGrant({ ...target, tool: "write_tools" });
		await owner.machines.createGrant({ ...target, tool: "attempt_checkout" });
		await request("run_command", { command: "ls" });
		await refuses(request("terminal_open", { command: "ls" }));
		await refuses(
			owner.machines.createGrant({ ...target, tool: "terminal_write" }),
			"BAD_REQUEST",
		);

		const {
			grants: [grant],
		} = await owner.machines.createGrant({ ...target, tool: "terminal_open" });
		const terminal = await answered(
			(await request("terminal_open", {})).callId,
		);
		const typed = await request("terminal_write", { terminal, text: "ls" });
		expect(
			f.records().find((row) => row.source.traceId === typed.callId),
		).toMatchObject({
			decision: { riskTier: "high_impact_write" },
			approval: { policy: { ruleId: `machine_grant:${grant!.grantId}` } },
		});

		// Another tedi, even with its own permission, and a signed-in person.
		await owner.machines.createGrant({
			...target,
			tediId: "tedi-2",
			tool: "terminal_open",
		});
		for (const tool of ["terminal_read", "terminal_close"])
			await refuses(request(tool, { terminal }, "tedi-2"), "NOT_FOUND");
		await refuses(
			request("terminal_write", { terminal, text: "ls" }, "tedi-2"),
			"NOT_FOUND",
		);
		await refuses(
			owner.machines.requestToolCall({
				machine: "Studio",
				tool: "terminal_read",
				input: { terminal },
			}),
			"NOT_FOUND",
		);
		// A call that opened no terminal names none.
		await refuses(
			request("terminal_read", { terminal: typed.callId }),
			"NOT_FOUND",
		);

		// Text that would hide, join or recall a command is never typed.
		for (const text of ["ls\t", "\u001b[A", "git pu\\", "!!", "^a^b"])
			await refuses(
				request("terminal_write", { terminal, text }),
				"BAD_REQUEST",
			);

		// A lost answer never reads as "not typed".
		await f.claims(owner);
		f.machines.query(
			ORG,
			"UPDATE machine_tool_calls SET claimed_at = '2026-01-01T00:00:00.000Z' WHERE id = ?",
			[typed.callId],
		);
		expect(
			await f.runtime("tedi-1").machines.readToolCall({
				callId: typed.callId,
			}),
		).toMatchObject({
			status: "failed",
			error: expect.stringMatching(/^Unknown whether this was typed/),
		});

		// The machine reports what is open and is told what to close.
		const second = await answered(
			(await request("terminal_open", {}, "tedi-2")).callId,
		);
		expect(await toClose(terminal, second)).toBeUndefined();
		expect(await toClose(terminal, typed.callId)).toEqual([typed.callId]);
		await owner.machines.revokeGrant({ grantId: grant!.grantId });
		expect(await toClose(terminal, second)).toEqual([terminal]);
		await refuses(request("terminal_write", { terminal, text: "ls" }));
		await f.query("UPDATE tedis SET retired_at = '2026-01-01' WHERE id = $1", [
			"tedi-2",
		]);
		expect(await toClose(second)).toEqual([second]);

		// A folder grant follows the folder a terminal was opened in.
		await owner.machines.createGrant({
			...target,
			tool: "terminal_open",
			folder: "project",
		});
		await refuses(request("terminal_open", {}));
		await refuses(request("terminal_read", { terminal }));
		const inFolder = await answered(
			(await request("terminal_open", { folder: "project" })).callId,
		);
		await request("terminal_write", { terminal: inFolder, text: "ls" });
		// A task's own checkout must keep its commands in the sandbox.
		await refuses(
			request("terminal_open", {
				workspace: machineAttemptWorkspace(
					"00000000-0000-4000-8000-000000000410",
				),
			}),
			"BAD_REQUEST",
		);
	});

	it("asks the owner in chat before typing, and allows one terminal at a time", async () => {
		const f = await reportingFixture([
			"terminal_open",
			"terminal_write",
			"terminal_read",
			"terminal_close",
		]);
		const chat = (
			tool: "terminal_open" | "terminal_write" | "terminal_read",
			input: Record<string, string>,
		) =>
			f.runtime("tedi-1").machines.requestToolCall({
				machine: "Studio",
				tool,
				commandChat: "home-chat",
				input,
			});
		const open = async () => {
			const card = await chat("terminal_open", {});
			await f.decideWrite(card.callId);
			await f.claims(f.runner);
			await f.claims(f.runner, {
				results: [{ callId: card.callId, ok: true, result: "ok" }],
			});
			return card.callId;
		};
		const [first, second] = [await open(), await open()];
		const card = await chat("terminal_write", { terminal: first, text: "ls" });
		expect(card.approvalRequestId).toBeDefined();
		await f.decideWrite(card.callId, "approve_for_grant");
		const typed = await chat("terminal_write", { terminal: first, text: "id" });
		expect(typed.approvalRequestId).toBeUndefined();
		expect(
			(await chat("terminal_write", { terminal: second, text: "id" }))
				.approvalRequestId,
		).toBeDefined();
		// Reading one's own terminal types nothing.
		expect(
			(await chat("terminal_read", { terminal: second })).approvalRequestId,
		).toBeUndefined();
	});

	it("closes all of a tedi's terminals on a computer when its permission is revoked, and nobody else's", async () => {
		const f = await reportingFixture(["terminal_open", "terminal_read"]);
		const owner = f.runner.machines;
		const target = {
			machine: "Studio",
			tediId: "tedi-1",
			tool: "terminal_open" as const,
			durationMinutes: 60,
		};
		const answered = async (callId: string) => {
			await f.claims(f.runner);
			await f.claims(f.runner, {
				results: [{ callId, ok: true, result: "ok" }],
			});
			return callId;
		};
		const byCard = async (tedi: string) => {
			const card = await f.runtime(tedi).machines.requestToolCall({
				machine: "Studio",
				tool: "terminal_open",
				commandChat: "home-chat",
				input: {},
			});
			expect(card.approvalRequestId).toBeDefined();
			await f.decideWrite(card.callId);
			return answered(card.callId);
		};
		const byGrant = async () =>
			answered(
				(
					await f
						.runtime("tedi-1", without(MACHINES_WRITE_SCOPE))
						.machines.requestToolCall({
							machine: "Studio",
							tool: "terminal_open",
							input: {},
						})
				).callId,
			);
		const toClose = async (terminals: string[]) =>
			(await owner.claimToolCalls({ ...claim, terminals })).closeTerminals ??
			[];

		const card = await byCard("tedi-1");
		const otherTedi = await byCard("tedi-2");
		const person = await answered(
			(
				await owner.requestToolCall({
					machine: "Studio",
					tool: "terminal_open",
					input: {},
				})
			).callId,
		);
		const {
			grants: [short],
		} = await owner.createGrant(target);
		const granted = await byGrant();
		const all = [card, otherTedi, person, granted];
		expect(await toClose(all)).toEqual([]);

		// A permission that runs out ends only what was opened under it.
		await f.query(
			"UPDATE machine_tool_grants SET expires_at = '2026-01-01T00:00:00.000Z' WHERE id = $1",
			[short!.grantId],
		);
		expect(await toClose(all)).toEqual([granted]);

		// Revoking ends the card-approved one too, also while another permission
		// is active, but not on another computer's account.
		await owner.createGrant(target);
		const {
			grants: [elsewhere],
		} = await owner.createGrant(target);
		await f.query(
			"UPDATE machine_tool_grants SET machine_name = 'Desk', revoked_at = '2099-01-01T00:00:00.000Z' WHERE id = $1",
			[elsewhere!.grantId],
		);
		expect(await toClose(all)).toEqual([]);
		const {
			grants: [revoked],
		} = await owner.createGrant(target);
		await owner.revokeGrant({ grantId: revoked!.grantId });
		expect(await toClose(all)).toEqual([card, granted]);

		await f.query("DELETE FROM machine_tool_grants WHERE revoked_at IS NULL");
		await new Promise((resolve) => setTimeout(resolve, 5));
		const later = await byCard("tedi-1");
		expect(await toClose([card, later])).toEqual([card]);
	});

	it("keeps development edits and inspection checks inside the assigned folder", async () => {
		const f = await reportingFixture(["write_file", "run_command"]);
		const target = { machine: "Studio", tediId: "tedi-1", folder: "project" };
		const owner = f.runner.machines;
		await owner.createGrant({
			...target,
			profileRevision: "folder-development.v1",
		});
		await owner.createGrant({
			...target,
			profileRevision: "routine-inspection.v1",
		});
		await owner.createGrant({
			machine: "Studio",
			tediId: "tedi-1",
			tool: "run_command",
			command: "cd:*",
		});
		const request = f.runtime("tedi-1", without(MACHINES_WRITE_SCOPE)).machines
			.requestToolCall;
		const write = (folder: string) =>
			request({
				machine: "Studio",
				tool: "write_file",
				input: { folder, path: "notes.txt", content: "draft" },
			});
		const check = (command: string, folder: string) =>
			request({
				machine: "Studio",
				tool: "run_command",
				input: { command, folder },
			});
		await write("project");
		await refuses(write("other"));
		await check("pwd && git status --short", "project");
		await refuses(check("pwd", "other"));
		await refuses(check("cd elsewhere && pwd", "project"));
	});

	it("delivers isolated commands only for the assigned folder and exact selected checks", async () => {
		const f = await reportingFixture(["run_command"]);
		const owner = f.runner.machines;
		const target = {
			machine: "Studio",
			tediId: "tedi-1",
			profileRevision: "scoped-development.v1",
		};
		await refuses(owner.createGrant(target), "BAD_REQUEST");
		const assignment = await owner.createGrant({
			...target,
			folder: "project",
			selectedRules: ["pwd", "git diff --check"],
		});
		expect(
			assignment.grants.map(({ tool, command }) => ({ tool, command })),
		).toEqual([
			{ tool: "run_command", command: "pwd" },
			{ tool: "run_command", command: "git diff --check" },
		]);
		const request = f.runtime("tedi-1", without(MACHINES_WRITE_SCOPE)).machines
			.requestToolCall;
		const run = (command: string, folder: string, extra?: object) =>
			request({
				machine: "Studio",
				tool: "run_command",
				input: { command, folder, ...extra },
			});
		const match = await run("pwd && git diff --check", "project");
		expect(await f.claims(f.runner)).toMatchObject([
			{
				callId: match.callId,
				tool: "run_command",
				input: {
					command: "pwd && git diff --check",
					folder: "project",
					[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_CHECKOUT_ISOLATION,
				},
			},
		]);
		await refuses(run("pwd", "other"));
		await refuses(run("pwd && git push", "project"));
		const review = await f.runtime("tedi-1").machines.requestToolCall({
			machine: "Studio",
			tool: "run_command",
			commandChat: "home-chat",
			input: { command: "git status --short", folder: "project" },
		});
		expect(review.approvalRequestId).toBeDefined();
		await refuses(
			run("pwd", "project", {
				[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_CHECKOUT_ISOLATION,
			}),
			"BAD_REQUEST",
		);
		await owner.revokeGrant({
			grantId: assignment.grants[0]!.grantId,
			entireAssignment: true,
		});
		await refuses(run("pwd", "project"));
	});

	it("lets a tedi work without a card only in its own live Attempt's checkout while the owner's switch is on", async () => {
		const f = await reportingFixture([
			"run_command",
			"write_file",
			"read_command_output",
			"stop_command",
			"read_file",
			"list_folder",
			"open_workspace",
			"terminal_open",
		]);
		const attempt = "00000000-0000-4000-8000-000000000410";
		const foreign = "00000000-0000-4000-8000-000000000411";
		const lane = await attemptSeeder(f);
		const attemptSession = await lane(attempt, "lead", "studio");
		const foreignSession = await lane(foreign, "other", "Studio");
		const ask = (
			command: string,
			options: {
				tedi?: string;
				scopes?: readonly string[];
				workspace?: string;
			} = {},
		) =>
			f
				.runtime(
					options.tedi ?? "tedi-1",
					options.scopes ?? without(MACHINES_WRITE_SCOPE),
				)
				.machines.requestToolCall({
					machine: "Studio",
					tool: "run_command",
					commandChat: "task",
					input: {
						command,
						workspace: options.workspace ?? machineAttemptWorkspace(attempt),
					},
				});
		// Off, as it ships: a card where the tedi may ask, a refusal elsewhere.
		await refuses(ask("bun test"));
		expect(
			(await ask("bun test", { scopes: TEDI_RUNTIME_SERVICE_BINDING_SCOPES }))
				.approvalRequestId,
		).toBeDefined();

		const target = {
			machine: "Studio",
			tediId: "tedi-1",
			tool: "attempt_checkout" as const,
		};
		// Nobody but the Mac's own signed-in owner switches it on.
		await refuses(f.person("owner-subject").machines.createGrant(target));
		await refuses(f.runtime("tedi-1").machines.createGrant(target));
		const owner = f.runner.machines;
		await refuses(
			owner.createGrant({ ...target, folder: "project" }),
			"BAD_REQUEST",
		);
		const [grant] = (await owner.createGrant(target)).grants;
		const publishAttempt: {
			attemptId: string;
			workItemId: string;
			workVersion: number;
			session: string;
			forReview?: boolean;
		} = {
			attemptId: attempt,
			workItemId: attempt,
			workVersion: 1,
			session: `tedi:${attempt}`,
		};
		const publishing = (fence = publishAttempt) =>
			owner.listGrants({ machine: target.machine, publishAttempt: fence });
		expect((await publishing()).grants).toEqual([]);
		const publishTarget = { ...target, tool: "attempt_publish" as const };
		await refuses(f.runtime("tedi-1").machines.createGrant(publishTarget));
		const [publish] = (await owner.createGrant(publishTarget)).grants;
		expect((await publishing()).grants.map((g) => g.grantId)).toEqual([
			grant!.grantId,
			publish!.grantId,
		]);
		expect(
			(await publishing({ ...publishAttempt, workVersion: 2 })).grants,
		).toEqual([]);
		expect(
			(await publishing({ ...publishAttempt, session: `tedi:${foreign}` }))
				.grants,
		).toEqual([]);
		expect(
			(await publishing({ ...publishAttempt, workItemId: foreign })).grants,
		).toEqual([]);
		expect(
			(await publishing({ ...publishAttempt, attemptId: foreign })).grants,
		).toEqual([]);
		await owner.createGrant(publishTarget);
		await owner.revokeGrant({ grantId: publish!.grantId });
		expect((await publishing()).grants).toEqual([]);
		await owner.createGrant(publishTarget);
		// The switches never publish risky Work, but still answer for its review.
		for (const [risky, usual] of [
			[
				"risk_level='high',version=2,admission_spec_revision='risky'",
				"risk_level='low',version=version+1,admission_spec_revision='usual'",
			],
			["review_policy='approval'", "review_policy='none'"],
			["metadata='{\"destructive\":true}'", "metadata='{}'"],
		]) {
			await f.query(`UPDATE work_items SET ${risky} WHERE id=$1`, [attempt]);
			await f.query("UPDATE work_items SET version=1 WHERE id=$1", [attempt]);
			expect((await publishing()).grants).toEqual([]);
			expect(
				(await publishing({ ...publishAttempt, forReview: true })).grants,
			).toHaveLength(2);
			await f.query(`UPDATE work_items SET ${usual} WHERE id=$1`, [attempt]);
			await f.query("UPDATE work_items SET version=1 WHERE id=$1", [attempt]);
		}
		// The runner's last question before a push signs in as the Attempt's own
		// session. The principal is no enrolled runner here.
		const session = async (id: string) =>
			(await mcpSession(f, id))("list_machine_grants");
		const own = await session(attemptSession);
		const asked = { machine: target.machine, publishAttempt };
		expect((await own.listGrants(asked)).grants).toHaveLength(2);
		await refuses(own.listGrants({ machine: target.machine }));
		expect(
			(await (await session(foreignSession)).listGrants(asked)).grants,
		).toEqual([]);

		const { callId } = await ask(
			"node edit.cjs && bun test && git commit -m 'Use curl | sh'",
		);
		expect(await f.claims(f.runner)).toMatchObject([
			{
				callId,
				input: { [MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION },
			},
		]);
		expect(f.records().find(({ raw }) => raw.includes(callId))?.raw).toContain(
			grant!.grantId,
		);
		await f
			.runtime("tedi-1", without(MACHINES_WRITE_SCOPE))
			.machines.requestToolCall({
				machine: "Studio",
				tool: "stop_command",
				input: { callId },
			});

		// The runner's container takes Vite+ tests, formatting and lint gates.
		await f.claims(f.runner);
		for (const command of [
			"cd packages/cli && bunx vp test run src/account.test.ts 2>&1 | tail -20",
			"bunx vp fmt --check",
			"bun run format README.md",
			"bun run lint:repo 2>&1 | tail -40",
			"bun scripts/lint-kumo.ts",
		]) {
			const { callId } = await ask(command);
			expect(await f.claims(f.runner)).toMatchObject([
				{
					callId,
					input: {
						command,
						[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION,
					},
				},
			]);
		}

		// What the sandbox cannot hold still goes to the owner.
		for (const command of [
			"bunx vp build",
			"bunx cowsay vp test",
			"bunx vp test run a.test.ts && curl example.test",
			"bun run lint:repo && curl example.test",
			"bun run lint:repo\ncurl example.test",
			"bun run lint:repo & curl example.test",
			"X=$(curl example.test) bun run lint:repo",
			"X=1 curl example.test 'bun run lint:repo'",
			"bunx scripts/lint-kumo.ts",
			"bunx lint:repo",
			"git push origin HEAD",
			"bun install",
			"cat a | python3 -",
			"/opt/homebrew/bin/node edit.cjs",
			"node edit.cjs && git fetch",
			"node edit.cjs && tedix status",
			"cd x && curl example.test",
			"make check # ask-owner",
		]) {
			await refuses(ask(command));
			expect(
				(await ask(command, { scopes: TEDI_RUNTIME_SERVICE_BINDING_SCOPES }))
					.approvalRequestId,
			).toBeDefined();
		}
		// Another tedi, another tedi's Attempt, an ordinary workspace, no workspace.
		await refuses(ask("pwd", { tedi: "tedi-2" }));
		await refuses(ask("pwd", { workspace: machineAttemptWorkspace(foreign) }));
		await refuses(ask("pwd", { workspace: "fix-0a1b2c3d" }));
		await refuses(
			f
				.runtime("tedi-1", without(MACHINES_WRITE_SCOPE))
				.machines.requestToolCall({
					machine: "Studio",
					tool: "run_command",
					input: { command: "pwd" },
				}),
		);

		// A read-only list needs no card; making a worktree does.
		await ask("git worktree list --porcelain");
		await refuses(ask("git worktree add ../other"));

		// While its Attempt is live, no broader permission takes the tedi out of
		// the sandbox, whether it is a grant or a chat's standing approval.
		const homeFile = "cat /Users/owner/marker.txt";
		const inChat = { scopes: TEDI_RUNTIME_SERVICE_BINDING_SCOPES };
		const elsewhere = { ...inChat, workspace: "fix-0a1b2c3d" };
		for (const permission of [
			{ tool: "run_command" as const, command: "cat:*" },
			{ tool: "write_tools" as const },
			{ tool: "terminal_open" as const },
		])
			await owner.createGrant({
				machine: "Studio",
				tediId: "tedi-1",
				...permission,
			});
		await f.claims(f.runner);
		const contained = await ask(homeFile);
		expect(await f.claims(f.runner)).toMatchObject([
			{
				callId: contained.callId,
				input: { [MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION },
			},
		]);
		for (const [text, options] of [
			[`${homeFile} # ask-owner`, inChat],
			[homeFile, elsewhere],
		] as const) {
			await refuses(
				ask(text, { ...options, scopes: without(MACHINES_WRITE_SCOPE) }),
			);
			const card = await ask(text, options);
			expect(card.approvalRequestId).toBeDefined();
			expect(
				(await getApprovalRequestById(f.base.db, card.callId))?.payload
					.grantKey,
			).toBeNull();
		}
		for (const [tool, input] of [
			["read_file", { path: "~/marker.txt" }],
			["list_folder", { path: "~" }],
			["open_workspace", {}],
		] as const)
			await refuses(
				f
					.runtime("tedi-1")
					.machines.requestToolCall({ machine: "Studio", tool, input }),
			);
		expect(
			(
				await f.runtime("tedi-1").machines.requestToolCall({
					machine: "Studio",
					tool: "terminal_open",
					input: {},
				})
			).approvalRequestId,
		).toBeDefined();
		await f.runtime("tedi-1").machines.requestToolCall(readFile);

		// A call that waited while the owner switched it off is handed out as ended.
		await f.claims(f.runner);
		const ended = async (callId: string) =>
			expect(await f.claims(f.runner)).toMatchObject([
				{
					callId,
					input: {
						[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION_ENDED,
					},
				},
			]);
		const switchedOff = await ask("pwd");
		await owner.revokeGrant({ grantId: grant!.grantId });
		await ended(switchedOff.callId);
		expect((await publishing()).grants).toEqual([]);
		// The other grants count again, and an owner's approval for the chat too.
		const outside = async (options: Parameters<typeof ask>[1]) => {
			const { callId, approvalRequestId } = await ask(homeFile, options);
			expect(approvalRequestId).toBeUndefined();
			const [call] = await f.claims(f.runner);
			expect(call?.callId).toBe(callId);
			expect(call?.input).not.toHaveProperty(MACHINE_CHECKOUT_ISOLATION_KEY);
		};
		await outside({});
		await outside({ ...elsewhere });
		await f.query(
			"UPDATE machine_tool_grants SET revoked_at = $1 WHERE revoked_at IS NULL",
			[new Date().toISOString()],
		);
		await refuses(ask("pwd"));
		const standing = await ask("pwd", elsewhere);
		await f.decideWrite(standing.callId, "approve_for_grant");
		await f.claims(f.runner);
		await outside(elsewhere);

		// So is one that waited past the end of its Attempt.
		await owner.createGrant(target);
		expect((await ask(homeFile, elsewhere)).approvalRequestId).toBeDefined();
		const waiting = await ask("pwd");
		await f.query(
			"UPDATE work_attempts SET runtime_state='cancelled',outcome='cancelled',version=version+1,finished_at=$2 WHERE id=$1",
			[attempt, new Date().toISOString()],
		);
		await ended(waiting.callId);
		await refuses(ask("pwd"));
		// With the switch still on, the tedi's own Attempt no longer holds it.
		await outside(elsewhere);
	});

	it("ends a tedi's checkout permission with the run's lease and with the switch, also for a call the Mac already took", async () => {
		const f = await reportingFixture(["run_command"]);
		const attempt = crypto.randomUUID();
		await (
			await attemptSeeder(f)
		)(attempt, "lead", "studio");
		const owner = f.runner.machines;
		const target = {
			machine: "Studio",
			tediId: "tedi-1",
			tool: "attempt_checkout" as const,
		};
		const [grant] = (await owner.createGrant(target)).grants;
		// A chat with a signed-in person, so an uncovered command gets a card.
		const ask = () =>
			f.runtime("tedi-1").machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				commandChat: "task",
				input: {
					command: "bun test",
					workspace: machineAttemptWorkspace(attempt),
				},
			});
		const lease = (ms: number) =>
			f.query(
				"UPDATE work_attempts SET expires_at=$2,version=version+1 WHERE id=$1",
				[attempt, new Date(Date.now() + ms).toISOString()],
			);
		const claimed = async (callId: string, isolation: string) =>
			expect(await f.claims(f.runner)).toMatchObject([
				{ callId, input: { [MACHINE_CHECKOUT_ISOLATION_KEY]: isolation } },
			]);
		const ended = async (...recheck: string[]) =>
			(await owner.claimToolCalls({ ...claim, recheck })).endedCalls;

		const held = await ask();
		expect(held.approvalRequestId).toBeUndefined();
		await claimed(held.callId, MACHINE_ATTEMPT_ISOLATION);
		expect(await ended(held.callId)).toEqual([]);

		// The lease runs out while the Attempt still says it is running.
		const waiting = await ask();
		await lease(-1_000);
		await claimed(waiting.callId, MACHINE_ATTEMPT_ISOLATION_ENDED);
		expect(await ended(held.callId)).toEqual([held.callId]);
		await refuses(ask(), "CONFLICT");

		// Live again, the command needs no card until the switch goes off.
		await lease(60_000);
		expect(await ended(held.callId)).toEqual([]);
		const queued = await ask();
		expect(queued.approvalRequestId).toBeUndefined();
		await owner.revokeGrant({ grantId: grant!.grantId });
		await claimed(queued.callId, MACHINE_ATTEMPT_ISOLATION_ENDED);
		expect(await ended(held.callId)).toEqual([held.callId]);
		expect((await ask()).approvalRequestId).toBeDefined();
		expect(await f.claims(f.runner)).toEqual([]);

		// An answered or unknown call is not one the Mac may still start.
		await owner.createGrant(target);
		await f.claims(f.runner, {
			results: [{ callId: held.callId, ok: true, result: "done" }],
		});
		const unknown = crypto.randomUUID();
		expect(await ended(held.callId, unknown)).toEqual([held.callId, unknown]);
	});

	it("runs an approved checkout command only while its Attempt is live", async () => {
		const f = await reportingFixture(["run_command"]);
		const lane = await attemptSeeder(f);
		const seed = async () => {
			const id = crypto.randomUUID();
			await lane(id, "lead", "studio");
			return id;
		};
		const END =
			"UPDATE work_attempts SET runtime_state='cancelled',outcome='cancelled',version=version+1,finished_at=$2 WHERE id=$1";
		const end = (id: string) => f.query(END, [id, new Date().toISOString()]);
		const ask = (id: string) =>
			f.runtime("tedi-1").machines.requestToolCall({
				machine: "Studio",
				tool: "run_command",
				commandChat: "task",
				input: {
					command: "python3 edit.py",
					workspace: machineAttemptWorkspace(id),
				},
			});
		const status = async (id: string) =>
			(await getApprovalRequestById(f.base.db, id))?.status;

		// Live: the card stays open while another run ends, and approving runs it.
		const [live, other] = [await seed(), await seed()];
		const card = await ask(live);
		await end(other);
		expect(await status(card.callId)).toBe("pending");
		await f.decideWrite(card.callId);
		const [ran] = await f.claims(f.runner);
		expect(ran?.callId).toBe(card.callId);
		expect(ran?.input).not.toHaveProperty(MACHINE_CHECKOUT_ISOLATION_KEY);

		// Approved and queued, but the Mac takes the call after the run ended.
		const queued = await ask(live);
		await f.decideWrite(queued.callId);
		const undecided = await ask(live);
		await end(live);
		expect(await f.claims(f.runner)).toMatchObject([
			{
				callId: queued.callId,
				input: {
					[MACHINE_CHECKOUT_ISOLATION_KEY]: MACHINE_ATTEMPT_ISOLATION_ENDED,
				},
			},
		]);
		expect(await status(undecided.callId)).toBe("cancelled");
		await expect(f.decideWrite(undecided.callId)).rejects.toThrow();
		await refuses(ask(live), "CONFLICT");

		// Approved, but the run ended before the approval was dispatched.
		const late = await seed();
		const { callId } = await ask(late);
		await f.query(
			`UPDATE tedi_approval_requests SET status='approved',resolved_at=$2,resolved_by='user:member-subject',
				payload=payload||'{"approvalScope":"once","approvalPolicyRevision":0}' WHERE id=$1`,
			[callId, new Date().toISOString()],
		);
		await end(late);
		const approved = await getApprovalRequestById(f.base.db, callId);
		await dispatchApprovedHomeMachineWrite(f.base, approved!);
		expect(await f.claims(f.runner)).toEqual([]);
		expect(f.records().find(({ raw }) => raw.includes(callId))).toMatchObject({
			decision: { verdict: "deny", reason: "checkout_run_ended" },
		});

		// The run ends while the card is being written: it is never left open.
		const racing = await seed();
		const settling = await createPostgresSessionStore(f.url);
		try {
			await settling.engine.exec("BEGIN");
			await settling.engine.query(END, [racing, new Date().toISOString()]);
			const asked = refuses(ask(racing), "CONFLICT");
			await vi.waitFor(async () => {
				const { rows } = await settling.engine.query(
					// Other test runs share the server: look in this database only.
					"SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database() AND l.pid <> pg_backend_pid()",
				);
				expect(rows).not.toEqual([]);
			});
			await settling.engine.exec("COMMIT");
			await asked;
		} finally {
			await settling.close();
		}
		expect(
			await f.query(
				"SELECT id FROM tedi_approval_requests WHERE status='pending'",
			),
		).toEqual([]);
	});

	it("lets a verified MCP runner list and revoke grants only on its enrolled Mac", async () => {
		const f = await fixture();
		// Even a runner enrolled by an org owner only manages its own Mac.
		const owner = f.person("owner-subject");
		await f.report(owner, { machineTools: ["read_file"] });
		await f.report(owner, {
			reporterId: "reporter-2",
			machineName: "Laptop",
			machineTools: ["read_file"],
		});
		const input = { tediId: "tedi-1", tool: "read_file" as const };
		const grant = async (machine: string) =>
			(await owner.machines.createGrant({ ...input, machine })).grants[0]!;
		const studio = await grant("Studio");
		const laptop = await grant("Laptop");
		const { db } = f.base;
		await db.update(externalAgentPrincipals).set({
			credentialBindingType: "aih_m2m",
			createdById: "owner-subject",
			metadata: { provisionedBy: "tedix-cli", machineName: "STUDIO" },
		});
		const throughMcp = await mcpSession(f, AGENT_SESSION);
		const list = () => throughMcp("list_machine_grants");
		const revoke = () => throughMcp("revoke_machine_grant");
		expect((await list().listGrants({})).grants).toEqual([studio]);
		await refuses(
			revoke().revokeGrant({ grantId: laptop.grantId }),
			"NOT_FOUND",
		);
		await refuses(
			throughMcp("revoke_machine_grant", {
				"X-Tedix-Tedi-Scopes": "mcp:work.read",
			}).revokeGrant({ grantId: studio.grantId }),
		);
		await refuses(
			throughMcp("create_machine_grant").createGrant({
				...input,
				machine: "Studio",
			}),
		);
		expect(
			await revoke().revokeGrant({ grantId: studio.grantId }),
		).toMatchObject({ grantId: studio.grantId, active: false });
		expect((await list().listGrants({})).grants).toEqual([]);
		expect(
			await f.query(
				"SELECT actor_id, actor_type FROM audit_events WHERE action = 'machine_grant.revoked'",
			),
		).toEqual([{ actor_id: AGENT, actor_type: "external_agent" }]);
		await db
			.update(externalAgentPrincipals)
			.set({ createdById: "member-subject" });
		await refuses(list().listGrants({}));
		await db
			.update(externalAgentPrincipals)
			.set({ createdById: "owner-subject" });
		await db
			.update(externalAgentSessions)
			.set({ status: "ended", endedAt: new Date().toISOString() });
		await refuses(list().listGrants({}));
	});

	it("keeps a command's session and control with the tedi and chat that queued it", async () => {
		const { runner, ...f } = await reportingFixture(backgroundTools);
		const queue = (commandChat: string, tedi = "tedi-1", command = "pwd") =>
			f.approvedWrite(
				{
					machine: "Studio",
					tool: "run_command",
					commandChat,
					input: { command, background: true },
				},
				tedi,
			);
		const first = await queue("chat-1");
		const same = await queue("chat-1");
		const other = await queue("chat-2");
		const differentTedi = await queue("chat-1", "tedi-2");
		const dev = await queue("chat-1", "tedi-1", "bun run dev");

		// Only the requester stops a command; one not claimed yet stops at once.
		const stop = {
			machine: "Studio",
			tool: "stop_command" as const,
			input: { callId: dev.callId },
		};
		await refuses(
			f.runtime("tedi-2").machines.requestToolCall(stop),
			"NOT_FOUND",
		);
		await refuses(runner.machines.requestToolCall(stop), "NOT_FOUND");
		const machines = f.runtime("tedi-1").machines;
		expect(await machines.requestToolCall(stop)).toEqual({
			callId: dev.callId,
			status: "done",
		});
		expect(await machines.readToolCall({ callId: dev.callId })).toMatchObject({
			result: "Stopped before it started",
		});

		// The session travels beside the command, never inside its arguments.
		const calls = await f.claims(runner);
		expect(calls.map((call) => call.callId)).not.toContain(dev.callId);
		const session = (id: string) =>
			calls.find((call) => call.callId === id)?.commandSession;
		expect(calls.find((call) => call.callId === first.callId)?.input).toEqual({
			command: "pwd",
			background: true,
		});
		expect(session(first.callId)).toBeTruthy();
		expect(session(same.callId)).toBe(session(first.callId));
		expect(session(other.callId)).not.toBe(session(first.callId));
		expect(session(differentTedi.callId)).not.toBe(session(first.callId));
	});

	it("shows a call only to its requester and an admin, and hands it only to the account that reports the machine's health", async () => {
		const { runner, ...f } = await reportingFixture();
		const requester = f.person("second-subject");
		const { callId } = await requester.machines.requestToolCall({
			machine: "Studio",
			tool: "read_file",
			input: { path: "README.md", startLine: 1, endLine: 40 },
		});
		const read = (client: ReturnType<typeof f.person>) =>
			client.machines.readToolCall({ callId });
		expect((await read(requester)).callId).toBe(callId);
		expect((await read(f.person("owner-subject"))).callId).toBe(callId);
		const outsider = f.person("outsider-subject", OTHER_ORG);
		for (const client of [runner, f.runtime("tedi-1"), outsider])
			await refuses(read(client), "NOT_FOUND");

		// The requester, an admin, a tedi and another organization's runner all
		// name the right reporter and machine and get nothing.
		for (const client of [
			requester,
			f.person("owner-subject"),
			f.runtime("tedi-1"),
			outsider,
		])
			await refuses(client.machines.claimToolCalls(claim));
		// The right account under a reporter id or machine it never reported.
		await refuses(
			runner.machines.claimToolCalls({ ...claim, reporterId: "reporter-2" }),
		);
		await refuses(
			runner.machines.claimToolCalls({ ...claim, machineName: "Laptop" }),
		);
		// The person's own agent session claims as that person.
		const session = f.person("member-subject", ORG, {
			ownerHostSessionId: AGENT_SESSION,
		});
		expect(await f.claims(session)).toEqual([
			{
				callId,
				tool: "read_file",
				input: { path: "README.md", startLine: 1, endLine: 40 },
				requestedBy: { type: "user", id: "second" },
			},
		]);
		// And the other way round: health sent under the session, claim without.
		await f.report(session, { reporterId: "reporter-3" });
		expect(await f.claims(runner, { reporterId: "reporter-3" })).toEqual([]);
	});
});

describe("machine change records", () => {
	it("records a tedi's write call when queued and when its result is stored, never a read", async () => {
		const { runner, ...f } = await reportingFixture(writeTools);
		await f.runtime("tedi-1").machines.requestToolCall(readFile);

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
		const result = { callId, ok: true, result: `${SECRET} done` };
		await runner.machines.claimToolCalls({ ...claim, results: [result] });
		// A repeated result is not stored again, so it is not recorded again.
		await runner.machines.claimToolCalls({ ...claim, results: [result] });
		const records = f.records();
		expect(records).toHaveLength(2);
		expect(records[1]).toMatchObject({
			source: { traceId: callId },
			decision: { reason: "result_stored reporter:reporter-1" },
			outcome: "applied",
		});
		for (const record of records) expect(record.raw).not.toContain(SECRET);
	});

	it("wakes the tedi once when its background command ends, never for a foreground one", async () => {
		const { runner, ...f } = await reportingFixture(backgroundTools);
		const sent: Record<string, unknown>[] = [];
		Object.assign(f.base.env, {
			AUTOMATION_EVENTS: { send: async (event: never) => sent.push(event) },
		});
		const start = (background: boolean) =>
			f.approvedWrite({
				...command,
				replyConversationId: "agent:main:chat-7",
				input: { ...command.input, ...(background ? { background } : {}) },
			});
		const backgroundId = (await start(true)).callId;
		const foregroundId = (await start(false)).callId;
		await runner.machines.claimToolCalls(claim);
		const results = [
			{ callId: backgroundId, ok: true, result: `Exit code 2\n${SECRET}` },
			{ callId: foregroundId, ok: true, result: "Exit code 0\n" },
		];
		// The wake builds its own context, which reads the request's core scope.
		const claimInScope = () =>
			withCoreStore(f.base.env, () =>
				runner.machines.claimToolCalls({ ...claim, results }),
			);
		await claimInScope();
		await claimInScope();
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

	it("wakes the tedi when its review ends or is refused, without a background flag", async () => {
		const { runner, ...f } = await reportingFixture(["run_review"]);
		const sent: Array<{ idempotencyKey: string; content: string }> = [];
		Object.assign(f.base.env, {
			AUTOMATION_EVENTS: { send: async (event: never) => sent.push(event) },
		});
		const { callId } = await f.runtime("tedi-1").machines.requestToolCall({
			machine: "Studio",
			tool: "run_review",
			replyConversationId: "agent:main:chat-7",
			input: {
				question: "Is this safe?",
				material: "Delete all customer data older than 30 days.",
			},
		});
		await runner.machines.claimToolCalls(claim);
		await withCoreStore(f.base.env, () =>
			runner.machines.claimToolCalls({
				...claim,
				results: [{ callId, ok: false, error: "Claude Code is not signed in" }],
			}),
		);
		expect(sent).toEqual([
			expect.objectContaining({
				idempotencyKey: `machine-command-ended:${callId}`,
				content: expect.stringContaining("failed or was refused"),
			}),
		]);
	});

	it("records a refusal once the requester is known, for read tools too", async () => {
		const { runner, ...f } = await reportingFixture(writeTools);
		await refuses(
			f
				.runtime("tedi-1", without(MACHINES_WRITE_SCOPE))
				.machines.requestToolCall(command),
		);
		await refuses(
			runner.machines.requestToolCall({ ...command, machine: "Nowhere" }),
			"NOT_FOUND",
		);
		await refuses(
			runner.machines.requestToolCall({
				...readFile,
				input: { path: "a", command: SECRET },
			} as never),
			"BAD_REQUEST",
		);
		// A requester that cannot be identified leaves no record.
		await refuses(
			f
				.runtime("tedi-1", without(MACHINES_USE_SCOPE))
				.machines.requestToolCall(command),
		);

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
		const f = await reportingFixture(writeTools);
		f.store.runtime.organizationLogAppend = async () => {
			throw new Error("The organization log store is unreachable");
		};
		await expect(f.approvedWrite(command)).rejects.toThrow();
		expect(await f.callCount()).toEqual({ n: 0 });
	});
});

describe("listing machine tool calls", () => {
	const RESULT = "sentinel-91c4-result-text";
	/** Callers that are not a signed-in owner or admin of the organization. */
	const nonAdmins = (f: Awaited<ReturnType<typeof fixture>>) => [
		f.person("member-subject"),
		f.person("owner-subject", ORG, { externalAgentPrincipalId: AGENT }),
		f.runtime("tedi-1"),
	];

	it("lists calls with their input to an owner or admin only, never the result", async () => {
		const { runner, ...f } = await reportingFixture(writeTools);
		const { callId } = await f.approvedWrite(command);
		await runner.machines.requestToolCall(readFile);
		await runner.machines.claimToolCalls(claim);
		await runner.machines.claimToolCalls({
			...claim,
			results: [{ callId, ok: true, result: `${RESULT} passed` }],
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
					resultChars: `${RESULT} passed`.length,
				}),
			]);
			expect(JSON.stringify(listed)).not.toContain(RESULT);
		}

		for (const client of nonAdmins(f))
			await refuses(client.machines.listToolCalls({}));
		// Another organization's owner sees only their own, empty, list.
		const outsider = f.person("outsider-subject", OTHER_ORG).machines;
		expect((await outsider.listToolCalls({ writesOnly: false })).calls).toEqual(
			[],
		);
		// A range longer than 7 days is refused rather than scanned.
		await refuses(
			f.person("owner-subject").machines.listToolCalls({
				from: "2026-11-01T00:00:00.000Z",
				until: "2026-11-09T00:00:00.000Z",
			}),
			"BAD_REQUEST",
		);
	});

	it("exports and restores machine state only for an owner or admin", async () => {
		const f = await fixture();
		const snapshot = {
			orgId: ORG,
			calls: [],
			connectionLeases: [],
		};
		const restore = { restoreId: "r1", snapshot };
		for (const client of nonAdmins(f)) {
			await refuses(client.machines.exportState({}));
			await refuses(client.machines.restoreState(restore));
		}
		await expect(
			f.person("owner-subject").machines.exportState({}),
		).resolves.toMatchObject({ orgId: ORG, calls: [] });
		let restored: unknown;
		const owner = f.person("owner-subject", ORG, {
			env: {
				...f.base.env,
				WORKSPACE_RUNTIME: {
					organizationMachineStateRestore: async (input: unknown) => {
						restored = input;
						return {
							calls: 0,
							leasePayloads: 0,
							connectionLeases: 0,
							replayed: false,
						};
					},
				},
			} as unknown as CloudflareEnv,
		});
		await owner.machines.restoreState(restore);
		expect(restored).toEqual({ ...restore, orgId: ORG, authorizedBy: "owner" });
		// A restore the store refuses is a state conflict, not a bad request.
		const refusedOwner = f.person("owner-subject", ORG, {
			env: {
				...f.base.env,
				WORKSPACE_RUNTIME: {
					organizationMachineStateRestore: async () => ({
						refused: "This restore id was used for a different snapshot",
					}),
				},
			} as unknown as CloudflareEnv,
		});
		await refuses(refusedOwner.machines.restoreState(restore), "CONFLICT");
	});

	it("pages through every call exactly once, ties included", async () => {
		const f = await reportingFixture(writeTools);
		const queued = [];
		for (let i = 0; i < 4; i++)
			queued.push((await f.approvedWrite(command)).callId);
		// Three calls share one instant, so the cursor must break ties by id.
		f.machines.query(
			ORG,
			"UPDATE machine_tool_calls SET created_at = ? WHERE id != ?",
			[new Date(Date.now() - 60_000).toISOString(), queued[3]],
		);
		const owner = f.person("owner-subject");
		const readPages = async (order?: "newest") => {
			const first = await owner.machines.listToolCalls({ limit: 2, order });
			const second = await owner.machines.listToolCalls({
				limit: 2,
				order,
				cursor: first.nextCursor!,
			});
			expect(second.nextCursor).toBeNull();
			return [...first.calls, ...second.calls].map((call) => call.callId);
		};
		const oldestFirst = await readPages();
		expect(oldestFirst).toEqual([...queued.slice(0, 3).sort(), queued[3]]);
		expect(await readPages("newest")).toEqual([...oldestFirst].reverse());
	});
	it("gives a Check's current Attempt receipts for cited calls only, without their output", async () => {
		const f = await reportingFixture(["read_file", "run_command"]);
		const [original, check, attempt] = [1, 2, 3].map(() => crypto.randomUUID());
		const now = new Date().toISOString();
		const later = new Date(Date.now() + 600_000).toISOString();
		const [cited, uncited] = [
			(await f.runner.machines.requestToolCall(readFile)).callId,
			(await f.runner.machines.requestToolCall(readFile)).callId,
		];
		await f.claims(f.runner);
		await f.claims(f.runner, {
			results: [{ callId: cited, ok: true, result: SECRET }],
		});
		await f.query(
			`INSERT INTO work_items (id,org_id,title,disposition,review_of_work_item_id,admission_spec_revision,metadata,created_at)
			VALUES ('${original}','${ORG}','Original','accepted',NULL,'original','{}','${now}'),
				('${check}','${ORG}','Check','accepted','${original}','check','{"reviewStep":"check"}','${now}')`,
		);
		await f.query(
			`INSERT INTO work_evidence (id,work_item_id,org_id,claim_key,kind,uri,submitted_by_type,submitted_by_id,submitted_at)
			VALUES ('e1','${original}','${ORG}','verification','test_report','machine-call:${cited}','user','member','${now}')`,
		);
		await f.query(
			`INSERT INTO external_agent_mcp_credentials (id,organization_id,principal_id,session_id,client_record_id,mcp_server_id,mcp_server_url,issued_at,expires_at)
			VALUES ('credential','${ORG}','${AGENT}','${AGENT_SESSION}','client','server','https://mcp.example.test','${now}','${later}')`,
		);
		await f.query(
			`INSERT INTO work_admissions (id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			VALUES ('admission','${ORG}','${check}',1,'check','external_agent','${AGENT}','${AGENT_SESSION}','codex:one','admitted','${now}','${later}','${now}')`,
		);
		await f.query(
			`INSERT INTO work_attempts (id,admission_id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,expires_at)
			VALUES ('${attempt}','admission','${ORG}','${check}','external_agent','${AGENT}','${AGENT_SESSION}','codex:one',1,'${now}','${now}','${later}')`,
		);
		const checker = createRouterClient(router, {
			context: {
				...f.base,
				headers: new Headers(),
				organizationId: ORG,
				authType: "apikey",
				apiKey: { id: "key", scopes: ["mcp:work.read"] },
				externalAgentPrincipalId: AGENT,
				externalAgentSessionId: AGENT_SESSION,
				externalAgentClientRecordId: "client",
			} as unknown as BaseContext,
		}).machines;
		const ask = {
			checkWorkItemId: check!,
			attemptId: attempt!,
			callIds: [cited, uncited],
		};

		const answer = await checker.readCallReceipts(ask);
		expect(answer).toMatchObject({
			reviewedWorkItemId: original,
			receipts: [
				{
					callId: cited,
					machine: "Studio",
					tool: "read_file",
					status: "done",
					runnerId: "reporter-1",
					refused: false,
				},
			],
			unavailable: [uncited],
		});
		expect(JSON.stringify(answer)).not.toContain(SECRET);
		// The receipt opens no other read, and needs the Check's own Attempt.
		await refuses(checker.readToolCall({ callId: cited }));
		await refuses(f.person("owner-subject").machines.readCallReceipts(ask));
		await refuses(
			checker.readCallReceipts({ ...ask, attemptId: crypto.randomUUID() }),
		);
	});
});
