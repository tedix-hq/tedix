import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { externalAgentIdentityContractRouter } from "./external-agent-identity";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { workObservationPrincipal } from "./work-items-principal";

const members = vi.hoisted(
	() =>
		new Map<
			string,
			{
				userId: string;
				status: string;
				descopeUserId: string;
				role: string;
				kind: string;
			}
		>(),
);

vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByCanonicalUserId: vi.fn(
		async (_db: unknown, organizationId: string, userId: string) =>
			members.get(`${organizationId}:${userId}`),
	),
	getMemberByUserId: vi.fn(
		async (_db: unknown, organizationId: string, subject: string) =>
			[...members.entries()].find(
				([key, member]) =>
					key.startsWith(`${organizationId}:`) &&
					member.descopeUserId === subject,
			)?.[1],
	),
}));

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER_ORG = "00000000-0000-4000-8000-000000000002";
const OWNER = "usr-owner-example";
const OTHER = "usr-other-example";

const DDL = `
CREATE TABLE external_agent_principals (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, key TEXT NOT NULL,
 display_name TEXT NOT NULL, status TEXT NOT NULL,
 credential_binding_type TEXT NOT NULL, credential_binding_id TEXT NOT NULL,
 created_by_type TEXT NOT NULL, created_by_id TEXT NOT NULL, metadata TEXT NOT NULL,
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uniq_external_agent_principal_key
 ON external_agent_principals (organization_id, key);
CREATE UNIQUE INDEX uniq_external_agent_credential_binding
 ON external_agent_principals
 (organization_id, credential_binding_type, credential_binding_id);
CREATE TABLE external_agent_sessions (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, principal_id TEXT NOT NULL,
 external_session_key TEXT NOT NULL, harness TEXT NOT NULL,
 harness_version TEXT NOT NULL, model_provider TEXT NOT NULL,
 model_id TEXT NOT NULL, model_version TEXT NOT NULL,
 identity_source TEXT NOT NULL, status TEXT NOT NULL,
 credit_eligible INTEGER NOT NULL, started_at TEXT NOT NULL,
 last_seen_at TEXT NOT NULL, ended_at TEXT, metadata TEXT NOT NULL
);
CREATE UNIQUE INDEX uniq_external_agent_session_key
 ON external_agent_sessions (organization_id, harness, external_session_key);
`;

let sqlite: DatabaseSync;

function userContext(
	userId = OWNER,
	overrides: Partial<BaseContext> = {},
): BaseContext {
	return {
		authType: "user",
		user: {
			sub: `descope-${userId}`,
			name: "Example Owner",
			email: "owner@example.test",
		} as never,
		userId,
		userRole: "member",
		organizationId: ORG,
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		rateLimiter: { limit: async () => ({ success: true }) } as RateLimit,
		url: new URL("https://api.tedix.test/rpc/externalAgentIdentity"),
		waitUntil: () => {},
		...overrides,
	} as unknown as BaseContext;
}

function client(context = userContext()) {
	return createRouterClient(externalAgentIdentityContractRouter, { context });
}

const TUPLE = {
	harness: "claude-desktop",
	harnessVersion: "1.0.0",
	modelProvider: "anthropic",
	modelId: "claude-example",
	modelVersion: "2026-10-01",
};

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite.exec(DDL);
	members.clear();
	for (const [organizationId, userId] of [
		[ORG, OWNER],
		[ORG, OTHER],
		[OTHER_ORG, OWNER],
	] as const) {
		members.set(`${organizationId}:${userId}`, {
			userId,
			status: "active",
			kind: "human",
			descopeUserId: `descope-${userId}`,
			role: "member",
		});
	}
});

