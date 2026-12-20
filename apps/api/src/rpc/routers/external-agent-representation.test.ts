import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { apiKeys } from "@tedix/db/schema/api-keys";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import * as agentTables from "@tedix/db/schema/external-agent-identity";
import { createExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principals";
import { resolveCanonicalWorkParties } from "@tedix/db/queries/external-agent-identity/canonical-party";
import { recordExternalAgentReviewEvidence } from "@tedix/db/queries/external-agent-identity/review-evidence";
import type { BaseContext } from "../orpc";
import { externalAgentIdentityContractRouter } from "./external-agent-identity";

const ORG = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000099";
const NOW = "2030-01-01T00:00:00.000Z";
const HUMAN = "canonical-human";
const PROVIDER_SUBJECT = "different-provider-subject";
const author = {
	createdByType: "user" as const,
	createdById: "fixture-admin",
	createdAt: NOW,
};
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
let db: ReturnType<typeof createDbClient>;

beforeEach(async () => {
	core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG, OTHER);

	db = core.db;
});

async function seedHuman(
	overrides: Partial<typeof organizationMembers.$inferInsert> = {},
) {
	await db.insert(organizationMembers).values({
		id: "human-member",
		organizationId: ORG,
		userId: HUMAN,
		descopeUserId: PROVIDER_SUBJECT,
		email: "human@example.test",
		kind: "human",
		role: "member",
		status: "active",
		...overrides,
	});
}

function client(caller: "admin" | "member" | "agent" = "admin") {
	const agentKey = caller === "agent";
	return createRouterClient(externalAgentIdentityContractRouter, {
		context: {
			authType: agentKey ? "apikey" : "user",
			user: agentKey ? undefined : { sub: "fixture-admin" },
			userRole: agentKey ? undefined : caller,
			apiKey: agentKey
				? {
						id: "fixture-key-1",
						name: "Fixture",
						organizationId: ORG,
						scopes: ["mcp:work.read"],
					}
				: undefined,
			organizationId: ORG,
			db,
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			rateLimiter: { limit: async () => ({ success: true }) },
			url: new URL("https://api.tedix.test/rpc"),
			waitUntil: () => {},
		} as unknown as BaseContext,
	});
}
function input(i = 1, representedUserId = HUMAN) {
	return {
		organizationId: ORG,
		key: `fixture-agent-${i}`,
		displayName: `Fixture agent ${i}`,
		credentialBindingType: "github_actions_oidc" as const,
		credentialBindingId: `repo:tedix/fixture-${i}`,
		metadata: {
			platform: "codex-cloud" as const,
			representedUserId,
			allowedScopes: ["mcp:work.read"],
		},
	};
}
/** An enrolled-before-cutover principal still bound to an API key row. */
async function legacyApiKeyPrincipal(i = 1) {
	return createExternalAgentPrincipal(db, {
		id: crypto.randomUUID(),
		...input(i),
		credentialBindingType: "api_key",
		credentialBindingId: `fixture-key-${i}`,
		...author,
	});
}

async function seedSession(
	principalId: string,
	overrides: Partial<
		typeof agentTables.externalAgentSessions.$inferInsert
	> = {},
) {
	const id = crypto.randomUUID();
	await db.insert(agentTables.externalAgentSessions).values({
		id,
		organizationId: ORG,
		principalId,
		externalSessionKey: `codex:${id}`,
		harness: "codex",
		harnessVersion: "1",
		modelProvider: "fixture",
		modelId: "fixture",
		modelVersion: "1",
		identitySource: "native",
		creditEligible: true,
		startedAt: NOW,
		lastSeenAt: NOW,
		...overrides,
	});
	return id;
}

async function seedLegacyKey(organizationId: string) {
	await db.insert(apiKeys).values({
		id: "fixture-key-1",
		organizationId,
		name: "Fixture",
		keyHash: "fictional-hash",
		keyPreview: "fixture",
		status: "active",
		expiresAt: "2030-01-02T00:00:00.000Z",
	});
}

