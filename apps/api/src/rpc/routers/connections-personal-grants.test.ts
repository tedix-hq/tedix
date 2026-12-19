import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	getConnectionConsumerGrants,
	setConnectionConsumerGrants,
} from "@tedix/db/queries/organizations/provider-settings";
import {
	getPersonalConnectionConsumerGrants,
	setPersonalConnectionConsumerGrants,
} from "@tedix/db/queries/personal-connection-grants";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { ConnectionConsumerGrants } from "@tedix/api-contract/schemas/connection-credentials";
import { resolveCredentialChain } from "./connections/policy-resolution";
import type { BaseContext } from "../orpc";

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
createMigratedSqlite().close();
function fixture(scope: "user" | "tenant" = "user") {
	const sqlite = createMigratedSqlite();
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('org-1','Example','example'),('org-2','Other','other');
 INSERT INTO users(id,email) VALUES('owner','owner@example.test'),('other','other@example.test');
 INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role) VALUES
 ('member-1','org-1','owner-sub','owner','owner@example.test','active','owner'),
 ('member-2','org-1','other-sub','other','other@example.test','active','member');`);
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug,owner_user_id) VALUES(?,'org-1','Research','research','owner-sub')",
		)
		.run(tediId);
	sqlite
		.prepare(
			"INSERT INTO skill_entries(id,organization_id,title,content,revision) VALUES(?,'org-1','Research sources','Read sources',2)",
		)
		.run(skillId);
	const db = createDbClient(createD1Facade(sqlite));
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
	const cards = () =>
		sqlite
			.prepare("SELECT * FROM work_interactions WHERE org_id='org-1'")
			.all();
	const card = () => {
		const row = cards()[0]!;
		return { id: String(row.id), version: Number(row.version) };
	};
	const respond = (
		kind: "handoff_accepted" | "handoff_declined" = "handoff_accepted",
		user = "owner",
	) =>
		respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org-1",
			interactionId: card().id,
			expectedVersion: card().version,
			responder: { type: "user", id: user },
			responseKind: kind,
			body: kind === "handoff_accepted" ? "Approve" : "Decline",
			resolvesRequest: true,
			now: new Date().toISOString(),
		});
	return { sqlite, db, fetch, context, args, set, read, cards, card, respond };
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
			const f = fixture();
			f.context.tediId = undefined;
			await f.set({ mode: "all" });
			const result = await resolveCredentialChain(f.context, {
				...f.args,
				scope: "hybrid",
				preference,
				callerUserId: "owner-sub",
			});
			expect(result.selectedCredential).toEqual({
				organizationId: "org-1",
				providerId: "example",
				...expected,
			});
			expect(JSON.stringify(result.selectedCredential)).not.toContain("opaque");
			expect(result.selectedCredential).not.toHaveProperty(
				"connectionInstanceId",
			);
		},
	);

	it("records the fallback target after the first hybrid credential is absent", async () => {
		const f = fixture();
		f.context.tediId = undefined;
		await f.set({ mode: "all" });
		f.fetch.mockResolvedValueOnce(
			Response.json({ errorCode: "missing" }, { status: 404 }),
		);
		const result = await resolveCredentialChain(f.context, {
			...f.args,
			scope: "hybrid",
			preference: "user-first",
			callerUserId: "owner-sub",
		});
		expect(result.selectedCredential).toEqual({
			organizationId: "org-1",
			providerId: "example",
			scope: "tenant",
		});
	});

	it("does not fetch a default credential when the requested personal account is unowned", async () => {
		const f = fixture();
		f.context.tediId = undefined;
		await expect(
			resolveCredentialChain(f.context, {
				...f.args,
				scope: "user",
				callerUserId: "owner-sub",
				connectionInstanceId: instanceId,
				requireExactAccount: true,
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Selected personal account not found",
		});
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("records the verified named account without exposing its vault ID or subject", async () => {
		const f = fixture("tenant");
		f.context.tediId = undefined;
		f.context.env.SECRETS_MASTER_KEY = "test-key-not-production";
		f.sqlite
			.prepare(
				"INSERT INTO connection_instances(id,owner_user_id,organization_id,provider_id,label,token_ids,token_sub,created_at,updated_at) VALUES(?,'owner-sub','org-1','example','Example',?,?,'2026-01-01','2026-01-01')",
			)
			.run(instanceId, JSON.stringify(["vault-grant"]), "provider-subject");
		let grant = "vault-grant";
		let subject = "provider-subject";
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
		const result = await resolveCredentialChain(f.context, {
			...f.args,
			connectionInstanceId: instanceId,
		});
		expect(result.selectedCredential).toEqual({
			organizationId: "org-1",
			providerId: "example",
			scope: "tenant",
			connectionInstanceId: instanceId,
			accountRevisionDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(JSON.stringify(result.selectedCredential)).not.toMatch(
			/opaque|vault-grant|provider-subject/,
		);
		grant = "rotated-grant";
		const rotated = await resolveCredentialChain(f.context, {
			...f.args,
			connectionInstanceId: instanceId,
		});
		expect(rotated.selectedCredential.accountRevisionDigest).toBeUndefined();
		const repinned = await resolveCredentialChain(f.context, {
			...f.args,
			connectionInstanceId: instanceId,
		});
		expect(repinned.selectedCredential.accountRevisionDigest).toMatch(
			/^[0-9a-f]{64}$/,
		);
		expect(repinned.selectedCredential.accountRevisionDigest).not.toBe(
			result.selectedCredential.accountRevisionDigest,
		);
		f.context.env.SECRETS_MASTER_KEY = "";
		const noKey = await resolveCredentialChain(f.context, {
			...f.args,
			connectionInstanceId: instanceId,
		});
		expect(noKey.selectedCredential.accountRevisionDigest).toBeUndefined();
		subject = "different-account";
		await expect(
			resolveCredentialChain(f.context, {
				...f.args,
				connectionInstanceId: instanceId,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		f.context.env.SECRETS_MASTER_KEY = "test-key-not-production";
		subject = "";
		f.sqlite
			.prepare("UPDATE connection_instances SET token_sub = NULL WHERE id = ?")
			.run(instanceId);
		const noSubject = await resolveCredentialChain(f.context, {
			...f.args,
			connectionInstanceId: instanceId,
		});
		expect(noSubject.selectedCredential.accountRevisionDigest).toBeUndefined();
	});

	describe("a personal account pinned on a shared app", () => {
		const pinOwnerAccount = (f: ReturnType<typeof fixture>) => {
			f.sqlite
				.prepare(
					"INSERT INTO connection_instances(id,owner_user_id,organization_id,provider_id,label,token_ids,token_sub,created_at,updated_at) VALUES(?,'owner-sub',NULL,'example','Owner',?,?,'2026-01-01','2026-01-01')",
				)
				.run(instanceId, JSON.stringify(["vault-grant"]), "owner-subject");
			const requests: Record<string, unknown>[] = [];
			f.fetch.mockImplementation(async (_input, init) => {
				const body = JSON.parse(String(init?.body ?? "{}")) as Record<
					string,
					unknown
				>;
				requests.push(body);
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
			return requests;
		};

		it("uses an owned account directly for the owner and an attributed owner-host session, while requiring a grant for external agents", async () => {
			const f = fixture();
			f.context.tediId = undefined;
			f.context.serviceBindingPrincipal = "mcp-edge";
			f.context.gatewayEndUserId = "owner-sub";
			f.context.headers.set("X-Tedix-Caller-Type", "mcp-edge-personal-owner");
			pinOwnerAccount(f);
			const args = {
				...f.args,
				ownerUserId: undefined,
				callerUserId: "owner-sub",
				connectionInstanceId: instanceId,
			};
			const result = await resolveCredentialChain(f.context, args);
			expect(result.selectedCredential).toMatchObject({
				scope: "user",
				userId: "owner-sub",
				connectionInstanceId: instanceId,
			});
			f.context.ownerHostSessionId = "owner-host-session";
			await expect(
				resolveCredentialChain(f.context, args),
			).resolves.toMatchObject({
				selectedCredential: {
					scope: "user",
					userId: "owner-sub",
					connectionInstanceId: instanceId,
				},
			});
			f.context.ownerHostSessionId = undefined;
			f.context.externalAgentPrincipalId = "external-agent-1";
			await expect(
				resolveCredentialChain(f.context, args),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		});

		it("uses another member's own default account instead of failing", async () => {
			const f = fixture();
			f.context.tediId = undefined;
			f.context.authType = "user";
			f.context.descopeUserId = "other-sub";
			const requests = pinOwnerAccount(f);
			const result = await resolveCredentialChain(f.context, {
				...f.args,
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
			expect(requests.map((body) => body.userId)).toEqual(["other-sub"]);
			expect(requests[0]).not.toHaveProperty("externalIdentifier");
		});

		it("names the real cause when a tedi reads a pinned account it cannot use", async () => {
			const f = fixture();
			pinOwnerAccount(f);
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
	const f = fixture();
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

describe.each(["user", "tenant"] as const)(
	"%s connection access requests",
	(scope) => {
		it("refuses before vault access, dedupes concurrent retries, and adds only the approved tedi", async () => {
			const f = fixture(scope);
			if (scope === "tenant") await f.set();
			const results = await Promise.allSettled([
				resolveCredentialChain(f.context, f.args),
				resolveCredentialChain(f.context, f.args),
			]);
			expect(
				results.every(
					(result) =>
						result.status === "rejected" && result.reason.code === "FORBIDDEN",
				),
			).toBe(true);
			expect(f.fetch).not.toHaveBeenCalled();
			expect(f.cards()).toHaveLength(1);
			expect(f.cards()[0]).toMatchObject({
				target_id: "owner",
				kind: "handoff",
			});
			await expect(f.respond("handoff_accepted", "other")).rejects.toThrow(
				"not the request target",
			);
			await f.respond();
			expect(await f.read()).toEqual({ ...denied, tediIds: [tediId] });
			await expect(
				resolveCredentialChain(f.context, f.args),
			).resolves.toMatchObject({ accessToken: "opaque" });
			await expect(f.respond()).rejects.toThrow();
			expect(await f.read()).toEqual({ ...denied, tediIds: [tediId] });
		});
		it("keeps a declined request blocked without creating another card", async () => {
			const f = fixture(scope);
			await f.set();
			await expect(
				resolveCredentialChain(f.context, f.args),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await f.respond("handoff_declined");
			await expect(
				resolveCredentialChain(f.context, f.args),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await f.read()).toEqual(denied);
			expect(f.cards()).toHaveLength(1);
			expect(f.fetch).not.toHaveBeenCalled();
		});
		it("approves only the exact verified skill revision and preserves other grants", async () => {
			const f = fixture(scope);
			await f.set();
			f.context.headers.set("X-Tedix-Skill-Run-Id", "run-1");
			vi.mocked(getSkillRun).mockResolvedValue({
				tediId,
				skillId,
				skillRevision: 2,
				status: "running",
			} as Awaited<ReturnType<typeof getSkillRun>>);
			await expect(
				resolveCredentialChain(f.context, f.args),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			const other = "00000000-0000-4000-8000-000000000004";
			await f.set({ ...denied, tediIds: [other] });
			await f.respond();
			expect(await f.read()).toEqual({
				...denied,
				tediIds: [other],
				skills: [{ id: skillId, revision: 2 }],
			});
			await expect(
				resolveCredentialChain(f.context, f.args),
			).resolves.toMatchObject({ accessToken: "opaque" });
			vi.mocked(getSkillRun).mockResolvedValue({
				tediId,
				skillId,
				skillRevision: 3,
				status: "running",
			} as Awaited<ReturnType<typeof getSkillRun>>);
			f.fetch.mockClear();
			await expect(
				resolveCredentialChain(f.context, f.args),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(f.fetch).not.toHaveBeenCalled();
			expect(f.cards()).toHaveLength(2);
		});
		it("checks named accounts and both provider policies on labeled lookups", async () => {
			const f = fixture(scope);
			f.sqlite
				.prepare(
					"INSERT INTO connection_instances(id,owner_user_id,organization_id,provider_id,label,token_ids,created_at,updated_at) VALUES(?,'owner-sub',?,'example','Sources','[]','2026-01-01','2026-01-01')",
				)
				.run(instanceId, scope === "user" ? null : "org-1");
			await f.set(denied, instanceId);
			await expect(
				resolveCredentialChain(f.context, {
					...f.args,
					connectionInstanceId: instanceId,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(f.cards()).toHaveLength(1);
			await f.respond();
			expect(await f.read(instanceId)).toEqual({
				...denied,
				tediIds: [tediId],
			});
			expect(await f.read()).toEqual(
				scope === "user" ? { ...denied, tediIds: [tediId] } : { mode: "all" },
			);
			await f.set(denied, undefined, "example-project");
			await expect(
				resolveCredentialChain(f.context, { ...f.args, label: "project" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(f.fetch).not.toHaveBeenCalled();
		});
	},
);

it("isolates personal policies by owner and organization, including JSON path characters", async () => {
	const f = fixture();
	await setPersonalConnectionConsumerGrants(
		f.db,
		"owner",
		"org-1",
		'example."quoted"',
		{ mode: "all" },
	);
	expect(
		await getPersonalConnectionConsumerGrants(
			f.db,
			"owner",
			"org-1",
			'example."quoted"',
		),
	).toEqual({ mode: "all" });
	expect(
		await getPersonalConnectionConsumerGrants(
			f.db,
			"other",
			"org-1",
			'example."quoted"',
		),
	).toEqual(denied);
	expect(
		await getPersonalConnectionConsumerGrants(
			f.db,
			"owner",
			"org-2",
			'example."quoted"',
		),
	).toEqual(denied);
	expect(
		await getConnectionConsumerGrants(f.db, "org-1", 'example."quoted"'),
	).toEqual({ mode: "all" });
});

it.each(["user", "tenant"] as const)(
	"rejects a retired consumer when approving a %s request",
	async (scope) => {
		const f = fixture(scope);
		await f.set();
		await expect(
			resolveCredentialChain(f.context, f.args),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		f.sqlite
			.prepare(
				"UPDATE tedis SET retired_at='2026-10-27T00:00:00.000Z' WHERE id=?",
			)
			.run(tediId);
		await expect(f.respond()).rejects.toThrow();
		expect(await f.read()).toEqual(denied);
		expect(f.cards()[0]!.status).toBe("open");
	},
);

it("rolls back the approval if persisting the personal grant fails", async () => {
	const f = fixture();
	await f.set();
	await expect(resolveCredentialChain(f.context, f.args)).rejects.toMatchObject(
		{ code: "FORBIDDEN" },
	);
	f.sqlite.exec(
		"CREATE TEMP TRIGGER reject_grant BEFORE UPDATE OF metadata ON users BEGIN SELECT RAISE(ABORT,'storage failure'); END",
	);
	await expect(f.respond()).rejects.toThrow(
		"Could not save interaction response",
	);
	expect(await f.read()).toEqual(denied);
	expect(f.cards()[0]!.status).toBe("open");
	expect(
		f.sqlite
			.prepare("SELECT count(*) AS n FROM work_interaction_responses")
			.get()!.n,
	).toBe(0);
});

it("uses the authorized organization account when the preferred personal account is absent", async () => {
	const f = fixture();
	f.context.tediId = undefined;
	f.context.ownerHostSessionId = "host-session";
	f.fetch.mockResolvedValueOnce(
		Response.json({ errorCode: "E151103" }, { status: 401 }),
	);
	const result = await resolveCredentialChain(f.context, {
		...f.args,
		scope: "hybrid",
		callerUserId: "owner-sub",
	});
	expect(result.selectedCredential.scope).toBe("tenant");
	expect(f.fetch).toHaveBeenCalledTimes(2);
});

it.each([
	["present", () => Response.json({ token: { accessToken: "opaque" } })],
	["unavailable", () => Response.json({}, { status: 503 })],
])(
	"keeps the denial when the personal credential is %s",
	async (_, response) => {
		const f = fixture();
		f.fetch.mockResolvedValueOnce(response());
		await expect(
			resolveCredentialChain(f.context, {
				...f.args,
				scope: "hybrid",
				preference: "user-first",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(f.fetch).toHaveBeenCalledTimes(1);
	},
);

it("still requires organization permission after a confirmed personal miss", async () => {
	const f = fixture();
	await setConnectionConsumerGrants(f.db, "org-1", "example", denied);
	f.fetch.mockResolvedValueOnce(
		Response.json({ errorCode: "E151103" }, { status: 401 }),
	);
	await expect(
		resolveCredentialChain(f.context, { ...f.args, scope: "hybrid" }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(f.fetch).toHaveBeenCalledTimes(1);
});

it("lets a member choose only their own personal grants and refuses machine edits", async () => {
	const { createRouterClient } = await import("@orpc/server");
	const { userContext, apiKeyContext } = await import("../test-context");
	const { getConsumerGrants, setConsumerGrants } =
		await import("./connections/consumer-grants");
	const f = fixture();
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
	await client("owner").setConsumerGrants({
		providerId: "example",
		scope: "user",
		policy: denied,
	});
	expect(
		await client("owner").getConsumerGrants({
			providerId: "example",
			scope: "user",
		}),
	).toEqual(denied);
	expect(
		await client("other").getConsumerGrants({
			providerId: "example",
			scope: "user",
		}),
	).toEqual(denied);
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
		machine.setConsumerGrants({
			providerId: "example",
			scope: "user",
			policy: { mode: "all" },
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it.each(["user", "tenant"] as const)(
	"records one audit row when setting %s connection grants",
	async (scope) => {
		const { createRouterClient } = await import("@orpc/server");
		const { userContext } = await import("../test-context");
		const { setConsumerGrants } = await import("./connections/consumer-grants");
		const f = fixture(scope);
		f.sqlite
			.prepare(
				"INSERT INTO connection_instances(id,owner_user_id,organization_id,provider_id,label,token_ids,created_at,updated_at) VALUES(?,'owner-sub',?,'example','Sources','[]','2026-01-01','2026-01-01')",
			)
			.run(instanceId, scope === "user" ? null : "org-1");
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

		await client.setConsumerGrants({
			providerId: "example",
			scope: scope === "user" ? "user" : undefined,
			connectionInstanceId: instanceId,
			policy: denied,
		});
		expect(await f.read(instanceId)).toEqual(denied);
		expect(
			f.sqlite
				.prepare(
					`SELECT organization_id, actor_id, actor_type, resource_id,
						json_extract(metadata, '$.providerId') AS provider_id,
						json_extract(metadata, '$.scope') AS scope
					FROM audit_events WHERE action = 'connection.consumer_grants_updated'`,
				)
				.all(),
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
		const f = fixture(scope);
		f.sqlite
			.prepare(
				"INSERT INTO connection_instances(id,owner_user_id,organization_id,provider_id,label,token_ids,created_at,updated_at) VALUES(?,'owner-sub',?,'example','Sources','[]','2026-01-01','2026-01-01')",
			)
			.run(instanceId, scope === "user" ? null : "org-1");
		await f.set(denied, instanceId);
		await expect(
			resolveCredentialChain(f.context, {
				...f.args,
				connectionInstanceId: instanceId,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		f.sqlite
			.prepare(
				"UPDATE connection_instances SET owner_user_id='other-sub' WHERE id=?",
			)
			.run(instanceId);
		await expect(f.respond()).rejects.toThrow("ownership changed");
		expect(await f.read(instanceId)).toEqual(denied);
	},
);

it("enforces grants at direct named personal credential fetches", async () => {
	const { fetchNamedConnection } =
		await import("./connections/connection-candidates");
	const f = fixture();
	f.sqlite
		.prepare(
			"INSERT INTO connection_instances(id,owner_user_id,provider_id,label,token_ids,created_at,updated_at) VALUES(?,'owner-sub','example','Sources','[]','2026-01-01','2026-01-01')",
		)
		.run(instanceId);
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
	expect(f.cards()).toHaveLength(1);
});

it("keeps a request open when the owner's selected-consumer list is full", async () => {
	const f = fixture();
	const tediIds = Array.from(
		{ length: 100 },
		(_, i) => `00000000-0000-4000-8000-${String(i + 10).padStart(12, "0")}`,
	);
	await f.set({ ...denied, tediIds });
	await expect(resolveCredentialChain(f.context, f.args)).rejects.toMatchObject(
		{ code: "FORBIDDEN" },
	);
	await expect(f.respond()).rejects.toThrow("resolution race");
	expect(await f.read()).toEqual({ ...denied, tediIds });
	expect(f.cards()[0]!.status).toBe("open");
});
