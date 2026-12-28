import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	getConnectionConsumerGrants,
	setConnectionConsumerGrants,
} from "@tedix/db/queries/organizations/provider-settings";
import {
	getPersonalConnectionConsumerGrants,
	setPersonalConnectionConsumerGrants,
} from "@tedix/db/queries/personal-connection-grants";
import { readPersonalAccountOutcomes } from "@tedix/db/queries/personal-connection-records";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { ConnectionConsumerGrants } from "@tedix/api-contract/schemas/connection-credentials";
import {
	type CredentialChainArgs,
	resolveCredentialChain,
} from "./connections/policy-resolution";
import { migratedCoreFixture } from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";
import * as consents from "./mcp-governance-skill-consents";

vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: vi.fn(),
}));
vi.mock("@tedix/db/queries/connection-providers", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/connection-providers")
	>()),
	getConnectionProviderByDescopeAppId: vi.fn(async () => ({ id: "example" })),
}));
const tediId = "00000000-0000-4000-8000-000000000001";
const skillId = "00000000-0000-4000-8000-000000000002";
const instanceId = "00000000-0000-4000-8000-000000000003";
const denied = { mode: "selected" as const, tediIds: [], skills: [] };
const allowed = { mode: "all" as const };
const personalMiss = () =>
	Response.json({ errorCode: "E151103" }, { status: 401 });

async function fixture(scope: "user" | "tenant" = "user") {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(`INSERT INTO organizations(id,name,slug) VALUES('org-1','Example','example'),('org-2','Other','other');
 INSERT INTO users(id,email) VALUES('owner','owner@example.test'),('other','other@example.test');
 INSERT INTO organization_members(id,organization_id,user_id,email,status,role) VALUES
 ('member-1','org-1','owner','owner@example.test','active','owner'),
 ('member-2','org-1','other','other@example.test','active','member');
		${signInIdentities({ owner: "owner-sub", other: "other-sub" })}`);
	await engine.query(
		"INSERT INTO tedis(id,organization_id,name,slug,owner_user_id) VALUES($1,'org-1','Research','research','owner-sub')",
		[tediId],
	);
	await engine.query(
		"INSERT INTO skill_entries(id,organization_id,title,content,revision) VALUES($1,'org-1','Research sources','Read sources',2)",
		[skillId],
	);
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation(async () =>
			Response.json({ token: { accessToken: "opaque" } }),
		);
	const context = {
		authType: "service-binding",
		organizationId: "org-1",
		db,
		env: {
			DESCOPE_PROJECT_ID: "P1",
			DESCOPE_MANAGEMENT_KEY: "K1",
			ENVIRONMENT: "test",
		},
		tediId,
		headers: new Headers(),
	} as unknown as BaseContext;
	const args = {
		organizationId: "org-1",
		descopeTenantId: "tenant-1",
		providerId: "example",
		scope,
		ownerUserId: "owner-sub",
	};
	const seedAccount = (
		tokenIds: string[] = [],
		subject: string | null = null,
		id = instanceId,
	) =>
		engine.query(
			`INSERT INTO connection_instances
				(id, owner_user_id, organization_id, provider_id, label, token_ids, token_sub, created_at, updated_at)
			 VALUES ($1, 'owner-sub', $2, 'example', 'Sources', $3, $4, '2026-01-01', '2026-01-01')`,
			[
				id,
				scope === "user" ? null : "org-1",
				JSON.stringify(tokenIds),
				subject,
			],
		);
	const resolve = (overrides?: Partial<CredentialChainArgs>) =>
		resolveCredentialChain(context, { ...args, ...overrides });
	const set = (
		policy: ConnectionConsumerGrants = denied,
		account?: string,
		provider = "example",
	) =>
		scope === "user"
			? setPersonalConnectionConsumerGrants(
					db,
					"owner",
					"org-1",
					provider,
					policy,
					account,
				)
			: setConnectionConsumerGrants(db, "org-1", provider, policy, account);
	const read = (account?: string) =>
		scope === "user"
			? getPersonalConnectionConsumerGrants(
					db,
					"owner",
					"org-1",
					"example",
					account,
				)
			: getConnectionConsumerGrants(db, "org-1", "example", account);
	const cards = async () =>
		(
			await engine.query(
				"SELECT * FROM work_interactions WHERE org_id='org-1' ORDER BY created_at, id",
			)
		).rows;
	const respond = async (
		kind: "handoff_accepted" | "handoff_declined" = "handoff_accepted",
		user = "owner",
	) => {
		const row = (await cards())[0]!;
		return respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org-1",
			interactionId: String(row.id),
			expectedVersion: Number(row.version),
			responder: { type: "user", id: user },
			responseKind: kind,
			body: kind === "handoff_accepted" ? "Approve" : "Decline",
			resolvesRequest: true,
			now: new Date().toISOString(),
		});
	};
	return {
		engine,
		db,
		fetch,
		context,
		resolve,
		seedAccount,
		set,
		read,
		cards,
		respond,
	};
}
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(getSkillRun).mockReset();
});

