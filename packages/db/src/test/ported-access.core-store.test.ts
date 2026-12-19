import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	createContentSource,
	deleteContentSource,
	listAppsWithContentSources,
	listContentSourceDocumentsByObjectKeys,
	updateContentSourceDocumentProjection,
	upsertContentSourceDocument,
} from "../queries/content-sources";
import {
	applyOsWorkspaceObjectUsage,
	applyOsWorkspaceSummary,
	getOsWorkspaceSummary,
	listOsWorkspaceSummaries,
	parseOsWorkspaceSummaryPayload,
} from "../queries/os-workspaces/summaries";
import { coreTable } from "../core-store/client";
import {
	createApiKey,
	getApiKeyAuthorityById,
	getApiKeyByHash,
	getApiKeyById,
	getApiKeyByPreviousHash,
	listApiKeysPage,
	recordApiKeyUsageBatch,
	pruneApiKeyUsageReceipts,
	revokeApiKey,
	rotateApiKey,
} from "../queries/api-keys";
import { apiKeys, hashApiKey } from "../schema/api-keys";
import {
	getConnectionAccessOwner,
	createConnectionAccessRequest,
	buildConnectionAccessGrantStatements,
} from "../queries/connection-access-requests";
import {
	getEmbeddedContactCompany,
	getEmbeddedContactUser,
	identifyEmbeddedContact,
	listEmbeddedContacts,
	resolveProviderContactInstallation,
} from "../queries/embedded-contacts";
import { listWorkspaceDependents } from "../queries/output-workspace-dependents";
import { organizationMembers } from "../schema/organization-members";
import { organizations } from "../schema/organizations";
import { apps } from "../schema/apps";
import { osWorkspaces } from "../schema/os-workspaces";
import { tedis } from "../schema/tedis";
import {
	embeddedContactUsers,
	providerInstallations,
} from "../schema/provider-installations";
import { workInteractionResponses } from "../schema/work-interactions";
import type { DbClient } from "../client";
import { createMigratedStore } from "./migrated-stores";

const now = "2026-11-28T00:00:00.000Z";

async function seedOrganization(db: DbClient, id: string, slug = id) {
	await db.insert(coreTable(db, organizations)).values({ id, name: id, slug });
}

