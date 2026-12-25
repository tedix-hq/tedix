import { eq, and } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import {
	createMigratedStore,
	type MigratedStoreFixture,
} from "../test/migrated-stores";
import { connectionInstances } from "../schema/connection-instances";
import { organizations } from "../schema/organizations";
import { apiKeys } from "../schema/api-keys";
import { auditEvents } from "../schema/audit-events";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { projects } from "../schema/projects";
import { workAdmissions } from "../schema/work-factory";
import { tedis } from "../schema/tedis";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { workDue } from "../schema/work-due";
import * as external from "../schema/external-agent-identity";
import { tenantToolPolicies } from "../schema-pg/core";
import { consumeExternalAgentWorkloadToken } from "./external-agent-identity/workload-tokens";
import {
	createExternalAgentPrincipal,
	disableExternalAgentPrincipal,
	rebindExternalAgentM2mCredential,
	setExternalAgentWorkManagement,
} from "./external-agent-identity/principals";
import {
	openExternalAgentSession,
	consumeExternalAgentExchangeBudget,
	EXTERNAL_AGENT_EXCHANGES_PER_MINUTE,
	reserveExternalAgentExchangeBudget,
	resolveActiveExternalAgentSession,
} from "./external-agent-identity/sessions";
import { resolveOwnerHostSession } from "./external-agent-identity/owner-host-sessions";
import { recordVerifiedExternalAgentMcpExecution } from "./external-agent-identity/mcp-executions";
import { resolveCanonicalWorkParties } from "./external-agent-identity/canonical-party";
import { acquireExternalAgentMcpIssuanceLease } from "./external-agent-identity/mcp-credential-leases";
import { recordExternalAgentMcpCredential } from "./external-agent-identity/mcp-credentials";
import { listPendingExternalAgentProviderCleanup } from "./external-agent-identity/mcp-credential-provider-cleanup";
import {
	listReapableExternalAgentMcpCredentials,
	markExternalAgentMcpCredentialsReaped,
} from "./external-agent-identity/mcp-credential-reaping";
import { recordExternalAgentReviewEvidence } from "./external-agent-identity/review-evidence";
import { getExternalAgentContextualReputation } from "./external-agent-identity/contextual-reputation";
import {
	replaceTenantToolPolicy,
	findTenantToolPolicyRevisions,
	listDeletedTenantPolicyFences,
} from "./tenant-tool-policy/policies";
import { getTenantToolPolicyResourceGenerations } from "./tenant-tool-policy/resource-generations";
import {
	readAuthContextCacheVersion,
	invalidateAuthContextCache,
} from "./auth-context-cache";
import {
	createGrant,
	findActiveGrant,
	consumeGrant,
} from "@tedix/db/queries/mcp-grants";
import {
	isOwnedChannelPublishRoute,
	signOwnedChannelAuthorizationProof,
	recordOwnedChannelAuthorizationEvent,
	OWNED_CHANNEL_AUTHORIZATION_EVENT,
	OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
} from "@tedix/db/queries/owned-channel-authorization";
import { resolveWorkItemAuthorization } from "@tedix/db/queries/mcp-governance";