describe("credential selection identity", () => {
	it.each([
		{
			preference: "user-first" as const,
			expected: { scope: "user", userId: "owner-sub" },
		},
		{ preference: "tenant-first" as const, expected: { scope: "tenant" } },
	])(
		"records the actual hybrid winner for $preference",
		async ({ preference, expected }) => {
			const f = await fixture();
			f.context.tediId = undefined;
			await f.set(allowed);
			const result = await f.resolve({
				scope: "hybrid",
				preference,
				callerUserId: "owner-sub",
			});
			expect(result.selectedCredential).toEqual({
				organizationId: "org-1",
				providerId: "example",
				...expected,
			});
		},
	);

	it("records the organization account after the preferred personal account is absent", async () => {
		const f = await fixture();
		// This organization's personal key, then a plain personal grant.
		f.fetch
			.mockResolvedValueOnce(personalMiss())
			.mockResolvedValueOnce(personalMiss());
		const result = await f.resolve({
			scope: "hybrid",
			preference: "user-first",
			callerUserId: "owner-sub",
		});
		expect(result.selectedCredential).toEqual({
			organizationId: "org-1",
			providerId: "example",
			scope: "tenant",
		});
		expect(f.fetch).toHaveBeenCalledTimes(3);
	});

	it.each([
		{ scope: "user", organizationId: "org-1", callerUserId: "other-sub" },
		{ scope: "tenant", organizationId: "org-2", callerUserId: "owner-sub" },
	] as const)(
		"refuses a foreign $scope account before vault access",
		async (selection) => {
			const f = await fixture(selection.scope);
			await f.seedAccount();
			f.context.tediId = undefined;
			f.context.organizationId = selection.organizationId;
			await expect(
				f.resolve({
					...selection,
					connectionInstanceId: instanceId,
					requireExactAccount: true,
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(f.fetch).not.toHaveBeenCalled();
		},
	);

	it("records the verified named account without exposing its vault ID or subject", async () => {
		const f = await fixture("tenant");
		f.context.tediId = undefined;
		f.context.env.SECRETS_MASTER_KEY = "test-key-not-production";
		let grant = "vault-grant";
		let subject = "provider-subject";
		await f.seedAccount([grant], subject);
		f.fetch.mockImplementation(async () =>
			Response.json({
				token: {
					id: grant,
					accessToken: "opaque",
					appId: "example",
					tenantId: "tenant-1",
					externalIdentifier: `tedix_${instanceId}`,
					tokenSub: subject,
				},
			}),
		);
		const resolveNamed = () => f.resolve({ connectionInstanceId: instanceId });
		const result = await resolveNamed();
		expect(result.selectedCredential).toEqual({
			organizationId: "org-1",
			providerId: "example",
			scope: "tenant",
			connectionInstanceId: instanceId,
			accountRevisionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		grant = "rotated-grant";
		const rotated = await resolveNamed();
		expect(rotated.selectedCredential.accountRevisionDigest).toBeUndefined();
		const repinned = await resolveNamed();
		expect(repinned.selectedCredential.accountRevisionDigest).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(repinned.selectedCredential.accountRevisionDigest).not.toBe(
			result.selectedCredential.accountRevisionDigest,
		);
		f.context.env.SECRETS_MASTER_KEY = "";
		const noKey = await resolveNamed();
		expect(noKey.selectedCredential.accountRevisionDigest).toBeUndefined();
		subject = "different-account";
		await expect(resolveNamed()).rejects.toMatchObject({ code: "CONFLICT" });
		f.context.env.SECRETS_MASTER_KEY = "test-key-not-production";
		subject = "";
		await f.engine.query(
			"UPDATE connection_instances SET token_sub = NULL WHERE id = $1",
			[instanceId],
		);
		const noSubject = await resolveNamed();
		expect(noSubject.selectedCredential.accountRevisionDigest).toBeUndefined();
	});

	it("records an expired named shared account until it works again", async () => {
		const f = await fixture("tenant");
		f.context.tediId = undefined;
		await f.seedAccount(["vault-grant"], "provider-subject");
		let expiry = "1000";
		f.fetch.mockImplementation(async () =>
			Response.json({
				token: {
					id: "vault-grant",
					accessToken: "opaque",
					accessTokenExpiry: expiry,
					appId: "example",
					tenantId: "tenant-1",
					externalIdentifier: `tedix_${instanceId}`,
					tokenSub: "provider-subject",
				},
			}),
		);
		const problem = async () =>
			(await f.engine.query("SELECT problem FROM connection_instances")).rows;
		const resolveNamed = () => f.resolve({ connectionInstanceId: instanceId });
		await expect(resolveNamed()).rejects.toMatchObject({
			code: "UNPROCESSABLE_CONTENT",
		});
		expect(await problem()).toEqual([{ problem: "expired" }]);
		expiry = "4102444800";
		await resolveNamed();
		expect(await problem()).toEqual([{ problem: null }]);
	});

	it("records a missing unnamed sign-in, not one that only lacks a scope", async () => {
		const f = await fixture();
		f.context.tediId = undefined;
		await f.set(allowed);
		await f.seedAccount(["named-grant"], "owner-subject");
		const resolveUnnamed = () =>
			expect(
				f.resolve({ callerUserId: "owner-sub", scopes: ["write"] }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		const problems = async () =>
			(await readPersonalAccountOutcomes(f.context.db, "owner-sub")).problems;
		f.fetch.mockImplementation(async (input, init) =>
			new URL(new Request(input, init).url).pathname.endsWith("/latest")
				? Response.json({
						token: { id: "default", accessToken: "opaque", scopes: ["read"] },
					})
				: personalMiss(),
		);
		await resolveUnnamed();
		expect(await problems()).toEqual(new Map());
		f.fetch.mockImplementation(async () => personalMiss());
		await resolveUnnamed();
		expect(await problems()).toEqual(new Map([["example", "missing"]]));
	});

	describe("a personal account pinned on a shared app", () => {
		const pinOwnerAccount = async (f: Awaited<ReturnType<typeof fixture>>) => {
			await f.seedAccount(["vault-grant"], "owner-subject");
			f.fetch.mockImplementation(async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<
					string,
					unknown
				>;
				return Response.json({
					token: {
						id: "vault-grant",
						accessToken: "opaque",
						appId: "example",
						userId: body.userId,
						externalIdentifier: body.externalIdentifier,
						tokenSub: "owner-subject",
					},
				});
			});
		};

		it("uses an owned account directly for the owner and an attributed owner-host session, while requiring a grant for external agents", async () => {
			const f = await fixture();
			f.context.tediId = undefined;
			f.context.authType = "user";
			f.context.descopeUserId = "owner-sub";
			await pinOwnerAccount(f);
			const resolvePinned = () =>
				f.resolve({
					ownerUserId: undefined,
					callerUserId: "owner-sub",
					connectionInstanceId: instanceId,
				});
			const selectedCredential = {
				scope: "user",
				userId: "owner-sub",
				connectionInstanceId: instanceId,
			};
			await expect(resolvePinned()).resolves.toMatchObject({
				selectedCredential,
			});
			f.context.authType = "service-binding";
			f.context.descopeUserId = undefined;
			f.context.serviceBindingPrincipal = "mcp-edge";
			f.context.gatewayEndUserId = "owner-sub";
			f.context.headers.set("X-Tedix-Caller-Type", "mcp-edge-personal-owner");
			f.context.ownerHostSessionId = "owner-host-session";
			await expect(resolvePinned()).resolves.toMatchObject({
				selectedCredential,
			});
			f.context.ownerHostSessionId = undefined;
			f.context.externalAgentPrincipalId = "external-agent-1";
			f.fetch.mockClear();
			await expect(resolvePinned()).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			expect(f.fetch).not.toHaveBeenCalled();
		});

		it("uses another member's own default account instead of failing", async () => {
			const f = await fixture();
			f.context.tediId = undefined;
			f.context.authType = "user";
			f.context.descopeUserId = "other-sub";
			await pinOwnerAccount(f);
			const result = await f.resolve({
				ownerUserId: undefined,
				callerUserId: "other-sub",
				connectionInstanceId: instanceId,
			});
			expect(result.selectedCredential).toEqual({
				organizationId: "org-1",
				providerId: "example",
				scope: "user",
				userId: "other-sub",
			});
			expect(f.fetch).toHaveBeenCalled();
			for (const [, init] of f.fetch.mock.calls) {
				const request = JSON.parse(String(init?.body));
				expect(request.userId).toBe("other-sub");
				expect(request).not.toHaveProperty("externalIdentifier");
			}
		});

		it("names the real cause when a tedi reads a pinned account it cannot use", async () => {
			const f = await fixture();
			await f.seedAccount();
			const { enforceConnectionConsumerGrants } =
				await import("./connections/consumer-grant-resolution");
			await expect(
				enforceConnectionConsumerGrants(f.context, {
					organizationId: "org-1",
					providerId: "example",
					connectionInstanceId: instanceId,
					personalUserId: "other-sub",
				}),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("another person"),
			});
		});
	});
});

it("keeps verified owner consent usable without bypassing a stored consumer restriction", async () => {
	const f = await fixture();
	const { enforceConnectionConsumerGrants } =
		await import("./connections/consumer-grant-resolution");
	const input = {
		organizationId: "org-1",
		providerId: "example",
		personalUserId: "owner-sub",
	};
	await expect(
		enforceConnectionConsumerGrants(f.context, input, "verified-owner-consent"),
	).resolves.toBeUndefined();
	await f.set();
	await expect(
		enforceConnectionConsumerGrants(f.context, input, "verified-owner-consent"),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("lets a person's approved Home write use their own key that nobody else may use", async () => {
	const f = await fixture();
	Object.assign(f.context, {
		tediId: undefined,
		serviceBindingPrincipal: "mcp-edge",
		gatewayEndUserId: "owner-sub",
	});
	const lookup = () =>
		f.resolve({
			scope: "hybrid",
			ownerUserId: undefined,
			callerUserId: "owner-sub",
		});
	expect(await f.read()).toEqual(denied);
	// The person's id alone is what an agent acting for them also carries.
	await expect(lookup()).rejects.toMatchObject({
		code: "FORBIDDEN",
		data: { reason: "connection_consumer_not_granted" },
	});
	f.context.headers.set("X-Tedix-Caller-Type", "mcp-edge-personal-owner");
	await expect(lookup()).resolves.toMatchObject({
		selectedCredential: { scope: "user", userId: "owner-sub" },
	});
	expect(await f.read()).toEqual(denied);
});

it.each(["user", "tenant"] as const)(
	"adds a named %s account approval without changing another account's restrictions",
	async (scope) => {
		const f = await fixture(scope);
		const otherAccount = "00000000-0000-4000-8000-000000000005";
		await f.seedAccount();
		await f.seedAccount([], null, otherAccount);
		await f.set(denied, instanceId);
		await f.set(denied, otherAccount);
		await expect(
			f.resolve({ connectionInstanceId: instanceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).not.toHaveBeenCalled();
		await f.respond();
		const approved = { ...denied, tediIds: [tediId] };
		expect(await f.read(instanceId)).toEqual(approved);
		expect(await f.read()).toEqual(scope === "user" ? approved : allowed);
		expect(await f.read(otherAccount)).toEqual(denied);
		await expect(
			f.resolve({ connectionInstanceId: otherAccount }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).not.toHaveBeenCalled();
	},
);

it("dedupes concurrent personal access requests and gives only the owner authority to grant access", async () => {
	const f = await fixture();
	await Promise.all([
		expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" }),
		expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" }),
	]);
	expect(f.fetch).not.toHaveBeenCalled();
	expect(await f.cards()).toEqual([
		expect.objectContaining({ target_id: "owner" }),
	]);
	await expect(f.respond("handoff_accepted", "other")).rejects.toThrow(
		"not the request target",
	);
	await f.respond();
	expect(await f.read()).toEqual({ ...denied, tediIds: [tediId] });
	await expect(f.resolve()).resolves.toMatchObject({ accessToken: "opaque" });
});

it("keeps a declined personal request blocked without creating another card", async () => {
	const f = await fixture();
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	await f.respond("handoff_declined");
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await f.cards()).toHaveLength(1);
	expect(f.fetch).not.toHaveBeenCalled();
});

it("approves only the exact verified skill revision and preserves other grants", async () => {
	const f = await fixture();
	f.context.headers.set("X-Tedix-Skill-Run-Id", "run-1");
	const run = {
		tediId,
		skillId,
		skillRevision: 2,
		status: "running",
	} as NonNullable<Awaited<ReturnType<typeof getSkillRun>>>;
	vi.mocked(getSkillRun).mockResolvedValue(run);
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	const other = "00000000-0000-4000-8000-000000000004";
	await f.set({ ...denied, tediIds: [other] });
	await f.respond();
	expect(await f.read()).toEqual({
		...denied,
		tediIds: [other],
		skills: [{ id: skillId, revision: 2 }],
	});
	await expect(f.resolve()).resolves.toMatchObject({ accessToken: "opaque" });
	vi.mocked(getSkillRun).mockResolvedValue({ ...run, skillRevision: 3 });
	f.fetch.mockClear();
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(f.fetch).not.toHaveBeenCalled();
	expect(await f.cards()).toHaveLength(2);
});

it("enforces the labeled personal provider's policy even when the default is allowed", async () => {
	const f = await fixture();
	await f.set(allowed);
	await f.set(denied, undefined, "example-project");
	await expect(f.resolve({ label: "project" })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(f.fetch).not.toHaveBeenCalled();
});

it("isolates personal policies by owner and organization, including JSON path characters", async () => {
	const f = await fixture();
	const provider = 'example."quoted"';
	await f.set(allowed, undefined, provider);
	const read = (owner: string, org: string) =>
		getPersonalConnectionConsumerGrants(f.db, owner, org, provider);
	expect(await read("owner", "org-1")).toEqual(allowed);
	expect(await read("other", "org-1")).toEqual(denied);
	expect(await read("owner", "org-2")).toEqual(denied);
});

it("rejects a retired consumer when approving a request", async () => {
	const f = await fixture();
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	await f.engine.query(
		"UPDATE tedis SET retired_at='2026-10-27T00:00:00.000Z' WHERE id=$1",
		[tediId],
	);
	await expect(f.respond()).rejects.toThrow();
	expect(await f.read()).toEqual(denied);
	expect((await f.cards())[0]!.status).toBe("open");
});

it("rolls back the approval if persisting the personal grant fails", async () => {
	const f = await fixture();
	await f.set();
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	await f.engine.exec(`
		CREATE FUNCTION reject_grant() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'storage failure'; END $$;
		CREATE TRIGGER reject_grant BEFORE UPDATE OF metadata ON users
		FOR EACH ROW EXECUTE FUNCTION reject_grant();
	`);
	await expect(f.respond()).rejects.toThrow(
		"Could not save interaction response",
	);
	expect(await f.read()).toEqual(denied);
	expect((await f.cards())[0]!.status).toBe("open");
	expect(
		(
			await f.engine.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM work_interaction_responses",
			)
		).rows[0]!.n,
	).toBe(0);
});

it.each([
	["present", () => Response.json({ token: { accessToken: "opaque" } })],
	["unavailable", () => Response.json({}, { status: 503 })],
])(
	"keeps the denial when the personal credential is %s",
	async (_, response) => {
		const f = await fixture();
		f.fetch.mockResolvedValueOnce(response());
		await expect(
			f.resolve({
				scope: "hybrid",
				preference: "user-first",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).toHaveBeenCalledTimes(1);
	},
);

it("still requires organization permission after a confirmed personal miss", async () => {
	const f = await fixture();
	await setConnectionConsumerGrants(f.db, "org-1", "example", denied);
	f.fetch
		.mockResolvedValueOnce(personalMiss())
		.mockResolvedValueOnce(personalMiss());
	await expect(f.resolve({ scope: "hybrid" })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(f.fetch).toHaveBeenCalledTimes(2);
});

it("lets a member choose only their own personal grants and refuses machine edits", async () => {
	const { createRouterClient } = await import("@orpc/server");
	const { userContext, apiKeyContext } = await import("../test-context");
	const { getConsumerGrants, setConsumerGrants } =
		await import("./connections/consumer-grants");
	const f = await fixture();
	const client = (userId: string) =>
		createRouterClient(
			{ getConsumerGrants, setConsumerGrants },
			{
				context: userContext({
					db: f.db,
					userId,
					sub: `${userId}-sub`,
					permissions: ["apps:read"],
				}),
			},
		);
	const personal = { providerId: "example", scope: "user" as const };
	await client("owner").setConsumerGrants({ ...personal, policy: allowed });
	expect(await client("owner").getConsumerGrants(personal)).toEqual(allowed);
	expect(await client("other").getConsumerGrants(personal)).toEqual(denied);
	await expect(
		client("other").setConsumerGrants({
			providerId: "example",
			policy: denied,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const machine = createRouterClient(
		{ setConsumerGrants },
		{ context: apiKeyContext({ db: f.db, scopes: ["connections.admin"] }) },
	);
	await expect(
		machine.setConsumerGrants({ ...personal, policy: denied }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it.each(["user", "tenant"] as const)(
	"records one audit row when setting %s connection grants",
	async (scope) => {
		const { createRouterClient } = await import("@orpc/server");
		const { userContext } = await import("../test-context");
		const { setConsumerGrants } = await import("./connections/consumer-grants");
		const f = await fixture(scope);
		await f.seedAccount();
		const client = createRouterClient(
			{ setConsumerGrants },
			{
				context: userContext({
					db: f.db,
					userId: "owner",
					sub: "owner-sub",
					permissions: ["integrations:manage"],
				}),
			},
		);

		const policy = scope === "user" ? allowed : denied;
		await client.setConsumerGrants({
			providerId: "example",
			scope: scope === "user" ? "user" : undefined,
			connectionInstanceId: instanceId,
			policy,
		});
		expect(await f.read(instanceId)).toEqual(policy);
		expect(
			(
				await f.engine.query(
					`SELECT organization_id, actor_id, actor_type, resource_id,
						metadata->>'providerId' AS provider_id,
						metadata->>'scope' AS scope
					FROM audit_events WHERE action = 'connection.consumer_grants_updated'`,
				)
			).rows,
		).toEqual([
			{
				organization_id: "org-1",
				actor_id: "owner",
				actor_type: "user",
				resource_id: instanceId,
				provider_id: "example",
				scope,
			},
		]);
	},
);

it.each(["user", "tenant"] as const)(
	"rejects an approval after the %s account changes owner",
	async (scope) => {
		const f = await fixture(scope);
		await f.seedAccount();
		await f.set(denied, instanceId);
		await expect(
			f.resolve({ connectionInstanceId: instanceId }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await f.engine.query(
			"UPDATE connection_instances SET owner_user_id='other-sub' WHERE id=$1",
			[instanceId],
		);
		await expect(f.respond()).rejects.toThrow("ownership changed");
		expect(await f.read(instanceId)).toEqual(denied);
	},
);

it("enforces grants at direct named personal credential fetches", async () => {
	const { fetchNamedConnection } =
		await import("./connections/connection-candidates");
	const f = await fixture();
	await f.seedAccount();
	await f.set(denied, instanceId);
	await expect(
		fetchNamedConnection(
			f.context,
			{ userId: "owner-sub" },
			"example",
			instanceId,
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(f.fetch).not.toHaveBeenCalled();
});

it("keeps a request open when the owner's selected-consumer list is full", async () => {
	const f = await fixture();
	const tediIds = Array.from(
		{ length: 100 },
		(_, i) => `00000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`,
	);
	await f.set({ ...denied, tediIds });
	await expect(f.resolve()).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(f.respond()).rejects.toThrow("resolution race");
	expect(await f.read()).toEqual({ ...denied, tediIds });
	expect((await f.cards())[0]!.status).toBe("open");
});

it("lets an owner allow a skill tool only when the limited connection lists its tedi or revision", async () => {
	const f = await fixture("tenant");
	await f.seedAccount(["vault-grant"], "provider-subject");
	f.fetch.mockImplementation(async () =>
		Response.json({
			token: {
				id: "vault-grant",
				accessToken: "opaque",
				appId: "example",
				tenantId: "tenant-1",
				externalIdentifier: `tedix_${instanceId}`,
				tokenSub: "provider-subject",
			},
		}),
	);
	await f.engine.exec(`
		UPDATE organizations SET descope_tenant_id='tenant-1' WHERE id='org-1';
		INSERT INTO apps (id, organization_id, name, slug) VALUES ('files-app', 'org-1', 'Files', 'files');
		INSERT INTO app_tools (id, tool_type_id, title, app_id, tool_id, annotations)
		VALUES ('delete', 'fixture', 'Delete file', 'files-app', 'delete-file', '{"destructiveHint":true}');
	`);
	await f.engine.query(
		`UPDATE skill_entries SET lifecycle_state='active', files='{"scripts/workflow.ts":"export function run() {}"}', content=$1 WHERE id=$2`,
		[
			"---\ncapabilities:\n  mcp:\n    files: [delete_file]\n  expectedAnnotations:\n    destructive: true\n---",
			skillId,
		],
	);
	const context = userContext({
		db: f.context.db,
		organizationId: "org-1",
		userRole: "owner",
		userId: "owner-sub",
		sub: "owner-sub",
		env: {
			...f.context.env,
			SECRETS_MASTER_KEY: "test-key-not-production",
			MCP_SERVICE: {
				fetch: async () =>
					Response.json({
						sourceAppId: "files-app",
						sourceToolId: "delete-file",
						providerId: "example",
						connectionInstanceId: instanceId,
						requestedScopes: [],
						mountDigest: "a".repeat(64),
					}),
			},
		} as unknown as CloudflareEnv,
	});
	const owner = createRouterClient(consents, { context });
	const review = async () =>
		(await owner.listSkillToolConsents({ skillId, reviewForTedi: tediId }))
			.tools?.[0];
	const allow = () =>
		owner.issueSkillToolConsent({
			skillId,
			skillRevision: 2,
			tediId,
			namespace: "files",
			method: "delete_file",
			appSlug: "files",
			toolId: "delete-file",
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
	const selected = (tediIds: string[], revision?: number) => ({
		mode: "selected" as const,
		tediIds,
		skills: revision ? [{ id: skillId, revision }] : [],
	});
	const refusal = expect.stringContaining(
		"neither this tedi nor this skill revision is on the list",
	);

	for (const policy of [
		selected(["00000000-0000-4000-8000-000000000009"]),
		selected([], 1),
	]) {
		await f.set(policy, instanceId);
		expect(await review()).toMatchObject({
			accountRevision: null,
			accountRefusal: refusal,
		});
		await expect(allow()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: refusal,
		});
	}
	expect(f.fetch).not.toHaveBeenCalled();

	for (const policy of [selected([tediId]), selected([], 2)]) {
		await f.set(policy, instanceId);
		expect(await review()).toMatchObject({
			accountRevision: expect.stringMatching(/^[0-9a-f]{64}$/),
			accountRefusal: null,
		});
		await expect(allow()).resolves.toMatchObject({ tediId, skillRevision: 2 });
		// The same owner session still cannot use the limited connection itself.
		await expect(
			resolveCredentialChain(context, {
				organizationId: "org-1",
				descopeTenantId: "tenant-1",
				providerId: "example",
				scope: "tenant",
				callerUserId: "owner-sub",
				connectionInstanceId: instanceId,
			}),
		).rejects.toMatchObject({
			data: { reason: "connection_consumer_not_granted" },
		});
	}
	// A provider-wide limit still applies on top of the account's own list.
	await f.set();
	expect(await review()).toMatchObject({ accountRefusal: refusal });
});

it("names the personal account as the fix only when it is the caller's own", async () => {
	const f = await fixture();
	await f.set(allowed);
	f.fetch.mockImplementation(async () => personalMiss());
	for (const [callerUserId, accountScopes] of [
		["owner-sub", ["user", "tenant"]],
		["other-sub", ["tenant"]],
	] as const)
		await expect(
			f.resolve({ scope: "hybrid", callerUserId }),
		).rejects.toMatchObject({ code: "NOT_FOUND", data: { accountScopes } });
});
