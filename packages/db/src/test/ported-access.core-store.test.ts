import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	createContentSource,
	getContentSource,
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
import {
	createApiKey,
	revokeApiKey,
	rotateApiKey,
} from "../queries/api-keys/lifecycle";
import {
	getApiKeyAuthorityById,
	getApiKeyByHash,
	getApiKeyById,
	getApiKeyByPreviousHash,
	listApiKeysPage,
} from "../queries/api-keys/reads";
import {
	recordApiKeyUsageBatch,
	pruneApiKeyUsageReceipts,
} from "../queries/api-keys/usage";
import { hashApiKey } from "../schema/api-keys";
import { buildConnectionAccessGrantStatements } from "../queries/connection-access/grant-statements";
import {
	getConnectionAccessOwner,
	createConnectionAccessRequest,
} from "../queries/connection-access/requests";
import {
	getEmbeddedContactCompany,
	getEmbeddedContactUser,
	identifyEmbeddedContact,
	listEmbeddedContacts,
	resolveProviderContactInstallation,
} from "../queries/embedded-contacts";
import { respondToWorkInteraction } from "../queries/work-items/interaction-responses";
import { getWorkItemById } from "../queries/work-items/work-item-reads";
import { createWorkItem } from "../queries/work-items/work-item-create";
import { listWorkItemsPage } from "../queries/work-items/work-item-lists";
import {
	countTriageQueues,
	listTriageQueue,
} from "../queries/work-items/triage";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "./test-postgres";
import {
	apps,
	organizationMembers,
	organizations,
} from "../schema-pg/tables/access";
import { contentSources } from "../schema-pg/tables/cms";
import { apiKeys } from "../schema-pg/tables/connections";
import { providerInstallations } from "../schema-pg/tables/routing";
import { embeddedContactUsers } from "../schema-pg/tables/sign-ins";
import { tedis } from "../schema-pg/tables/tedis";
import { workInteractionResponses } from "../schema-pg/tables/work-interactions";
import { osWorkspaces } from "../schema-pg/tables/workspaces";

const now = "2026-11-28T00:00:00.000Z";
const longContactName =
	"Maximiliane Freifrau von und zu Hohenlohe-Langenburg-Ingelfingen";

async function seedOrganizations(db: DbClient, ...ids: string[]) {
	await db
		.insert(organizations)
		.values(ids.map((id) => ({ id, name: id, slug: id })));
}