const at = "2026-11-01T00:00:00.000Z";
const later = "2026-11-01T01:00:00.000Z";
for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let db: DbClient;
		let fixture: MigratedStoreFixture;
		const createPrincipal = (
			id: string,
			credentialBindingType: "aih_m2m" | "api_key" | "owner_user",
			credentialBindingId: string,
		) =>
			createExternalAgentPrincipal(db, {
				id,
				organizationId: "org",
				key: id,
				displayName: id,
				credentialBindingType,
				credentialBindingId,
				createdByType: "user",
				createdById: "owner",
				metadata: {},
				createdAt: at,
			});
		const sessionInput = (
			id: string,
			principalId: string,
			externalSessionKey: string,
		) => ({
			id,
			organizationId: "org",
			principalId,
			externalSessionKey,
			harness: "codex",
			harnessVersion: "1",
			modelProvider: "test",
			modelId: "test",
			modelVersion: "1",
			identitySource: "explicit" as const,
			startedAt: at,
		});
		beforeAll(async () => {
			fixture = await createMigratedStore(store);
			db = fixture.db;

			await db.insert(coreTable(db, organizations)).values([
				{ id: "org", name: "Org", slug: "org" },
				{ id: "other", name: "Other", slug: "other" },
			]);
			await db.insert(coreTable(db, apiKeys)).values({
				id: "key",
				organizationId: "org",
				name: "Key",
				keyHash: "hash",
				keyPreview: "test",
				createdBy: "owner",
			});
			await db
				.insert(coreTable(db, apps))
				.values({ id: "app", organizationId: "org", name: "App", slug: "app" });
			await db.insert(coreTable(db, appTools)).values({
				id: "tool",
				appId: "app",
				toolId: "write",
				toolTypeId: "native",
				title: "Write",
				writeCapability: "write",
			});
		}, 120000);
		afterAll(async () => {
			await fixture?.close();
		});

		if (store === "postgres")
			it("preserves immutable identities, replay fences, joined sessions, and JSON writes with audit in one batch", async () => {
				await createPrincipal("principal", "api_key", "key");
				const input = sessionInput("session", "principal", "codex:test");
				expect((await openExternalAgentSession(db, input)).creditEligible).toBe(
					true,
				);
				expect((await openExternalAgentSession(db, input)).id).toBe("session");
				await expect(
					openExternalAgentSession(db, { ...input, modelVersion: "changed" }),
				).rejects.toMatchObject({ reason: "immutable_session_conflict" });
				const active = await resolveActiveExternalAgentSession(db, {
					...input,
					sessionId: input.id,
				});
				expect(active?.principal.id).toBe("principal");
				const token = {
					id: "token",
					organizationId: "org",
					principalId: "principal",
					issuer: "issuer",
					subject: "subject",
					audience: "test",
					jti: "jti",
					externalSessionKey: input.externalSessionKey,
					tokenIssuedAt: at,
					tokenExpiresAt: later,
					consumedAt: at,
				};
				expect(await consumeExternalAgentWorkloadToken(db, token)).toBe(true);
				expect(await consumeExternalAgentWorkloadToken(db, token)).toBe(false);
				expect(
					await consumeExternalAgentExchangeBudget(db, {
						...input,
						nowMs: Date.parse(at),
					}),
				).toBe(true);
				expect(
					await reserveExternalAgentExchangeBudget(db, {
						organizationId: input.organizationId,
						principalId: input.principalId,
						windowStart: Math.floor(Date.parse(at) / 60_000),
					}),
				).toBe(EXTERNAL_AGENT_EXCHANGES_PER_MINUTE - 1);
				// The audited removal exercises native JSON and timestamp projections without accepting an invalid grant.
				const updated = await setExternalAgentWorkManagement(db, {
					organizationId: "org",
					principalId: "principal",
					actorId: "owner",
					grant: null,
					updatedAt: at,
				});
				expect(updated.metadata).toEqual({});
				const audits = await db.select().from(coreTable(db, auditEvents));
				expect(audits[0]?.metadata).toEqual({
					previousGrant: null,
					grant: null,
				});
				expect(audits[0]?.timestamp.toISOString()).toBe(at);
			});

		if (store === "postgres")
			it("enforces credential leases and finishes cleanup for one large bound set atomically", async () => {
				expect(
					await acquireExternalAgentMcpIssuanceLease(db, {
						id: "lease",
						organizationId: "org",
						principalId: "principal",
						sessionId: "session",
						mcpServerId: "server",
						ownerToken: "owner",
						now: at,
						expiresAt: later,
					}),
				).toBe(true);
				await recordExternalAgentMcpCredential(db, {
					id: "credential",
					organizationId: "org",
					principalId: "principal",
					sessionId: "session",
					clientRecordId: "client",
					scopes: ["mcp:work.read"],
					mcpServerId: "server",
					mcpServerUrl: "https://example.test/mcp",
					issuedAt: at,
					expiresAt: later,
				});
				expect(
					(
						await recordVerifiedExternalAgentMcpExecution(db, {
							id: "execution",
							organizationId: "org",
							principalId: "principal",
							sessionId: "session",
							clientRecordId: "client",
							targetId: "call",
							occurredAt: at,
						})
					).metadata,
				).toMatchObject({ provenanceCertification: { source: "mcp_gateway" } });
				expect(
					await listReapableExternalAgentMcpCredentials(db, {
						expiredBefore: "2026-11-02T00:00:00.000Z",
						limit: 20,
					}),
				).toEqual([{ clientRecordId: "client", mcpServerId: "server" }]);
				const batches = vi.spyOn(db, "batch");
				await disableExternalAgentPrincipal(db, {
					organizationId: "org",
					principalId: "principal",
					reason: "test",
					now: later,
				});
				expect(
					await markExternalAgentMcpCredentialsReaped(db, {
						clientRecordIds: [
							...Array.from({ length: 200 }, (_, i) => `missing-${i}`),
							"client",
						],
						revokedAt: later,
					}),
				).toBe(1);
				expect(
					batches.mock.calls.map(([statements]) => statements.length),
				).toEqual([4, 3]);
				batches.mockRestore();
				const [row] = await db
					.select()
					.from(coreTable(db, external.externalAgentPrincipals))
					.where(
						eq(coreTable(db, external.externalAgentPrincipals).id, "principal"),
					);
				expect(row?.metadata).toMatchObject({
					providerCleanup: "done",
					disableReason: "test",
				});
			});

		if (store === "postgres")
			it("queues only the superseded binding when rotating without a session", async () => {
				const scope = { organizationId: "org", principalId: "machine" };
				await createPrincipal("machine", "aih_m2m", "old-binding");
				const rotation = {
					...scope,
					credentialBindingId: "new-binding",
					expectedCredentialBindingId: "old-binding",
					supersededMcpServerId: "server",
					metadata: {},
					updatedAt: later,
				};
				expect(
					await rebindExternalAgentM2mCredential(db, rotation),
				).toMatchObject({ credentialBindingId: "new-binding" });
				expect(
					await rebindExternalAgentM2mCredential(db, {
						...rotation,
						credentialBindingId: "stale-replacement",
						expectedCredentialBindingId: "stale-binding",
					}),
				).toBeNull();
				expect(
					await listPendingExternalAgentProviderCleanup(db, scope),
				).toEqual([{ clientRecordId: "old-binding", mcpServerId: "server" }]);
			});

		if (store === "postgres")
			it("keeps subject revision CAS and deleted-policy fences atomic", async () => {
				const row = {
					organizationId: "org",
					appId: "app",
					rootAppId: "app",
					mountedToolId: "write",
					toolRowId: "tool",
					toolDigest: "tool-digest",
					ruleDigest: "rule-digest",
					mountDescriptor: { kind: "profile", actorUserId: "owner" },
					predicate: {},
					effect: {},
					createdBy: "owner",
				};
				const replace = (id: string, createdAt: string, prior: string | null) =>
					replaceTenantToolPolicy(db, { ...row, id, createdAt }, prior);
				expect((await replace("policy1", at, null))?.id).toBe("policy1");
				expect(await replace("stale", later, null)).toBeUndefined();
				expect((await replace("policy2", later, "policy1"))?.id).toBe(
					"policy2",
				);
				expect(
					await findTenantToolPolicyRevisions(db, {
						organizationId: "org",
						rootAppId: "app",
						mountedToolId: "write",
					}),
				).toMatchObject([
					{
						id: "policy2",
						mountDescriptor: row.mountDescriptor,
						predicate: row.predicate,
						effect: row.effect,
					},
				]);
				await db
					.delete(tenantToolPolicies)
					.where(eq(tenantToolPolicies.id, "policy2"));
				expect(
					(await listDeletedTenantPolicyFences(db, "org")).map(
						(r) => r.revisionId,
					),
				).toEqual(["policy2"]);
				expect(
					await replace("revive", "2026-11-03", "policy2"),
				).toBeUndefined();
			});

		if (store === "postgres")
			it("advances the auth context fence when tenant identity changes", async () => {
				const before = await readAuthContextCacheVersion(db);
				await invalidateAuthContextCache(db);
				expect(await readAuthContextCacheVersion(db)).not.toBe(before);
				const current = await readAuthContextCacheVersion(db);
				await db
					.update(coreTable(db, organizations))
					.set({ descopeTenantId: "tenant" })
					.where(eq(coreTable(db, organizations).id, "org"));
				expect(await readAuthContextCacheVersion(db)).not.toBe(current);
			});

		it("recomputes outbound review timers when organization policy changes", async () => {
			const orgId = `outbound-${store}`;
			const reviewPolicy = (reviewTimeoutMinutes: number) => ({
				outboundReview: { routes: [], reviewTimeoutMinutes },
			});
			const itemId = `${orgId}-item`;
			await db.insert(coreTable(db, organizations)).values({
				id: orgId,
				name: "Outbound",
				slug: orgId,
				metadata: reviewPolicy(30),
			});
			await db.insert(coreTable(db, workItems)).values({
				id: itemId,
				orgId,
				title: "Draft",
				admissionSpecRevision: "spec",
				workKind: "outbound",
				disposition: "accepted",
				metadata: {
					outbound: { status: "reviewing", reviewRequestedAt: at },
				},
				createdAt: at,
			});
			await db
				.update(coreTable(db, organizations))
				.set({ metadata: reviewPolicy(60) })
				.where(eq(coreTable(db, organizations).id, orgId));
			const dueTable = coreTable(db, workDue);
			const [due] = await db
				.select()
				.from(dueTable)
				.where(
					and(
						eq(dueTable.kind, "outbound-review"),
						eq(dueTable.objectId, itemId),
					),
				);
			expect(due?.dueAt).toBe(later);
		});

		if (store === "postgres")
			it("preserves JSON organization projections and exact-scope grant precedence", async () => {
				await db
					.update(coreTable(db, organizations))
					.set({
						metadata: {
							ownedChannel: {
								channel: "test",
								publisherTediId: "publisher",
								collection: "posts",
								locales: ["en"],
							},
						},
					})
					.where(eq(coreTable(db, organizations).id, "org"));
				for (const [id, appSlug, toolId] of [
					["global", "*", "*"],
					["exact", "app", "write"],
				])
					await createGrant(db, {
						id,
						organizationId: "org",
						subjectId: "subject",
						appSlug: appSlug!,
						toolId: toolId!,
						grantKind: "once",
					});
				const args = {
					organizationId: "org",
					subjectId: "subject",
					appSlug: "app",
					toolId: "write",
					grantKind: "once" as const,
					nowIso: at,
				};
				expect((await findActiveGrant(db, args))?.id).toBe("exact");
				await consumeGrant(db, {
					organizationId: "org",
					grantId: "exact",
					consumedAtIso: at,
				});
				expect((await findActiveGrant(db, args))?.id).toBe("global");
			});
		if (store === "postgres")
			it("joins immutable execution and review evidence without losing JSON or review independence", async () => {
				await createPrincipal("owner-host", "owner_user", "human");
				await openExternalAgentSession(
					db,
					sessionInput("owner-session", "owner-host", "codex:owner"),
				);
				const owner = await resolveOwnerHostSession(db, {
					organizationId: "org",
					userId: "human",
					sessionId: "owner-session",
				});
				expect(owner?.principal.id).toBe("owner-host");
				const parties = await resolveCanonicalWorkParties(db, {
					organizationId: "org",
					parties: [{ type: "external_agent", id: "owner-host" }],
				});
				expect(parties.get("external_agent:owner-host")).toBe("user:human");
				const context = {
					taskFamily: "coding",
					repositoryKey: "example/repo",
					repositoryVersion: "test-sha",
					riskLevel: "low" as const,
					environment: "local",
				};
				await db
					.insert(coreTable(db, external.externalAgentAttributions))
					.values({
						id: "attribution",
						organizationId: "org",
						principalId: "owner-host",
						sessionId: "owner-session",
						targetType: "commit",
						targetId: "a".repeat(40),
						role: "executor",
						metadata: {
							reputationContext: context,
							provenanceCertification: {
								source: "work_item_attempt",
								verifier: "tedix",
							},
						},
						occurredAt: at,
					});
				const review = {
					id: "review",
					organizationId: "org",
					executionAttributionId: "attribution",
					reviewerPrincipalType: "user" as const,
					reviewerPrincipalId: "reviewer",
					context,
					outcome: "success" as const,
					score: 1,
					policyViolationSeverity: 0,
					reviewMethod: "local-test",
					evidenceRefs: ["test:proof"],
					occurredAt: at,
				};
				await expect(
					recordExternalAgentReviewEvidence(db, {
						...review,
						reviewerPrincipalId: "human",
					}),
				).rejects.toMatchObject({ reason: "review_conflict" });
				await recordExternalAgentReviewEvidence(db, review);
				const reputation = await getExternalAgentContextualReputation(db, {
					organizationId: "org",
					subjectPrincipalId: "owner-host",
					context: {
						...context,
						harness: "codex",
						harnessVersion: "1",
						modelProvider: "test",
						modelId: "test",
						modelVersion: "1",
					},
					now: later,
					halfLifeDays: 30,
				});
				expect(reputation.rawReviewCount).toBe(1);
				await expect(
					(async () =>
						(fixture.engine ?? fixture.sqlite!).exec(
							"UPDATE external_agent_sessions SET identity_source = 'derived' WHERE id = 'owner-session'",
						))(),
				).rejects.toThrow();
			});

		if (store === "postgres")
			it("recognizes an owned-channel publish route on the 51st tool row", async () => {
				await db.insert(coreTable(db, apps)).values({
					id: "publish-app",
					organizationId: "other",
					name: "Publish App",
					slug: "publish-app",
				});
				for (let index = 0; index <= 50; index++) {
					const toolId = `route-${String(index).padStart(2, "0")}`;
					await db.insert(coreTable(db, appTools)).values({
						id: toolId,
						appId: "publish-app",
						toolId,
						toolTypeId: "native",
						title: toolId,
						config: {
							ownedChannelPublish: { routes: [` Gateway : ${toolId} `] },
						},
					});
				}

				await expect(
					isOwnedChannelPublishRoute(db, "other", "gateway", "route-50"),
				).resolves.toBe(true);
			});

		if (store === "postgres")
			it("linearizes a signed inherited publishing receipt and rejects its later revocation", async () => {
				await db
					.update(coreTable(db, appTools))
					.set({
						config: { ownedChannelPublish: { routes: ["gateway:publish"] } },
					})
					.where(eq(coreTable(db, appTools).id, "tool"));
				await db.insert(coreTable(db, projects)).values({
					id: "project",
					orgId: "org",
					key: "TEST",
					name: "Test",
					createdAt: at,
				});
				await db.insert(coreTable(db, tedis)).values({
					id: "publisher",
					organizationId: "org",
					slug: "publisher",
					name: "Publisher",
					status: "active",
				});
				const campaign = {
					orgId: "org",
					projectId: "project",
					workKind: "communication",
					disposition: "accepted",
					metadata: { marketingCampaign: { key: "campaign" } },
					createdAt: at,
				} as const;
				await db.insert(coreTable(db, workItems)).values([
					{
						...campaign,
						id: "parent",
						title: "Campaign",
						admissionSpecRevision: "spec-parent",
					},
					{
						...campaign,
						id: "leaf",
						parentWorkItemId: "parent",
						title: "Publish",
						admissionSpecRevision: "spec-leaf",
						accountableOwnerType: "tedi",
						accountableOwnerId: "publisher",
					},
				]);
				await db.insert(coreTable(db, workAdmissions)).values({
					id: "admission",
					orgId: "org",
					workItemId: "leaf",
					workItemVersion: 1,
					admissionSpecRevision: "spec-leaf",
					executorType: "tedi",
					executorId: "publisher",
					decision: "admitted",
					decidedAt: at,
					expiresAt: later,
					createdAt: at,
				});
				await db.insert(coreTable(db, workAttempts)).values({
					id: "attempt",
					admissionId: "admission",
					expiresAt: later,
					workItemId: "leaf",
					orgId: "org",
					executorType: "tedi",
					executorId: "publisher",
					runtimeState: "running",
					attemptNumber: 1,
					startedAt: at,
					heartbeatAt: at,
				});
				const body = JSON.stringify({
					version: 1,
					campaignKey: "campaign",
					channel: "test",
					allowedAction: "content_publish",
					contentRisk: "low",
					collection: "posts",
					contentIds: ["post"],
					validUntil: later,
				});
				const secret = "local-test-proof";
				const writeReceipt = async (
					id: string,
					eventType:
						| typeof OWNED_CHANNEL_AUTHORIZATION_EVENT
						| typeof OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				) => {
					const signature = await signOwnedChannelAuthorizationProof(secret, {
						commentId: id,
						workItemId: "parent",
						organizationId: "org",
						authorId: "human",
						eventType,
						body,
						createdAt: at,
					});
					await recordOwnedChannelAuthorizationEvent(db, {
						id,
						orgId: "org",
						workItemId: "parent",
						actorId: "human",
						eventType,
						body,
						signature,
						occurredAt: at,
					});
				};
				await writeReceipt("authorization", OWNED_CHANNEL_AUTHORIZATION_EVENT);
				const args = {
					organizationId: "org",
					subjectId: "publisher",
					appSlug: "gateway",
					toolId: "publish",
					args: { collection: "posts", id: "post", locale: "en" },
					authorizationSigningSecret: secret,
					nowIso: at,
				};
				expect(await resolveWorkItemAuthorization(db, args)).toMatchObject({
					approved: true,
					authorizationScopeWorkItemId: "parent",
				});
				await writeReceipt(
					"revocation",
					OWNED_CHANNEL_AUTHORIZATION_REVOKED_EVENT,
				);
				expect(await resolveWorkItemAuthorization(db, args)).toMatchObject({
					approved: false,
					reason: "authorization_revoked",
				});
			});
		if (store === "postgres")
			it("tracks app, tool and connection generations for insert, relevant update, rollback and delete", async () => {
				const app = coreTable(db, apps);
				const tool = coreTable(db, appTools);
				const connection = coreTable(db, connectionInstances);
				await db.insert(app).values({
					id: "generation-app",
					organizationId: "other",
					name: "Generation",
					slug: "generation",
				});
				await db.insert(tool).values({
					id: "generation-tool",
					appId: "generation-app",
					toolId: "write",
					toolTypeId: "native",
					title: "Generation",
				});
				await db.insert(connection).values({
					id: "generation-connection",
					organizationId: "other",
					ownerUserId: "owner",
					providerId: "example",
					label: "Example",
					tokenIds: [],
					createdAt: at,
					updatedAt: at,
				});
				const read = async () =>
					(
						await getTenantToolPolicyResourceGenerations(db, {
							organizationId: "other",
							appIds: ["generation-app"],
							toolRowId: "generation-tool",
							connectionInstanceId: "generation-connection",
						})
					).map((row) => row.generation);
				expect(await read()).toEqual([1, 1, 1]);
				await db.batch([
					db
						.update(tool)
						.set({ title: "Changed" })
						.where(eq(tool.id, "generation-tool")),
					db
						.update(app)
						.set({ slug: "changed-generation" })
						.where(eq(app.id, "generation-app")),
					db
						.update(connection)
						.set({ tokenSub: "changed" })
						.where(eq(connection.id, "generation-connection")),
				]);
				expect(await read()).toEqual([2, 2, 2]);
				await expect(
					db.batch([
						db
							.update(app)
							.set({ slug: "rollback" })
							.where(eq(app.id, "generation-app")),
						db
							.insert(coreTable(db, organizations))
							.values({ id: "other", name: "Duplicate", slug: "duplicate" }),
					]),
				).rejects.toThrow();
				expect(await read()).toEqual([2, 2, 2]);
				await db.batch([
					db.delete(tool).where(eq(tool.id, "generation-tool")),
					db.delete(app).where(eq(app.id, "generation-app")),
					db
						.delete(connection)
						.where(eq(connection.id, "generation-connection")),
				]);
				expect(await read()).toEqual([3, 3, 3]);
			});
	});