describe("openOwnerHostSession", () => {
	it("creates the owner principal once and opens credit-ineligible sessions", async () => {
		const owner = client();
		const first = await owner.openOwnerHostSession(TUPLE);
		expect(first.session).toMatchObject({
			principalId: first.principal.id,
			creditEligible: false,
		});
		expect(first).not.toHaveProperty("credential");

		const second = await owner.openOwnerHostSession(TUPLE);
		expect(second.principal.id).toBe(first.principal.id);
		expect(second.session.id).not.toBe(first.session.id);
	});

	it("replays an explicit key only for the same owner and model tuple", async () => {
		const owner = client();
		const input = {
			...TUPLE,
			harness: "opencode",
			externalSessionKey: "opencode:ses_examplethread",
		};
		const { session } = await owner.openOwnerHostSession(input);
		await expect(owner.openOwnerHostSession(input)).resolves.toMatchObject({
			session: { id: session.id, externalSessionKey: input.externalSessionKey },
		});
		await expect(
			owner.openOwnerHostSession({ ...input, modelVersion: "2026-11-01" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			client(userContext(OTHER)).openOwnerHostSession(input),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			owner.openOwnerHostSession({
				...input,
				externalSessionKey: "codex:thread-1",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("requires an active human member", async () => {
		const owner = userContext();
		await expect(
			client({ ...owner, authType: "service-binding" }).openOwnerHostSession(
				TUPLE,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		members.get(`${ORG}:${OWNER}`)!.status = "suspended";
		await expect(
			client(owner).openOwnerHostSession(TUPLE),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("reserves the owner-host key prefix so a victim's key cannot be squatted", async () => {
		const admin = client(userContext(OTHER, { userRole: "owner" }));
		await expect(
			admin.createPrincipal({
				key: "Owner-Host-squat",
				displayName: "Squatter",
				credentialBindingType: "github_actions_oidc",
				credentialBindingId: "repo:example/squat:ref:refs/heads/main",
				metadata: { allowedScopes: ["mcp:work.read"] },
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("reserved for owner-host"),
		});
	});

	it("cannot create owner_user principals through createPrincipal", async () => {
		const admin = client(userContext(OWNER, { userRole: "owner" }));
		await expect(
			admin.createPrincipal({
				key: "forged-owner-host",
				displayName: "Forged",
				credentialBindingType: "owner_user" as never,
				credentialBindingId: OTHER,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

describe("owner-host Work identity", () => {
	it("binds the Work executor to the session's user and organization", async () => {
		const { principal, session } = await client().openOwnerHostSession(TUPLE);
		const binding = { ownerHostSessionId: session.id };
		const owner = userContext(OWNER, binding);
		await expect(verifiedExternalAgent(owner, ORG)).resolves.toMatchObject({
			executor: {
				type: "external_agent",
				id: principal.id,
				sessionId: session.id,
			},
			ownerBound: true,
		});
		await expect(
			verifiedExternalAgent(userContext(OTHER, binding), ORG),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			verifiedExternalAgent({ ...owner, organizationId: OTHER_ORG }, OTHER_ORG),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		await expect(
			verifiedExternalAgent({ ...owner, authType: "service-binding" }, ORG),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(workObservationPrincipal(owner, ORG)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("names the missing pieces of an incomplete gateway identity and the bootstrap command", async () => {
		const partial = userContext(OWNER, {
			externalAgentPrincipalId: "principal-example",
		});
		await expect(verifiedExternalAgent(partial, ORG)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
			message: expect.stringMatching(
				/session.*MCP credential.*`tedix agent start`/,
			),
		});
	});

	it("leaves a human caller without a session unattributed", async () => {
		await expect(verifiedExternalAgent(userContext(), ORG)).resolves.toBeNull();
	});
});

describe("resolveOwnerHostSession", () => {
	it("resolves the caller's own session for the edge preflight", async () => {
		const owner = client();
		const { session } = await owner.openOwnerHostSession(TUPLE);
		const input = { sessionId: session.id };
		await expect(owner.resolveOwnerHostSession(input)).resolves.toMatchObject({
			session: { id: session.id },
		});
		await expect(
			client(userContext(OTHER)).resolveOwnerHostSession(input),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	it("resolves only the gateway's selected organization with active owner membership", async () => {
		const { session } = await client(
			userContext(OWNER, { organizationId: OTHER_ORG }),
		).openOwnerHostSession(TUPLE);
		const input = {
			sessionId: session.id,
			candidateOrganizationIds: [ORG, OTHER_ORG],
		};
		const owner = userContext();
		await expect(
			client(owner).resolveOwnerHostSession(input),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});

		const edge = client({ ...owner, serviceBindingPrincipal: "mcp-edge" });
		await expect(edge.resolveOwnerHostSession(input)).resolves.toMatchObject({
			session: { organizationId: OTHER_ORG },
		});
		await expect(
			edge.resolveOwnerHostSession({
				...input,
				candidateOrganizationIds: [ORG],
			}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		members.delete(`${OTHER_ORG}:${OWNER}`);
		await expect(edge.resolveOwnerHostSession(input)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});
});

it("lets only a governor rename a principal without changing its key", async () => {
	const { principal } = await client().openOwnerHostSession(TUPLE);
	const input = {
		organizationId: ORG,
		principalId: principal.id,
		displayName: "Local coding agents",
	};
	await expect(
		client(userContext(OTHER)).renamePrincipal(input),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const admin = client(userContext(OWNER, { userRole: "owner" }));
	await expect(admin.renamePrincipal(input)).resolves.toMatchObject({
		key: principal.key,
		displayName: input.displayName,
	});
});