describe("ported access queries", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
	}, 120000);
	afterAll(async () => {
		await close?.();
	});

	describe("api-keys", () => {
		beforeAll(async () => {
			await seedOrganizations(db, "ak-org", "ak-list");
		});

		it("creates, reads, rotates and revokes a key", async () => {
			const { rawKey, apiKey } = await createApiKey(db, {
				organizationId: "ak-org",
				name: "primary",
			});
			const hash = await hashApiKey(rawKey);
			await expect(getApiKeyByHash(db, hash)).resolves.toMatchObject({
				id: apiKey.id,
			});

			const { rawKey: rotatedKey } = await rotateApiKey(db, apiKey.id);
			await expect(
				getApiKeyByHash(db, await hashApiKey(rotatedKey)),
			).resolves.toMatchObject({ id: apiKey.id });
			await expect(getApiKeyByPreviousHash(db, hash)).resolves.toMatchObject({
				id: apiKey.id,
			});
			await revokeApiKey(db, apiKey.id, "descope-admin");
			const authority = await getApiKeyAuthorityById(db, apiKey.id);
			expect(authority).toMatchObject({ id: apiKey.id, status: "revoked" });
			expect(authority).not.toHaveProperty("metadata");
		});

		it("lists new keys but excludes unsupported IDs from the page and total", async () => {
			const { apiKey } = await createApiKey(db, {
				organizationId: "ak-list",
				name: "listable",
			});
			const v7 = "018f3c2a-7b4d-7e8f-9a1b-2c3d4e5f6a7b";
			await db.insert(apiKeys).values(
				[v7, "legacy-key-1"].map((id) => ({
					id,
					organizationId: "ak-list",
					name: id,
					keyHash: `hash-${id}`,
					keyPreview: "...key",
				})),
			);
			const page = await listApiKeysPage(db, "ak-list");
			expect(page.data.map((row) => row.id)).toEqual([apiKey.id]);
			expect(page.total).toBe(1);
		});

		it("counts queued API-key usage once across overlapping deliveries", async () => {
			const { apiKey } = await createApiKey(db, {
				organizationId: "ak-org",
				name: "metered",
			});
			await db
				.update(apiKeys)
				.set({
					requestsThisMonth: null,
					totalRequests: null,
				})
				.where(eq(apiKeys.id, apiKey.id));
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
		const scope = {
			providerOrganizationId: "ec-provider",
			providerApiKeyId: "ec-key-id",
			externalTenantId: "tenant-1",
		};
		beforeAll(async () => {
			await seedOrganizations(db, "ec-provider", "ec-customer");
			await db.insert(apps).values({
				id: "ec-app",
				organizationId: "ec-provider",
				name: "Embedded",
				slug: "ec-app",
			});
			await db.insert(apiKeys).values({
				id: "ec-key-id",
				organizationId: "ec-provider",
				name: "provider key",
				keyHash: "ec-key-hash",
				keyPreview: "...ec",
			});
			await db.insert(osWorkspaces).values({
				id: "ec-ws",
				organizationId: "ec-customer",
				name: "Customer",
				createdByKind: "user",
				createdById: "user-1",
			});
			await db.insert(tedis).values({
				runtimeProfileId: "fixture-runtime",
				id: "33333333-3333-4333-8333-333333333333",
				organizationId: "ec-customer",
				name: "Helper",
				slug: "ec-tedi",
			});
			await db.insert(providerInstallations).values({
				...scope,
				id: installationId,
				providerAppId: "ec-app",
				customerOrganizationId: "ec-customer",
				primaryWorkspaceId: "ec-ws",
				primaryTediId: "33333333-3333-4333-8333-333333333333",
				companyProfile: {
					name: "Acme",
					customAttributes: {},
					firstSeenAt: now,
					lastSeenAt: now,
					revision: 1,
				},
				allowedOrigin: "https://app.example.com",
				hostTenantArgument: "tenant",
				hostTenantNamespace: "ns",
				provisionedBy: "test",
			});
			await db.insert(embeddedContactUsers).values(
				[
					{
						hostUserId: "host-1",
						name: longContactName,
						email: "zed@example.com",
					},
					{ hostUserId: "host-other", name: "Other contact" },
				].map((contact) => ({
					installationId,
					firstSeenAt: now,
					lastSeenAt: now,
					...contact,
				})),
			);
		});

		it("resolves installations and reads company and user profiles", async () => {
			await expect(
				resolveProviderContactInstallation(db, scope),
			).resolves.toMatchObject({ id: installationId });
			for (const mismatch of [
				{ providerOrganizationId: "ec-customer" },
				{ providerApiKeyId: "wrong-key" },
				{ externalTenantId: "wrong-tenant" },
			]) {
				await expect(
					resolveProviderContactInstallation(db, { ...scope, ...mismatch }),
				).resolves.toBeUndefined();
			}
			await expect(
				getEmbeddedContactCompany(
					db,
					scope.providerOrganizationId,
					installationId,
				),
			).resolves.toMatchObject({ fallbackName: "ec-customer" });
			await expect(
				getEmbeddedContactUser(
					db,
					scope.providerOrganizationId,
					installationId,
					"host-1",
				),
			).resolves.toMatchObject({ email: "zed@example.com" });
		});

		it("preserves omitted contact attributes and clears explicit nulls", async () => {
			const contact = {
				providerOrganizationId: "ec-provider",
				installationId,
				hostUserId: "host-2",
				now,
			};
			await identifyEmbeddedContact(db, {
				...contact,
				profile: {
					company: { name: "Acme Inc" },
					user: { customAttributes: { seat: 3, note: "keep" } },
				},
			});

			const patched = await identifyEmbeddedContact(db, {
				...contact,
				profile: { user: { customAttributes: { seat: null } } },
			});
			expect(patched.user?.customAttributes).toEqual({ note: "keep" });
			expect(patched.company?.companyProfile?.name).toBe("Acme Inc");
		});

		it("filters the contact directory by search and host user IDs", async () => {
			const page = {
				providerOrganizationId: "ec-provider",
				offset: 0,
				limit: 10,
			};
			const people = await listEmbeddedContacts(db, {
				...page,
				kind: "people",
				search: longContactName.toUpperCase(),
			});
			expect(people).toMatchObject({
				total: 1,
				people: [{ hostUserId: "host-1" }],
				companies: [{ installationId }],
			});
			await expect(
				listEmbeddedContacts(db, {
					...page,
					kind: "people",
					hostUserIds: ["host-1"],
				}),
			).resolves.toMatchObject({
				people: [{ hostUserId: "host-1" }],
				total: 1,
			});

			for (const [search, companies] of [
				["tenant-1", [{ installationId }]],
				["acme", [{ installationId }]],
				["unknown-company", []],
			] as const) {
				await expect(
					listEmbeddedContacts(db, {
						...page,
						kind: "companies",
						search,
					}),
				).resolves.toMatchObject({ companies, total: companies.length });
			}
		});
	});

	it("routes access to the owner and requires an approval receipt for a single grant", async () => {
		const tediId = "55555555-5555-4555-8555-555555555555";
		const otherTediId = "44444444-4444-4444-8444-444444444444";
		const organizationId = "ca-org";
		const providerId = "provider-app";
		const ownerUserId = "user-1";
		const grantKey = `${providerId}:`;
		const orgs = organizations;
		await seedOrganizations(db, "ca-other-org");
		await db.insert(orgs).values({
			id: organizationId,
			name: organizationId,
			slug: organizationId,
			metadata: {
				connectionConsumerGrants: {
					[grantKey]: {
						mode: "selected",
						tediIds: [],
						skills: [],
					},
				},
			},
		});
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: tediId,
				organizationId,
				name: "Ada",
				slug: "ca-ada",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: otherTediId,
				organizationId: "ca-other-org",
				name: "Other",
				slug: "ca-other",
			},
		]);
		await db.insert(organizationMembers).values({
			id: "ca-m1",
			organizationId,
			userId: ownerUserId,
			email: "owner@example.com",
			role: "owner",
			kind: "human",
			status: "active",
		});
		await expect(
			getConnectionAccessOwner(db, { organizationId, providerId }),
		).resolves.toBe(ownerUserId);

		const input = {
			organizationId,
			providerId,
			scope: "tenant" as const,
			ownerUserId,
			tediId,
		};
		const interaction = await createConnectionAccessRequest(db, input);
		expect(interaction).toMatchObject({
			kind: "handoff",
			targetType: "user",
			targetId: ownerUserId,
		});
		await expect(
			createConnectionAccessRequest(db, input),
		).resolves.toMatchObject({ id: interaction!.id });
		await expect(
			createConnectionAccessRequest(db, { ...input, tediId: otherTediId }),
		).resolves.toBeUndefined();

		const readGrant = async () => {
			const [org] = await db
				.select({ metadata: orgs.metadata })
				.from(orgs)
				.where(eq(orgs.id, organizationId));
			return org?.metadata;
		};
		const receiptId = "ca-resp-1";
		const { statements } = await buildConnectionAccessGrantStatements(
			db,
			interaction!,
			receiptId,
			{ type: "user", id: ownerUserId },
		);
		await db.batch(statements as never);
		expect(await readGrant()).toMatchObject({
			connectionConsumerGrants: { [grantKey]: { tediIds: [] } },
		});

		await db.insert(workInteractionResponses).values({
			id: receiptId,
			orgId: organizationId,
			interactionId: interaction!.id,
			resolvedRequestVersion: interaction!.version + 1,
			resolutionFence: "fence-1",
			responderType: "user",
			responderId: ownerUserId,
			body: "approved",
			responseKind: "handoff_accepted",
			resolvesRequest: true,
			respondedAt: now,
		});

		await db.batch(statements as never);
		await db.batch(statements as never);
		expect(await readGrant()).toMatchObject({
			connectionConsumerGrants: { [grantKey]: { tediIds: [tediId] } },
		});
	});

	it("keeps access-card holders out of proposal queues and closes them on answer", async () => {
		const organizationId = "ca-hold-org";
		const ownerUserId = "user-hold";
		const tediId = "66666666-6666-4666-8666-666666666666";
		await seedOrganizations(db, organizationId);
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: tediId,
			organizationId,
			name: "Ada",
			slug: "ca-hold-ada",
		});
		await db.insert(organizationMembers).values({
			id: "ca-hold-m",
			organizationId,
			userId: ownerUserId,
			email: "hold@example.com",
			role: "owner",
			kind: "human",
			status: "active",
		});
		const ask = (providerId: string, workItemId?: string) =>
			createConnectionAccessRequest(
				db,
				{
					organizationId,
					providerId,
					scope: "tenant",
					ownerUserId,
					tediId,
				},
				workItemId,
			);
		const answer = (
			card: NonNullable<Awaited<ReturnType<typeof ask>>>,
			responseKind: "handoff_accepted" | "handoff_declined",
		) =>
			respondToWorkInteraction(db, {
				id: crypto.randomUUID(),
				orgId: organizationId,
				interactionId: card.id,
				expectedVersion: card.version,
				responder: { type: "user", id: ownerUserId },
				responseKind,
				body: "Answered",
				resolvesRequest: true,
				now: new Date().toISOString(),
			});
		const disposition = async (id: string) =>
			(await getWorkItemById(db, id, organizationId))?.disposition;

		const declined = (await ask("provider-declined"))!;
		const accepted = (await ask("provider-accepted"))!;
		const proposal = await createWorkItem(db, {
			id: crypto.randomUUID(),
			orgId: organizationId,
			title: "Connection access",
			createdAt: now,
		});
		const onWork = (await ask("provider-on-work", proposal.id))!;
		const scope = { orgId: organizationId, now };
		expect(
			(await listTriageQueue(db, { ...scope, projectId: null })).map(
				(row) => row.id,
			),
		).toEqual([proposal.id]);
		expect(await countTriageQueues(db, scope)).toEqual({
			queues: [{ projectId: null, count: 1 }],
			snoozed: 0,
		});
		await expect(
			listWorkItemsPage(db, {
				orgId: organizationId,
				disposition: "proposed",
				titleContains: "Connection access",
			}),
		).resolves.toMatchObject({ data: [{ id: proposal.id }], total: 1 });
		expect(await disposition(declined.id)).toBe("proposed");
		await answer(declined, "handoff_declined");
		expect(await disposition(declined.id)).toBe("cancelled");
		await answer(onWork, "handoff_accepted");
		expect(await disposition(proposal.id)).toBe("proposed");
		await answer(accepted, "handoff_accepted");
		expect(await disposition(accepted.id)).toBe("cancelled");
	});

	it("loads only apps with content sources and groups their newest sources first", async () => {
		await seedOrganizations(db, "sync-org");
		const metadata = { contentConfig: { syncInterval: "weekly" as const } };
		await db.insert(apps).values(
			["sync-app-a", "sync-app-b", "sync-app-empty"].map((id) => ({
				id,
				organizationId: "sync-org",
				name: id,
				slug: id,
				metadata,
			})),
		);
		await db.insert(contentSources).values(
			[
				{
					id: "older",
					appId: "sync-app-a",
					createdAt: "2026-11-01T00:00:00.000Z",
				},
				{ id: "newer", appId: "sync-app-a", createdAt: now },
				{ id: "other", appId: "sync-app-b", createdAt: now },
			].map((source) => ({
				...source,
				sourceType: "website" as const,
				sourceUrl: `https://example.test/${source.id}`,
			})),
		);
		expect(await listAppsWithContentSources(db)).toMatchObject([
			{
				id: "sync-app-a",
				metadata,
				sources: [{ id: "newer" }, { id: "older" }],
			},
			{ id: "sync-app-b", sources: [{ id: "other" }] },
		]);
		expect(await listAppsWithContentSources(db, "sync-app-b")).toMatchObject([
			{ id: "sync-app-b", sources: [{ id: "other" }] },
		]);
	});

	it("fences app content and resets stale search projections", async () => {
		await seedOrganizations(db, "source-org");
		await db.insert(apps).values(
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
			config: { includePaths: ["/docs/*"] },
		});
		expect(await deleteContentSource(db, "source", "app-2")).toBe(false);
		expect((await getContentSource(db, "source"))?.config).toEqual({
			includePaths: ["/docs/*"],
		});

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
		await seedOrganizations(db, "summary-org", "other-summary-org");
		const scope = {
			organizationId: "summary-org",
			workspaceId: "workspace-1",
		};
		await db.insert(osWorkspaces).values({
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
		await applyOsWorkspaceSummary(db, snapshot);

		const report = {
			...scope,
			usage: { conversationCount: 2, messageCount: 4, runCount: 1 },
			runStatus: { activeRunCount: 1, latestRun: null },
			publishedAt,
		};
		await applyOsWorkspaceObjectUsage(db, report);
		expect(
			await applyOsWorkspaceSummary(db, { ...snapshot, revision: 9 }),
		).toBeUndefined();
		expect(await applyOsWorkspaceSummary(db, snapshot)).toBeUndefined();
		await applyOsWorkspaceSummary(db, { ...snapshot, revision: 11 });
		expect(
			await applyOsWorkspaceObjectUsage(db, {
				...report,
				organizationId: "other-summary-org",
				usage: { ...report.usage, conversationCount: 99 },
			}),
		).toBe(false);
		expect(await listOsWorkspaceSummaries(db, "other-summary-org")).toEqual([]);

		const stored = await getOsWorkspaceSummary(db, scope);
		expect(stored).toMatchObject({ revision: 11 });
		expect(parseOsWorkspaceSummaryPayload(stored!)).toMatchObject({
			usage: report.usage,
			runStatus: report.runStatus,
		});
	}, 30_000);
});
