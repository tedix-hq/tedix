import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../lib/blueprint-digest";
import type { BaseContext } from "../orpc";
import { apiKeyContext, userContext } from "../test-context";

const mocks = vi.hoisted(() => ({
	member: vi.fn(),
	profile: vi.fn(),
	generations: vi.fn(),
	issue: vi.fn(),
	redeem: vi.fn(),
	result: vi.fn(),
	machineResult: vi.fn(),
	machineList: vi.fn(),
	activeMachine: vi.fn(),
	machineAuthIssue: vi.fn(),
	machineAuthRedeem: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (load) => ({
		...(await load<object>()),
		resolveAuthorizedExternalAgentMcpSession: mocks.activeMachine,
	}),
);
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock(
	"@tedix/db/queries/tenant-tool-policy/identity-profiles",
	async (load) => ({
		...(await load<object>()),
		getProviderIdentityProfile: mocks.profile,
	}),
);
vi.mock("@tedix/db/queries/tenant-tool-policy/resource-generations", () => ({
	getTenantToolPolicyResourceGenerations: mocks.generations,
}));
vi.mock("@tedix/db/queries/provider-probe-receipts", async (load) => ({
	...(await load<object>()),
	createProviderProbeReceipt: mocks.issue,
	consumeProviderProbeReceipt: mocks.redeem,
	createProviderProbeResult: mocks.result,
	createMachineProviderProbeResult: mocks.machineResult,
	listMachineProviderProbeResults: mocks.machineList,
	createMachineProviderProbeAuthorization: mocks.machineAuthIssue,
	consumeMachineProviderProbeAuthorization: mocks.machineAuthRedeem,
}));
import {
	listMachineProviderProbes,
	probeProviderIdentityProfile,
} from "./provider-identity-profiles";
import {
	prepareMachineIdentityProbe,
	recordMachineProviderProbe,
	redeemMachineIdentityProbe,
} from "./machine-identity-probes";
import { redeemProviderIdentityProbe } from "./provider-identity-profile-resolve";

const procedures = {
	listMachineProviderProbes,
	prepareMachineIdentityProbe,
	probeProviderIdentityProfile,
	recordMachineProviderProbe,
	redeemMachineIdentityProbe,
	redeemProviderIdentityProbe,
};

const mount = {
	version: 1 as const,
	organizationId: "org-1",
	rootAppId: "root",
	mountAppIds: ["root", "source"],
	sourceAppId: "source",
	sourceToolRowId: "write-row",
	sourceToolId: "write",
	mountedToolId: "write",
	transport: "mcp" as const,
	upstreamOperation: "write",
	endpointDigest: "a".repeat(64),
	effectiveToolDigest: "b".repeat(64),
	authBindingDigest: "c".repeat(64),
	acceptsEmptyArguments: false,
	providerId: "provider",
	connectionScope: "hybrid" as const,
	credentialPreference: "user-first" as const,
	requestedScopes: [],
};
const probeMount = {
	...mount,
	sourceToolRowId: "probe-row",
	sourceToolId: "probe",
	mountedToolId: "probe",
	upstreamOperation: "probe",
	effectiveToolDigest: "d".repeat(64),
	acceptsEmptyArguments: true,
};
const profile = {
	version: 1 as const,
	operation: "probe",
	selectors: [["account", "id"]],
};
const safetyAttestation = "safe_empty_probe" as const;
const args = { action: "edit" };
const receiptId = "11111111-1111-4111-8111-111111111111";

beforeEach(async () => {
	vi.clearAllMocks();
	mocks.member.mockResolvedValue({ status: "active", role: "owner" });
	mocks.generations.mockResolvedValue([]);
	const resourceGenerationDigest = await canonicalDigest({
		mount: [],
		probe: [],
	});
	const profileDigest = await canonicalDigest({
		organizationId: "org-1",
		mount,
		probeMount,
		profile,
		safetyAttestation,
		resourceGenerationDigest,
	});
	mocks.profile.mockResolvedValue({
		id: "profile",
		organizationId: "org-1",
		mount,
		probeMount,
		profile,
		safetyAttestation,
		profileDigest,
		resourceGenerationDigest,
		createdBy: "owner",
		createdAt: "2026-10-30T00:00:00Z",
		revokedAt: null,
	});
	mocks.issue.mockImplementation(async (_db, row) => row);
	mocks.result.mockImplementation(async (_db, row) => row);
});

function ownerClient(scopes: string[], scopeSource: "jwt" | "oidc" = "jwt") {
	const context = userContext({
		organizationId: "org-1",
		userId: "owner",
		sub: "owner",
		claims: scopeSource === "jwt" ? { scopes } : {},
		permissions: ["settings:manage"],
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			MCP_SERVICE: {
				fetch: async () =>
					Response.json({ accountRevisionDigest: "e".repeat(64) }),
			},
		} as unknown as CloudflareEnv,
	});
	if (scopeSource === "oidc") context.oidcScopes = scopes;
	return createRouterClient(procedures, { context });
}

function serviceClient() {
	return createRouterClient(procedures, {
		context: {
			authType: "service-binding",
			organizationId: "org-1",
			db: {},
			env: { ENVIRONMENT: "test" },
			headers: new Headers({ "X-Service-Binding": "true" }),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}

const principalId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";

function machineClient(
	scopes: string,
	fetch: (request: Request) => Promise<Response> = async () =>
		Response.json({ receiptId }),
) {
	// Identity arrives only as the gateway's headers, as in production.
	return createRouterClient(procedures, {
		context: () =>
			({
				organizationId: "org-1",
				db: {},
				env: { ENVIRONMENT: "test", MCP_SERVICE: { fetch } },
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Caller-Type": "mcp-edge-external-agent",
					"X-Tedix-External-Agent-Principal-Id": principalId,
					"X-Tedix-External-Agent-Session-Id": sessionId,
					"X-Tedix-External-Agent-Client-Record-Id": "record",
					"X-Tedix-Mcp-Tool-Id": "tool",
					"X-Tedix-Tedi-Scopes": scopes,
					"X-Tedix-External-Agent-OAuth-Client-Id": "client",
					"X-Tedix-External-Agent-Mcp-Server-Id": "server",
				}),
				url: new URL("https://api.test/rpc"),
				rateLimiter: { limit: async () => ({ success: true }) },
			}) as unknown as BaseContext,
	});
}

function activeMachineOn(mcpServerId: string) {
	mocks.activeMachine.mockResolvedValue({ credential: { mcpServerId } });
}

const prepareInput = { profileId: "profile", exampleArgs: args };

describe("provider identity probe receipts", () => {
	it("redeems machine authorization only while session and profile remain current", async () => {
		const { profileDigest } = await mocks.profile();
		const identity = {
			principalId: "principal",
			sessionId: "session",
			clientRecordId: "record",
			clientId: "client",
			mcpServerId: "server",
			profileId: "profile",
		};
		const client = serviceClient();
		mocks.machineAuthRedeem
			.mockResolvedValueOnce({ ...identity, profileDigest })
			.mockResolvedValueOnce({ ...identity, profileDigest })
			.mockResolvedValueOnce(null);
		mocks.activeMachine
			.mockResolvedValueOnce({ credential: { mcpServerId: "other" } })
			.mockResolvedValueOnce({ credential: { mcpServerId: "server" } });
		const input = { organizationId: "org-1", receiptId, exampleArgs: args };
		await expect(client.redeemMachineIdentityProbe(input)).rejects.toThrow(
			/changed/,
		);
		await expect(client.redeemMachineIdentityProbe(input)).resolves.toEqual({
			...identity,
			exampleArgs: args,
		});
		await expect(client.redeemMachineIdentityProbe(input)).rejects.toThrow(
			/expired or was already used/,
		);
	});

	it("requires a machine scope and active matching credential before initiating a probe", async () => {
		activeMachineOn("server");
		const client = machineClient("connections.execute");
		await expect(
			client.prepareMachineIdentityProbe(prepareInput),
		).resolves.toEqual({ receiptId });
		expect(mocks.machineAuthIssue).toHaveBeenCalledTimes(1);
		await expect(
			machineClient("connections.read").prepareMachineIdentityProbe(
				prepareInput,
			),
		).rejects.toThrow(/connections.execute/);
		activeMachineOn("other");
		await expect(
			client.prepareMachineIdentityProbe(prepareInput),
		).rejects.toThrow(/unavailable/);
	});

	it.each([
		["fetch", () => new Promise<Response>(() => {})],
		["response body", async () => new Response(new ReadableStream())],
	])(
		"returns SERVICE_UNAVAILABLE when MCP stalls on %s",
		async (_stage, stall) => {
			activeMachineOn("server");
			const started = Promise.withResolvers<AbortSignal>();
			const client = machineClient("connections.execute", (request) => {
				started.resolve(request.signal);
				return stall();
			});
			vi.useFakeTimers();
			try {
				const probe = client.prepareMachineIdentityProbe(prepareInput);
				const signal = await Promise.race([
					started.promise,
					probe.then(() => {
						throw new Error("The probe finished before calling MCP");
					}),
				]);
				const unavailable = expect(probe).rejects.toMatchObject({
					code: "SERVICE_UNAVAILABLE",
				});

				await vi.advanceTimersByTimeAsync(2_000);
				await unavailable;
				expect(signal.aborted).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each(["null", "not JSON"])(
		"returns SERVICE_UNAVAILABLE for a 200 machine probe reply with body %s",
		async (body) => {
			activeMachineOn("server");
			const client = machineClient(
				"connections.execute",
				async () => new Response(body, { status: 200 }),
			);
			await expect(
				client.prepareMachineIdentityProbe(prepareInput),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		},
	);

	it("lists machine proof metadata only for an active owner", async () => {
		mocks.machineList.mockResolvedValue([
			{
				id: receiptId,
				profileId: "profile",
				principalId: "principal",
				sessionId: "session",
				clientRecordId: "record",
				expiresAt: "2026-10-30T12:00:00.000Z",
				accountRevisionDigest: "private",
				argsDigest: "private",
			},
		]);
		const result = await ownerClient([]).listMachineProviderProbes();
		expect(result.items).toHaveLength(1);
		expect(JSON.stringify(result)).not.toContain("private");
		mocks.member.mockResolvedValue({ status: "active", role: "member" });
		await expect(ownerClient([]).listMachineProviderProbes()).rejects.toThrow(
			/owner or admin/,
		);
	});

	it("records only the gateway-attributed active machine against the current profile", async () => {
		const { profileDigest } = await mocks.profile();
		const input = {
			organizationId: "org-1",
			principalId,
			sessionId,
			clientRecordId: "record",
			clientId: "client",
			mcpServerId: "server",
			profileId: "profile",
			profileDigest,
			exampleArgs: args,
			accountRevisionDigest: "e".repeat(64),
		};
		const client = machineClient("connections.execute");
		activeMachineOn("server");
		await expect(
			client.recordMachineProviderProbe({
				...input,
				principalId: "33333333-3333-4333-8333-333333333333",
			}),
		).rejects.toThrow(/gateway-verified/);
		mocks.activeMachine.mockResolvedValueOnce(null);
		await expect(client.recordMachineProviderProbe(input)).rejects.toThrow(
			/unavailable/,
		);
		await expect(
			client.recordMachineProviderProbe({
				...input,
				profileDigest: "f".repeat(64),
			}),
		).rejects.toThrow(/unavailable/);
		await client.recordMachineProviderProbe(input);
		expect(mocks.machineResult).toHaveBeenCalledTimes(1);
		expect(mocks.machineResult.mock.calls[0]?.[1]).toMatchObject({
			principalId,
			sessionId,
			clientRecordId: "record",
			profileId: "profile",
		});
	});

	it("requires a verified execute scope before issuing an authority receipt", async () => {
		await expect(
			ownerClient([]).probeProviderIdentityProfile(prepareInput),
		).rejects.toThrow(/connections.execute/);
		expect(mocks.issue).not.toHaveBeenCalled();
	});

	it("forbids an API key from probing or writing a result", async () => {
		const client = createRouterClient(procedures, {
			context: apiKeyContext({ scopes: ["apps:write"] }),
		});
		await expect(
			client.probeProviderIdentityProfile(prepareInput),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.profile).not.toHaveBeenCalled();
		expect(mocks.result).not.toHaveBeenCalled();
	});

	it.each(["jwt", "oidc"] as const)(
		"stores an owner-bound result from a %s scope and returns only its opaque receipt id",
		async (scopeSource) => {
			const result = await ownerClient(
				["apps:write", "connections.execute"],
				scopeSource,
			).probeProviderIdentityProfile(prepareInput);
			expect(result).toEqual({ resultReceiptId: expect.any(String) });
			const argsDigest = await canonicalDigest(args);
			expect(mocks.issue.mock.calls[0]?.[1]).toMatchObject({
				actorUserId: "owner",
				argsDigest,
			});
			expect(mocks.result.mock.calls[0]?.[1]).toMatchObject({
				actorUserId: "owner",
				argsDigest,
				accountRevisionDigest: "e".repeat(64),
			});
		},
	);

	it("service redemption rechecks active profile and owner before returning the recorded actor", async () => {
		const row = await mocks.profile();
		const receipt = {
			organizationId: "org-1",
			actorUserId: "owner",
			profileId: "profile",
			profileDigest: row.profileDigest,
		};
		mocks.redeem.mockResolvedValue(receipt);
		const client = serviceClient();
		const input = { organizationId: "org-1", receiptId, exampleArgs: args };
		await expect(client.redeemProviderIdentityProbe(input)).resolves.toEqual({
			actorUserId: "owner",
			profileId: "profile",
			exampleArgs: args,
			verifiedScopes: ["connections.execute"],
		});
		mocks.profile.mockResolvedValueOnce({
			...row,
			revokedAt: "2026-10-30T00:00:00Z",
		});
		await expect(client.redeemProviderIdentityProbe(input)).rejects.toThrow(
			/changed or was revoked/,
		);
	});
});