for (const store of ["d1", "postgres"] as const)
	describe(`ported access queries on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			db = fixture.db;
			close = fixture.close;
		}, 120000);
		afterAll(async () => {
			await close?.();
		});

		describe("api-keys", () => {
			beforeAll(async () => {
				await seedOrganization(db, "ak-org");
				await seedOrganization(db, "ak-list");
			});

			it("creates, reads, rotates and revokes a key", async () => {
				const { rawKey, apiKey } = await createApiKey(db, {
					organizationId: "ak-org",
					name: "primary",
				});
				expect(apiKey.id).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
				);
				expect((await getApiKeyById(db, apiKey.id))?.keyHash).toBe(
					apiKey.keyHash,
				);
				const authority = await getApiKeyAuthorityById(db, apiKey.id);
				expect(authority?.id).toBe(apiKey.id);
				expect(authority).not.toHaveProperty("metadata");
				expect((await getApiKeyByHash(db, await hashApiKey(rawKey)))?.id).toBe(
					apiKey.id,
				);

				const rotated = await rotateApiKey(db, apiKey.id);
				expect(rotated.rawKey).not.toBe(rawKey);
				expect((await getApiKeyByPreviousHash(db, apiKey.keyHash))?.id).toBe(
					apiKey.id,
				);
				const revoked = await revokeApiKey(db, apiKey.id, "descope-admin");
				expect(revoked.status).toBe("revoked");
			});

			it("lists only UUID-shaped key ids with an exact total", async () => {
				const uuid = crypto.randomUUID();
				const v7 = "018f3c2a-7b4d-7e8f-9a1b-2c3d4e5f6a7b";
				const keys = coreTable(db, apiKeys);
				await db.insert(keys).values([
					{
						id: uuid,
						organizationId: "ak-list",
						name: "uuid",
						keyHash: "hash-uuid",
						keyPreview: "...uuid",
					},
					{
						id: v7,
						organizationId: "ak-list",
						name: "v7",
						keyHash: "hash-v7",
						keyPreview: "...v7",
					},
					{
						id: "legacy-key-1",
						organizationId: "ak-list",
						name: "legacy",
						keyHash: "hash-legacy",
						keyPreview: "...leg",
					},
				]);
				const page = await listApiKeysPage(db, "ak-list");
				expect(page.data.map((row) => row.id)).toEqual([uuid]);
				expect(page.total).toBe(1);
			});

			it("counts queued API-key usage once across overlapping deliveries", async () => {
				const { apiKey } = await createApiKey(db, {
					organizationId: "ak-org",
					name: "metered",
				});
				await db
					.update(coreTable(db, apiKeys))
					.set({
						requestsThisMonth: null,
						totalRequests: null,
					})
					.where(eq(coreTable(db, apiKeys).id, apiKey.id));
				const observedAt = "2026-11-29T10:00:00.000Z";
				const older = {
					id: crypto.randomUUID(),
					observedAt,
					userAgent: "older",
				};
				const newest = {
					id: crypto.randomUUID(),
					observedAt: "2026-11-29T10:01:00.000Z",
					userAgent: "newest",
					ipAddress: "127.0.0.1",
				};
				const after = {
					id: crypto.randomUUID(),
					observedAt: "2026-11-29T10:00:30.000Z",
				};
				const now = new Date("2026-11-29T10:02:00.000Z");
				await recordApiKeyUsageBatch(db, apiKey, [newest, newest], now);
				await Promise.all([
					recordApiKeyUsageBatch(db, apiKey, [newest, older], now),
					recordApiKeyUsageBatch(db, apiKey, [older, after], now),
				]);
				const row = await getApiKeyById(db, apiKey.id);
				expect(row).toMatchObject({
					lastUsedAt: newest.observedAt,
					totalRequests: 3,
					requestsThisMonth: 3,
					metadata: { lastUserAgent: "newest", lastIpAddress: "127.0.0.1" },
				});
				const expired = new Date("2027-01-01T10:02:00.000Z");
				expect(await pruneApiKeyUsageReceipts(db, expired)).toBe(3);
				await recordApiKeyUsageBatch(db, apiKey, [newest], expired);
				expect(await getApiKeyById(db, apiKey.id)).toEqual(row);
			});
		});

		describe("embedded-contacts", () => {
			const installationId = "22222222-2222-4222-8222-222222222222";
			beforeAll(async () => {
				await seedOrganization(db, "ec-provider");
				await seedOrganization(db, "ec-customer");
				await db.insert(coreTable(db, apps)).values({
					id: "ec-app",
					organizationId: "ec-provider",
					name: "Embedded",
					slug: "ec-app",
				});
				await db.insert(coreTable(db, apiKeys)).values({
					id: "ec-key-id",
					organizationId: "ec-provider",
					name: "provider key",
					keyHash: "ec-key-hash",
					keyPreview: "...ec",
				});
				await db.insert(coreTable(db, osWorkspaces)).values({
					id: "ec-ws",
					organizationId: "ec-customer",
					name: "Customer",
					createdByKind: "user",
					createdById: "user-1",
				});
				await db.insert(coreTable(db, tedis)).values({
					id: "33333333-3333-4333-8333-333333333333",
					organizationId: "ec-customer",
					name: "Helper",
					slug: "ec-tedi",
				});
				await db.insert(coreTable(db, providerInstallations)).values({
					id: installationId,
					providerOrganizationId: "ec-provider",
					providerAppId: "ec-app",
					providerApiKeyId: "ec-key-id",
					externalTenantId: "tenant-1",
					customerOrganizationId: "ec-customer",
					primaryWorkspaceId: "ec-ws",
					primaryTediId: "33333333-3333-4333-8333-333333333333",
					allowedOrigin: "https://app.example.com",
					hostTenantArgument: "tenant",
					hostTenantNamespace: "ns",
					provisionedBy: "test",
				});
				await db.insert(coreTable(db, embeddedContactUsers)).values({
					installationId,
					hostUserId: "host-1",
					name: "Zed Example",
					email: "zed@example.com",
					firstSeenAt: now,
					lastSeenAt: now,
				});
			});

			it("lists a workspace installation only in its customer organization", async () => {
				await expect(
					listWorkspaceDependents(db, "ec-customer", "ec-ws"),
				).resolves.toMatchObject([
					{
						key: `installation:${installationId}`,
						kind: "installation",
						blocksArchive: true,
					},
				]);
				await expect(
					listWorkspaceDependents(db, "ec-provider", "ec-ws"),
				).resolves.toEqual([]);
			});

			it("resolves installations and reads company and user profiles", async () => {
				const installation = await resolveProviderContactInstallation(db, {
					providerOrganizationId: "ec-provider",
					providerApiKeyId: "ec-key-id",
					externalTenantId: "tenant-1",
				});
				expect(installation?.id).toBe(installationId);
				expect(
					await resolveProviderContactInstallation(db, {
						providerOrganizationId: "ec-provider",
						providerApiKeyId: "ec-key-id",
						externalTenantId: "missing",
					}),
				).toBeUndefined();

				const company = await getEmbeddedContactCompany(
					db,
					"ec-provider",
					installationId,
				);
				expect(company?.fallbackName).toBe("ec-customer");
				const user = await getEmbeddedContactUser(
					db,
					"ec-provider",
					installationId,
					"host-1",
				);
				expect(user?.email).toBe("zed@example.com");
			});

			it("identifies contacts with CAS profile merges", async () => {
				const result = await identifyEmbeddedContact(db, {
					providerOrganizationId: "ec-provider",
					installationId,
					hostUserId: "host-2",
					profile: {
						company: {
							name: "Acme",
							customAttributes: { plan: "pro" },
						},
						user: {
							name: "Second User",
							email: "second@example.com",
							customAttributes: { seat: 3, note: "keep" },
						},
					},
					now,
				});
				expect(result.company?.companyProfile?.name).toBe("Acme");
				expect(result.user?.name).toBe("Second User");
				expect(result.user?.customAttributes).toMatchObject({
					seat: 3,
					note: "keep",
				});

				const patched = await identifyEmbeddedContact(db, {
					providerOrganizationId: "ec-provider",
					installationId,
					hostUserId: "host-2",
					profile: {
						user: { customAttributes: { seat: null } },
					},
					now,
				});
				expect(patched.user?.customAttributes).toEqual({ note: "keep" });
				expect(patched.company?.companyProfile?.name).toBe("Acme");
			});

			it("lists people and companies with long search needles", async () => {
				const people = await listEmbeddedContacts(db, {
					providerOrganizationId: "ec-provider",
					kind: "people",
					search: "zed",
					offset: 0,
					limit: 10,
				});
				expect(people.total).toBe(1);
				expect(people.people[0]?.hostUserId).toBe("host-1");
				expect(people.companies[0]?.installationId).toBe(installationId);

				const filtered = await listEmbeddedContacts(db, {
					providerOrganizationId: "ec-provider",
					kind: "people",
					hostUserIds: ["host-2"],
					offset: 0,
					limit: 10,
				});
				expect(filtered.people.map((row) => row.hostUserId)).toEqual([
					"host-2",
				]);

				// instr/strpos accept needles past D1's 50-byte LIKE/GLOB cap.
				const needle = `zed-${"x".repeat(80)}`;
				const none = await listEmbeddedContacts(db, {
					providerOrganizationId: "ec-provider",
					kind: "people",
					search: needle,
					offset: 0,
					limit: 10,
				});
				expect(none.total).toBe(0);

				const companies = await listEmbeddedContacts(db, {
					providerOrganizationId: "ec-provider",
					kind: "companies",
					search: "tenant-1",
					offset: 0,
					limit: 10,
				});
				expect(companies.total).toBe(1);
				const byName = await listEmbeddedContacts(db, {
					providerOrganizationId: "ec-provider",
					kind: "companies",
					search: "acme",
					offset: 0,
					limit: 10,
				});
				expect(byName.total).toBe(1);
			});
		});

		describe("connection-access-requests", () => {
			const tediId = "55555555-5555-4555-8555-555555555555";
			beforeAll(async () => {
				await db.insert(coreTable(db, organizations)).values({
					id: "ca-org",
					name: "ca-org",
					slug: "ca-org",
					metadata: {
						connectionConsumerGrants: {
							"provider-app:": {
								mode: "selected",
								tediIds: [],
								skills: [],
							},
						},
					},
				});
				await db.insert(coreTable(db, tedis)).values({
					id: tediId,
					organizationId: "ca-org",
					name: "Ada",
					slug: "ca-ada",
				});
				await db.insert(coreTable(db, organizationMembers)).values({
					id: "ca-m1",
					organizationId: "ca-org",
					userId: "user-1",
					descopeUserId: "descope-owner",
					email: "owner@example.com",
					role: "owner",
					kind: "human",
					status: "active",
				});
			});

			it("resolves the connection owner and creates an idempotent request", async () => {
				await expect(
					getConnectionAccessOwner(db, {
						organizationId: "ca-org",
						providerId: "provider-app",
					}),
				).resolves.toBe("user-1");

				const input = {
					organizationId: "ca-org",
					providerId: "provider-app",
					scope: "tenant" as const,
					ownerUserId: "user-1",
					tediId,
				};
				const interaction = await createConnectionAccessRequest(db, input);
				expect(interaction?.kind).toBe("handoff");
				expect(interaction?.targetType).toBe("user");
				expect(interaction?.targetId).toBe("user-1");
				expect(interaction?.creatorType).toBe("system");
				expect(interaction?.creatorId).toBe("tedix");
				expect(interaction?.metadata.connectionAccess).toMatchObject({
					providerId: "provider-app",
				});

				const again = await createConnectionAccessRequest(db, input);
				expect(again?.id).toBe(interaction?.id);

				await expect(
					createConnectionAccessRequest(db, {
						...input,
						tediId: "44444444-4444-4444-8444-444444444444",
					}),
				).resolves.toBeUndefined();
			});

			it("appends the grant only for the winning owner receipt", async () => {
				const input = {
					organizationId: "ca-org",
					providerId: "provider-app",
					scope: "tenant" as const,
					ownerUserId: "user-1",
					tediId,
				};
				const interaction = await createConnectionAccessRequest(db, input);
				expect(interaction).toBeDefined();
				const responses = coreTable(db, workInteractionResponses);
				await db.insert(responses).values({
					id: "ca-resp-1",
					orgId: "ca-org",
					interactionId: interaction!.id,
					resolvedRequestVersion: interaction!.version + 1,
					resolutionFence: "fence-1",
					responderType: "user",
					responderId: "user-1",
					body: "approved",
					responseKind: "handoff_accepted",
					resolvesRequest: true,
					respondedAt: now,
				});

				const { statements } = await buildConnectionAccessGrantStatements(
					db,
					interaction!,
					"ca-resp-1",
					{ type: "user", id: "user-1" },
				);
				await db.batch(statements as never);

				type GrantMetadata = {
					connectionConsumerGrants?: Record<
						string,
						{ mode?: string; tediIds?: string[] }
					>;
				};
				const [org] = await db
					.select({ metadata: organizations.metadata })
					.from(organizations)
					.where(eq(organizations.id, "ca-org"));
				const grants = (org?.metadata as GrantMetadata | null)
					?.connectionConsumerGrants;
				expect(grants?.["provider-app:"]?.tediIds).toEqual([tediId]);

				// A replayed receipt does not duplicate the grant.
				await db.batch(statements as never);
				const [again] = await db
					.select({ metadata: organizations.metadata })
					.from(organizations)
					.where(eq(organizations.id, "ca-org"));
				const replayed = (again?.metadata as GrantMetadata | null)
					?.connectionConsumerGrants;
				expect(replayed?.["provider-app:"]?.tediIds).toEqual([tediId]);
			});
		});

		it("loads only apps with content sources and groups their newest sources first", async () => {
			await seedOrganization(db, "sync-org");
			const metadata = { contentConfig: { syncInterval: "weekly" as const } };
			await db.insert(coreTable(db, apps)).values(
				["sync-app-a", "sync-app-b", "sync-app-empty"].map((id) => ({
					id,
					organizationId: "sync-org",
					name: id,
					slug: id,
					metadata,
				})),
			);
			const older = await createContentSource(db, {
				id: "sync-older",
				appId: "sync-app-a",
				sourceType: "website",
				sourceUrl: "https://example.test/older",
				createdAt: "2026-11-01T00:00:00.000Z",
			});
			const newer = await createContentSource(db, {
				...older,
				id: "sync-newer",
				sourceUrl: "https://example.test/newer",
				createdAt: now,
			});
			const other = await createContentSource(db, {
				...older,
				id: "sync-other",
				appId: "sync-app-b",
			});
			const appA = {
				id: "sync-app-a",
				name: "sync-app-a",
				slug: "sync-app-a",
				metadata,
				sources: [newer, older],
			};
			expect(await listAppsWithContentSources(db)).toEqual([
				appA,
				{
					...appA,
					id: "sync-app-b",
					name: "sync-app-b",
					slug: "sync-app-b",
					sources: [other],
				},
			]);
			expect(await listAppsWithContentSources(db, "sync-app-b")).toEqual([
				expect.objectContaining({ id: "sync-app-b", sources: [other] }),
			]);
			expect(await listAppsWithContentSources(db, "sync-app-empty")).toEqual(
				[],
			);
		});

		it("fences app content and resets stale search projections", async () => {
			await seedOrganization(db, "source-org");
			await db.insert(coreTable(db, apps)).values(
				["app-1", "app-2"].map((id) => ({
					id,
					organizationId: "source-org",
					name: id,
					slug: id,
				})),
			);
			await createContentSource(db, {
				id: "source",
				appId: "app-1",
				sourceType: "website",
				sourceUrl: "https://example.test/docs",
			});
			expect(await deleteContentSource(db, "source", "app-2")).toBe(false);

			const document = {
				id: "doc-1",
				appId: "app-1",
				sourceId: null,
				canonicalUrl: "https://example.test/docs",
				sourceRevision: "first",
				visibility: "private" as const,
				objectKey: "sources/docs.md",
				digest: "first",
				title: "Docs",
				contentType: "docs",
			};
			await upsertContentSourceDocument(db, document);
			await updateContentSourceDocumentProjection(db, document.id, {
				aiSearchItemId: "item-1",
				aiSearchStatus: "completed",
			});
			const updated = await upsertContentSourceDocument(db, {
				...document,
				id: "replacement",
				sourceRevision: "second",
				digest: "second",
			});
			expect(updated).toMatchObject({
				id: document.id,
				digest: "second",
				aiSearchItemId: null,
				aiSearchStatus: "pending",
			});
			await upsertContentSourceDocument(db, {
				...document,
				id: "doc-2",
				appId: "app-2",
			});
			expect(
				(
					await listContentSourceDocumentsByObjectKeys(db, "app-1", [
						document.objectKey,
					])
				).map(({ id }) => id),
			).toEqual([document.id]);
			expect(await deleteContentSource(db, "source", "app-1")).toBe(true);
		}, 30_000);

		it("keeps workspace reports tenant-scoped and rejects stale snapshots", async () => {
			await seedOrganization(db, "summary-org");
			await seedOrganization(db, "other-summary-org");
			const scope = {
				organizationId: "summary-org",
				workspaceId: "workspace-1",
			};
			await db.insert(coreTable(db, osWorkspaces)).values({
				id: scope.workspaceId,
				organizationId: scope.organizationId,
				name: "Example",
				createdByKind: "user",
				createdById: "user-1",
			});
			const publishedAt = "2026-11-05T00:00:00.000Z";
			const snapshot = {
				...scope,
				revision: 10,
				usage: '{"conversationCount":0}',
				runStatus: '{"activeRunCount":0,"latestRun":null}',
				workLinks: "[]",
				publishedAt,
				appliedAt: publishedAt,
			};
			expect(await applyOsWorkspaceSummary(db, snapshot)).toMatchObject({
				revision: 10,
			});

			const report = {
				...scope,
				usage: { conversationCount: 2, messageCount: 4, runCount: 1 },
				runStatus: { activeRunCount: 1, latestRun: null },
				publishedAt,
			};
			expect(await applyOsWorkspaceObjectUsage(db, report)).toBe(true);
			expect(
				await applyOsWorkspaceSummary(db, { ...snapshot, revision: 9 }),
			).toBeUndefined();
			expect(await applyOsWorkspaceSummary(db, snapshot)).toBeUndefined();
			expect(
				await applyOsWorkspaceSummary(db, { ...snapshot, revision: 11 }),
			).toMatchObject({
				revision: 11,
			});
			expect(
				await applyOsWorkspaceObjectUsage(db, {
					...report,
					organizationId: "other-summary-org",
					usage: { ...report.usage, conversationCount: 99 },
				}),
			).toBe(false);
			expect(await listOsWorkspaceSummaries(db, "other-summary-org")).toEqual(
				[],
			);

			const stored = await getOsWorkspaceSummary(db, scope);
			expect(stored).toMatchObject({ revision: 11 });
			expect(parseOsWorkspaceSummaryPayload(stored!)).toMatchObject({
				usage: report.usage,
				runStatus: report.runStatus,
			});
		}, 30_000);
	});
