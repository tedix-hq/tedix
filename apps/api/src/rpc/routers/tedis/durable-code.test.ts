import { createRouterClient, os } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import {
	approveTediCodeExecution,
	getTediCodeExecution,
	listTediCodeExecutions,
	rejectTediCodeExecution,
	rollbackTediCodeExecution,
	recoverTediCodeExecution,
	runTediDurableCode,
} from "./durable-code";
import {
	verifyDurableCodeDelegation,
	DURABLE_CODE_DELEGATION_HEADER,
} from "@tedix/mcp-shared/auth/durable-code-delegation";
import { MCP_MODERN_PROTOCOL_VERSION } from "@tedix/mcp-shared/protocol";
import { validateModernProtocolHeaders } from "@tedix/mcp-shared/transport-protocol";

const { lookup, membership, fetcher } = vi.hoisted(() => ({
	lookup: vi.fn(),
	membership: vi.fn(),
	fetcher: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: lookup,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: membership,
}));
// Fixtures represent the owning auth layer's verified context; real RBAC and
// operation scope guards remain enabled below.
vi.mock("../../orpc-forwarded-identity", async (original) => ({
	...(await original<typeof import("../../orpc-forwarded-identity")>()),
	withAuth: os
		.$context<BaseContext>()
		.middleware(({ context, next }) => next({ context })),
}));
const ORG = "11111111-1111-4111-8111-111111111111";
const TEDI = "22222222-2222-4222-8222-222222222222";
const EXECUTION = "exec_123_33333333-3333-4333-8333-333333333333";
const execution = { tediId: TEDI, executionId: EXECUTION };
const scopes = ["mcp:tedis.read", "mcp:tedis.write", "mcp:tedis.admin"];
function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		db: {},
		env: { TEDI_SERVICE: { fetch: fetcher } },
		authType: "user",
		organizationId: ORG,
		userRole: "owner",
		user: {
			sub: "operator-subject",
			email: "operator@example.com",
			scopes: [...scopes],
			roles: [],
			permissions: [],
			iss: "issuer",
			exp: 9999999999,
			iat: 1,
		},
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-user",
		}),
		url: new URL("https://api.example.com/rpc/tedis/listTediCodeExecutions"),
		...overrides,
	} as unknown as BaseContext;
}
function client(ctx = context()) {
	return createRouterClient(
		{
			runTediDurableCode,
			listTediCodeExecutions,
			getTediCodeExecution,
			approveTediCodeExecution,
			rejectTediCodeExecution,
			rollbackTediCodeExecution,
			recoverTediCodeExecution,
		},
		{ context: ctx },
	);
}
function result(value: unknown) {
	return Response.json({
		jsonrpc: "2.0",
		id: 1,
		result: { structuredContent: value },
	});
}
function runtimeRequest() {
	const [url, options] = fetcher.mock.lastCall!;
	const headers = new Headers(options.headers);
	const request = JSON.parse(options.body);
	const envelope = JSON.parse(headers.get(DURABLE_CODE_DELEGATION_HEADER)!);
	return { url, headers, request, envelope };
}
beforeEach(() => {
	vi.resetAllMocks();
	lookup.mockResolvedValue({
		id: TEDI,
		organizationId: ORG,
		slug: "test-worker",
	});
	membership.mockResolvedValue({ status: "active", role: "owner" });
	fetcher.mockResolvedValue(result({ executions: [] }));
});
describe("organization-fenced durable code projection", () => {
	it("routes to the selected tedi and binds the list request to the operator and tenant", async () => {
		const ctx = context();
		ctx.headers.set("X-Tedix-Host", "another-worker.tedi.tedix.dev");
		ctx.headers.set("Host", "another-worker.tedi.tedix.dev");
		await client(ctx).listTediCodeExecutions({ tediId: TEDI });

		expect(lookup).toHaveBeenCalledWith(expect.anything(), TEDI, ORG);
		const { url, headers, request, envelope } = runtimeRequest();
		expect(url).toBe("https://test-worker.tedi.tedix.dev/mcp");
		expect(headers.get("X-Tedix-Host")).toBe(new URL(url).hostname);
		expect(headers.get("Host")).toBeNull();
		expect(headers.get("MCP-Protocol-Version")).toBe(
			MCP_MODERN_PROTOCOL_VERSION,
		);
		expect(validateModernProtocolHeaders({ headers, ...request })).toBeNull();
		expect(request.params.name).toBe("list_code_executions");
		expect(request.params.arguments).toEqual({ limit: 20 });
		expect(envelope.operator).toMatchObject({
			subject: "operator-subject",
			classification: "human",
		});
		const delegation = await verifyDurableCodeDelegation({
			tediId: TEDI,
			organizationId: ORG,
			operation: request.params.name,
			arguments: request.params.arguments,
			envelope,
			transport: "trusted-service-binding",
			now: Date.now(),
		});
		expect(delegation.ok).toBe(true);
	});
	it("denies a target outside the selected organization before contacting runtime", async () => {
		lookup.mockResolvedValue(null);
		await expect(
			client().listTediCodeExecutions({ tediId: TEDI }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("denies stale organization membership", async () => {
		membership.mockResolvedValue({ status: "disabled" });
		await expect(
			client().listTediCodeExecutions({ tediId: TEDI }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("requires OAuth operation scope even when RBAC permits", async () => {
		const ctx = context();
		ctx.user!.scopes = ["mcp:tedis.read"];
		await expect(
			client(ctx).runTediDurableCode({ tediId: TEDI, code: "1" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("enforces RBAC separately from the approved OAuth scope", async () => {
		await expect(
			client(context({ userRole: "viewer" })).runTediDurableCode({
				tediId: TEDI,
				code: "1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it.each([
		{ headers: new Headers() },
		{
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			}),
			externalAgentPrincipalId: "agent-id",
		},
	])(
		"rejects a user without verified operator forwarding",
		async (overrides) => {
			await expect(
				client(context(overrides)).approveTediCodeExecution(execution),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(fetcher).not.toHaveBeenCalled();
		},
	);
	it("lets a person signed in to Tedix OS decide, but not run or roll back code", async () => {
		const ctx = context({ headers: new Headers() });
		ctx.user!.scopes = [];
		ctx.user!.email = undefined;
		membership.mockResolvedValue({
			status: "active",
			role: "owner",
			email: "member@example.com",
		});
		const api = client(ctx);
		await api.listTediCodeExecutions({ tediId: TEDI });
		fetcher.mockResolvedValueOnce(
			result({ ok: true, execution_id: EXECUTION, seq: 4 }),
		);
		await api.rejectTediCodeExecution({ ...execution, seq: 4 });
		expect(runtimeRequest().envelope).toMatchObject({
			operator: { classification: "human", email: "member@example.com" },
			capability: "mcp:tedis.admin",
		});
		for (const call of [
			() => api.runTediDurableCode({ tediId: TEDI, code: "1" }),
			() => api.rollbackTediCodeExecution(execution),
			() => api.recoverTediCodeExecution(execution),
		])
			await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it.each([
		{ userRole: "member" },
		{ browserAgentSeat: { userId: "agent" } },
		{ userMembershipKind: "external_agent" },
	])("refuses a browser approval from %o", async (overrides) => {
		const ctx = context({
			headers: new Headers(),
			...overrides,
		} as Partial<BaseContext>);
		ctx.user!.scopes = [];
		await expect(
			client(ctx).approveTediCodeExecution(execution),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("returns a missing execution without turning it into a gateway error", async () => {
		const missing = {
			ok: false,
			error: "execution_not_found",
			execution_id: EXECUTION,
		};
		fetcher.mockResolvedValueOnce(result(missing));
		await expect(client().getTediCodeExecution(execution)).resolves.toEqual(
			missing,
		);
	});
	it("forwards the action sequence and preserves a declined rejection", async () => {
		const declined = { ok: false, execution_id: EXECUTION, seq: 4 };
		fetcher.mockResolvedValueOnce(result(declined));
		await expect(
			client().rejectTediCodeExecution({ ...execution, seq: 4 }),
		).resolves.toEqual(declined);
		expect(runtimeRequest().request.params).toMatchObject({
			name: "reject_code_execution",
			arguments: { execution_id: EXECUTION, seq: 4 },
		});
	});
	it.each([
		{
			status: 400,
			payload: {
				id: null,
				error: { code: -32022, message: "secret-runtime-message" },
			},
			detail: "HTTP 400, http_rejected, RPC -32022",
		},
		{
			status: 403,
			payload: {
				error: "durable_code_delegation_invalid",
				reason: "binding_mismatch",
			},
			detail: "HTTP 403, http_rejected, binding_mismatch",
		},
		{
			status: 403,
			payload: {
				error: "durable_code_delegation_invalid",
				reason: "secret-runtime-message",
			},
			detail: "HTTP 403, http_rejected",
		},
		{
			status: 400,
			payload: {
				error: {
					code: "secret-runtime-message",
					message: "secret-runtime-message",
				},
			},
			detail: "HTTP 400, http_rejected",
		},
		{
			status: 400,
			payload: { error: { code: Number.MAX_SAFE_INTEGER + 1 } },
			detail: "HTTP 400, http_rejected",
		},
		{
			status: 200,
			payload: { id: 1, error: { message: "secret-runtime-message" } },
			detail: "HTTP 200, rpc_error",
		},
		{
			status: 200,
			payload: {
				id: "secret-runtime-message",
				result: {
					isError: true,
					content: [{ type: "text", text: "MCP runtime unavailable" }],
				},
			},
			detail: "HTTP 200, id_mismatch",
		},
		{
			status: 200,
			payload: { id: 1, result: "secret-runtime-message" },
			detail: "HTTP 200, invalid_result",
		},
	])(
		"reports only safe runtime failure diagnostics ($detail)",
		async ({ status, payload, detail }) => {
			fetcher.mockResolvedValue(
				Response.json(payload, {
					status,
					headers: { "X-Secret": "secret-runtime-message" },
				}),
			);
			await expect(
				client().listTediCodeExecutions({ tediId: TEDI }),
			).rejects.toMatchObject({
				code: "BAD_GATEWAY",
				message: `Tedi runtime declined the durable code operation (${detail})`,
			});
		},
	);
	it.each([
		[
			'Error: Invalid codemode runtime name "private-worker:secret" — use letters, digits, "_", "-" or "."',
			"runtime_name_invalid",
		],
		["MCP runtime unavailable", "mcp_unavailable"],
		["user code: MCP runtime unavailable", null],
		['Invalid codemode runtime name "' + "secret".repeat(300), null],
	])(
		"classifies only bounded known native tool errors",
		async (text, classification) => {
			fetcher.mockResolvedValue(
				Response.json({
					id: 1,
					result: { isError: true, content: [{ type: "text", text }] },
				}),
			);
			await expect(
				client().listTediCodeExecutions({ tediId: TEDI }),
			).rejects.toMatchObject({
				code: "BAD_GATEWAY",
				message: `Tedi runtime declined the durable code operation (HTTP 200, tool_error${classification ? `, ${classification}` : ""})`,
			});
		},
	);
	it.each([
		{
			authType: "service-binding" as const,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			}),
			externalAgentPrincipalId: "agent-principal",
			externalAgentSessionId: "session",
			externalAgentClientRecordId: "client-record",
			tediScopes: scopes,
		},
		{
			authType: "tedi" as const,
			tediId: TEDI,
			tediScopes: scopes,
		},
		{
			authType: "apikey" as const,
			apiKey: {
				id: "key",
				organizationId: ORG,
				name: "key",
				scopes,
			},
		},
		{
			authType: "m2m" as const,
			serviceAccount: {
				clientId: "service-client",
				scope: scopes.join(" "),
			},
		},
		{
			authType: "service-binding" as const,
			serviceAccount: { clientId: "named-service" },
			tediScopes: scopes,
		},
	])(
		"allows $authType to read without a human identity or approval rights",
		async (overrides) => {
			const api = client(context(overrides));
			await api.listTediCodeExecutions({ tediId: TEDI });
			const { envelope } = runtimeRequest();
			expect(envelope.operator.classification).not.toBe("human");
			expect(envelope.operator.email).toBeUndefined();
			await expect(
				api.approveTediCodeExecution(execution),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(fetcher).toHaveBeenCalledTimes(1);
		},
	);
	it("lets a scoped tedi run code but denies recovery, rejection, and rollback", async () => {
		const api = client(
			context({ authType: "tedi", tediId: TEDI, tediScopes: scopes }),
		);
		fetcher.mockResolvedValueOnce(
			result({ status: "completed", executionId: EXECUTION, result: 1 }),
		);
		await api.runTediDurableCode({ tediId: TEDI, code: "1" });
		const { request, envelope } = runtimeRequest();
		expect(request.params).toMatchObject({
			name: "run_durable_code",
			arguments: { code: "1" },
		});
		expect(envelope.capability).toBe("mcp:tedis.write");

		for (const call of [
			() => api.recoverTediCodeExecution(execution),
			() => api.rejectTediCodeExecution({ ...execution, seq: 0 }),
			() => api.rollbackTediCodeExecution(execution),
		]) {
			await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
	it("rejects unnamed service transport and missing machine capability", async () => {
		await expect(
			client(
				context({ authType: "service-binding", user: undefined }),
			).listTediCodeExecutions({ tediId: TEDI }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client(
				context({
					authType: "apikey",
					user: undefined,
					apiKey: { id: "key", organizationId: ORG, name: "key", scopes: [] },
				}),
			).listTediCodeExecutions({ tediId: TEDI }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("rejects a caller-supplied organization override", async () => {
		await expect(
			client().listTediCodeExecutions({
				tediId: TEDI,
				organizationId: ORG,
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("rejects malformed runtime projection as a gateway failure", async () => {
		fetcher.mockResolvedValue(result({ executions: "not-an-array" }));
		await expect(
			client().listTediCodeExecutions({ tediId: TEDI }),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
	});
	it("fails as unavailable when the runtime never answers", async () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		const spy = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => timeout(5));
		fetcher.mockImplementation(
			(_url: string, { signal }: { signal: AbortSignal }) =>
				new Promise((_resolve, reject) =>
					signal.addEventListener("abort", () => reject(signal.reason)),
				),
		);
		try {
			await expect(
				client().listTediCodeExecutions({ tediId: TEDI }),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		} finally {
			spy.mockRestore();
		}
	});
	it("preserves unconfirmed recovery and sends no revision override to the runtime", async () => {
		const recovered = {
			recovered: true,
			execution_id: EXECUTION,
			execution_status: "error",
			completion: "unconfirmed",
			effects_may_have_occurred: true,
		};
		fetcher.mockResolvedValueOnce(result(recovered));
		await expect(client().recoverTediCodeExecution(execution)).resolves.toEqual(
			recovered,
		);
		const { request, envelope } = runtimeRequest();
		expect(request.params.name).toBe("recover_code_execution");
		expect(request.params.arguments).toEqual({ execution_id: EXECUTION });
		expect(envelope.capability).toBe("mcp:tedis.admin");
	});
});