describe("represented external-agent principal", () => {
	it("enrolls a canonical human idempotently without creating a member", async () => {
		await seedHuman();
		const actor = await client().createPrincipal(input());
		expect(actor.metadata.representedUserId).toBe(HUMAN);
		expect((await client().createPrincipal(input())).id).toBe(actor.id);
		expect(
			(
				await core.engine.query(
					"SELECT count(*) AS total FROM organization_members",
				)
			).rows[0],
		).toMatchObject({ total: 1 });
	});
	it.each([
		["viewer", { role: "viewer" }, HUMAN],
		["inactive member", { status: "deactivated" }, HUMAN],
		["other organization", { organizationId: OTHER }, HUMAN],
		["nonhuman", { kind: "external_agent" }, HUMAN],
		["provider subject", {}, PROVIDER_SUBJECT],
	] as const)(
		"rejects invalid representation: %s",
		async (_, member, target) => {
			await seedHuman(member);
			await expect(
				client().createPrincipal(input(1, target)),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				(
					await core.engine.query(
						"SELECT count(*) AS total FROM external_agent_principals",
					)
				).rows[0],
			).toMatchObject({ total: 0 });
		},
	);
	it("validates representation at the database insertion boundary", async () => {
		await seedHuman({ role: "viewer" });
		await expect(legacyApiKeyPrincipal()).rejects.toMatchObject({
			reason: "binding_conflict",
		});
	});
	it("resolves retired represented agents and owner hosts to their human only within their organization", async () => {
		await seedHuman();
		const represented = await legacyApiKeyPrincipal();
		const owner = await createExternalAgentPrincipal(db, {
			id: crypto.randomUUID(),
			organizationId: ORG,
			key: "legacy-owner",
			displayName: "Owner host",
			credentialBindingType: "owner_user",
			credentialBindingId: HUMAN,
			...author,
			createdById: HUMAN,
		});
		await core.engine.exec(
			"UPDATE external_agent_principals SET status='retired'",
		);
		const parties = [represented, owner].map(({ id }) => ({
			type: "external_agent" as const,
			id,
		}));
		await expect(
			resolveCanonicalWorkParties(db, {
				organizationId: ORG,
				parties,
			}),
		).resolves.toEqual(
			new Map([
				[`external_agent:${represented.id}`, `user:${HUMAN}`],
				[`external_agent:${owner.id}`, `user:${HUMAN}`],
			]),
		);
		await expect(
			resolveCanonicalWorkParties(db, {
				organizationId: OTHER,
				parties,
			}),
		).resolves.toEqual(new Map());
	});
	it("rejects a sibling agent's review of the represented user's execution", async () => {
		await seedHuman();
		const a = await legacyApiKeyPrincipal();
		const b = await legacyApiKeyPrincipal(2);
		const aSession = await seedSession(a.id);
		const bSession = await seedSession(b.id);
		const proof = crypto.randomUUID();
		const context = {
			taskFamily: "fixture",
			repositoryKey: "fixture/repo",
			repositoryVersion: "fictional-sha",
			riskLevel: "low" as const,
			environment: "test",
		};
		await db.insert(agentTables.externalAgentAttributions).values({
			id: proof,
			organizationId: ORG,
			principalId: a.id,
			sessionId: aSession,
			targetType: "commit",
			targetId: "fictional-sha",
			role: "executor",
			metadata: {
				provenanceCertification: { source: "work_item_attempt" },
				reputationContext: context,
			},
			occurredAt: NOW,
		});
		await expect(
			recordExternalAgentReviewEvidence(db, {
				id: crypto.randomUUID(),
				organizationId: ORG,
				executionAttributionId: proof,
				reviewerPrincipalType: "external_agent",
				reviewerPrincipalId: b.id,
				reviewerSessionId: bSession,
				context,
				outcome: "success",
				score: 1,
				policyViolationSeverity: 0,
				reviewMethod: "fixture",
				evidenceRefs: ["output://fictional-proof"],
				occurredAt: NOW,
			}),
		).rejects.toMatchObject({
			reason: "review_conflict",
			message: expect.stringContaining("own party"),
		});
	});
	it("projects enrollment fields, legacy key expiry, and latest-session activity", async () => {
		await seedHuman();
		const actor = await legacyApiKeyPrincipal();
		await seedLegacyKey(ORG);
		await seedSession(actor.id);
		await seedSession(actor.id, {
			startedAt: "2030-01-01T00:01:00.000Z",
			lastSeenAt: "2030-01-01T00:02:00.000Z",
		});
		const [row] = await client().listPrincipals({ organizationId: ORG });
		expect(row).toMatchObject({
			platform: "codex-cloud",
			representedUserId: HUMAN,
			allowedScopes: ["mcp:work.read"],
			expiresAt: "2030-01-02T00:00:00.000Z",
			lastSeenAt: "2030-01-01T00:02:00.000Z",
		});
	});
	it("pages through every principal status in the admin's organization", async () => {
		await db.insert(agentTables.externalAgentPrincipals).values(
			(
				[
					["agent-a", "active", ORG],
					["agent-b", "suspended", ORG],
					["agent-b-other", "active", OTHER],
					["agent-c", "retired", ORG],
				] as const
			).map(([key, status, organizationId]) => ({
				id: crypto.randomUUID(),
				organizationId,
				key,
				displayName: key,
				status,
				credentialBindingType: "github_actions_oidc",
				credentialBindingId: key,
				...author,
				updatedAt: NOW,
			})),
		);

		const request = { organizationId: ORG, limit: 2 };
		const first = await client().listPrincipalStatusPage(request);
		expect(first.items.map((row) => row.key)).toEqual(["agent-a", "agent-b"]);
		expect(first.nextAfterKey).toBe("agent-b");
		const nextRequest = { ...request, afterKey: first.nextAfterKey! };
		const second = await client().listPrincipalStatusPage(nextRequest);
		expect(second.items.map((row) => row.key)).toEqual(["agent-c"]);
		expect(second.nextAfterKey).toBeNull();
		await expect(
			client().listPrincipalStatusPage({
				...nextRequest,
				organizationId: OTHER,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it.each(["member", "agent"] as const)(
		"denies governance to a %s even when the represented human is an owner",
		async (caller) => {
			await seedHuman({ role: "owner" });
			await legacyApiKeyPrincipal();
			await expect(
				client(caller).createPrincipal(input(2)),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				client(caller).listPrincipalStatusPage({ organizationId: ORG }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		},
	);
	it("does not project another organization's key or session details", async () => {
		await seedHuman();
		const actor = await legacyApiKeyPrincipal();
		await seedLegacyKey(OTHER);
		await expect(
			seedSession(actor.id, { organizationId: OTHER }),
		).rejects.toMatchObject({
			cause: { constraint: "fk_external_agent_session_principal_org" },
		});
		const foreignAgent = await createExternalAgentPrincipal(db, {
			id: crypto.randomUUID(),
			...input(2),
			organizationId: OTHER,
			credentialBindingType: "api_key",
			credentialBindingId: "fixture-foreign-key",
			metadata: {},
			...author,
		});
		await seedSession(foreignAgent.id, { organizationId: OTHER });
		const [row] = await client().listPrincipals({ organizationId: ORG });
		expect(row).toMatchObject({
			id: actor.id,
			expiresAt: null,
			lastSeenAt: null,
		});
	});
});
