import { DatabaseSync } from "node:sqlite";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { schemaDdl } from "../test/schema-ddl";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPGlite } from "../test/pglite-facade";
import {
	osShareLinks,
	osShareSessions,
	osReviewBatches,
	osReviewFeedback,
} from "../schema/os-shares";
import { osGadgets } from "../schema/os-gadgets";
import { osWorkspaces } from "../schema/os-workspaces";
import {
	createOsReviewBatch,
	getActiveOsReviewBatchForGadget,
	getOsReviewBatch,
	listOsReviewBatchRounds,
	listOsReviewFeedback,
	saveOsReviewFeedback,
} from "./os-review-batches";
const now = "2026-10-06T12:00:00.000Z";
const past = "2026-10-06T11:00:00.000Z";
const revokeLink = `UPDATE os_share_links SET revoked_at='${past}'`;
const expireLink = `UPDATE os_share_links SET expires_at='${past}'`;
const batch = {
	id: "batch",
	organizationId: "org",
	shareLinkId: "share",
	sourceOutputId: "output",
	sourceRevisionId: "revision",
	title: "Review batch",
	cards: JSON.stringify([{ id: "card" }]),
	accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
	createdById: "owner",
	createdAt: now,
};
const params = {
	organizationId: "org",
	access: {
		kind: "share" as const,
		shareId: "share",
		sessionHash: "sessionhash",
	},
	batchId: "batch",
	cardId: "card",
	reviewerId: "reviewer",
	expectedRevision: 0,
	decision: "edit" as const,
	editedReply: "Useful reply",
	reason: "Check price",
	now,
};

for (const store of ["d1", "postgres"] as const) {
	describe(`bounded review persistence: ${store}`, () => {
		let db: DbQueryClient;
		let exec: (statement: string) => void | Promise<void>;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = new DatabaseSync(":memory:");
				sqlite.exec("PRAGMA foreign_keys=OFF");
				sqlite.exec(
					schemaDdl(
						osShareLinks,
						osShareSessions,
						osReviewBatches,
						osReviewFeedback,
						osGadgets,
						osWorkspaces,
					),
				);
				db = createDbQueryClient(createD1Facade(sqlite));
				exec = (statement) => sqlite.exec(statement);
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPGlite();
				db = fixture.db;
				close = fixture.close;
				exec = async (statement) => {
					await fixture.engine.exec(statement);
				};
				await fixture.engine.exec(
					"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org')",
				);
				await db.insert(coreTable(db, osWorkspaces)).values({
					id: "workspace",
					organizationId: "org",
					name: "Workspace",
					createdByKind: "user",
					createdById: "owner",
				});
			}
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		beforeEach(async () => {
			await exec(
				"DELETE FROM os_review_feedback; DELETE FROM os_review_batches; DELETE FROM os_share_sessions; DELETE FROM os_share_links; DELETE FROM os_gadgets",
			);
			await db.insert(coreTable(db, osGadgets)).values({
				id: "gadget",
				organizationId: "org",
				workspaceId: "workspace",
				name: "Review",
				createdByKind: "user",
				createdById: "owner",
				status: "active",
			});
			await db.insert(coreTable(db, osShareLinks)).values({
				id: "share",
				organizationId: "org",
				resourceType: "gadget",
				resourceId: "gadget",
				tokenHash: "linkhash",
				role: "use",
				createdByKind: "user",
				createdById: "owner",
			});
			await db.insert(coreTable(db, osShareSessions)).values({
				id: "session",
				shareLinkId: "share",
				sessionTokenHash: "sessionhash",
				expiresAt: "2026-10-07T12:00:00.000Z",
			});
		});

		it("keeps every immutable round on a link and serves the newest", async () => {
			await createOsReviewBatch(db, batch, now);
			const later = "2026-10-06T13:00:00.000Z";
			await createOsReviewBatch(
				db,
				{ ...batch, id: "second", createdAt: later },
				later,
			);
			await createOsReviewBatch(db, { ...batch, title: "Changed" }, later);
			expect(await getOsReviewBatch(db, "other-org", "share")).toBeUndefined();
			expect(await getOsReviewBatch(db, "org", "share")).toMatchObject({
				id: "second",
			});
			expect(await getOsReviewBatch(db, "org", "share", "batch")).toMatchObject(
				{
					cards: batch.cards,
					title: "Review batch",
				},
			);
			expect(
				(await listOsReviewBatchRounds(db, "org", "share")).map((r) => r.id),
			).toEqual(["second", "batch"]);
		});
		it("keeps reviewers separate and rejects stale writes without changing research", async () => {
			await createOsReviewBatch(db, batch, now);
			await saveOsReviewFeedback(db, params);
			expect(await saveOsReviewFeedback(db, params)).toBeUndefined();
			const update = {
				...params,
				expectedRevision: 1,
				decision: "skip" as const,
			};
			await saveOsReviewFeedback(db, update);
			expect(
				await saveOsReviewFeedback(db, { ...update, decision: "edit" }),
			).toBeUndefined();
			await saveOsReviewFeedback(db, { ...params, reviewerId: "other" });
			expect(
				await listOsReviewFeedback(db, "org", "batch", "reviewer"),
			).toMatchObject([
				{ reviewerId: "reviewer", revision: 2, decision: "skip" },
			]);
			expect(
				await listOsReviewFeedback(db, "org", "batch", "other"),
			).toMatchObject([{ reviewerId: "other", revision: 1, decision: "edit" }]);
			expect(await listOsReviewFeedback(db, "other-org", "batch")).toHaveLength(
				0,
			);
			expect(await getOsReviewBatch(db, "org", "share")).toMatchObject({
				cards: batch.cards,
				sourceRevisionId: "revision",
			});
		});
		it("returns the latest 1000 feedback rows with ties ordered by ID", async () => {
			await createOsReviewBatch(db, batch, now);
			await exec(`
				WITH RECURSIVE reviewers(n) AS (
					SELECT 1000
					UNION ALL
					SELECT n + 1 FROM reviewers WHERE n < 2000
				)
				INSERT INTO os_review_feedback
					(id, organization_id, batch_id, card_id, reviewer_id, revision, decision, edited_reply, reason, updated_at)
				SELECT CAST(n AS TEXT), 'org', 'batch', 'card', CAST(n AS TEXT), 1, 'skip', '', '',
					CASE n
						WHEN 1000 THEN '2026-10-06T13:00:00.000Z'
						WHEN 2000 THEN '2026-10-06T11:00:00.000Z'
						ELSE '2026-10-06T12:00:00.000Z'
					END
				FROM reviewers
			`);
			const ids = (await listOsReviewFeedback(db, "org", "batch")).map(
				(row) => row.id,
			);
			expect(ids).toHaveLength(1000);
			expect(ids.slice(0, 2)).toEqual(["1000", "1999"]);
			expect(ids.at(-1)).toBe("1001");
		});
		it.each([
			["revoked link", revokeLink],
			["expired link", expireLink],
			["revoked session", `UPDATE os_share_sessions SET revoked_at='${past}'`],
			["expired session", `UPDATE os_share_sessions SET expires_at='${past}'`],
			["narrowed policy", "UPDATE os_share_links SET policy_max_role='viewer'"],
			["archived gadget", "UPDATE os_gadgets SET status='archived'"],
		])(
			"atomically refuses inserts and updates after %s",
			async (_, mutation) => {
				await createOsReviewBatch(db, batch, now);
				const saved = await saveOsReviewFeedback(db, params);
				expect(saved).toBeDefined();
				await exec(mutation);
				expect(
					await saveOsReviewFeedback(db, { ...params, reviewerId: "new" }),
				).toBeUndefined();
				expect(
					await saveOsReviewFeedback(db, {
						...params,
						expectedRevision: 1,
						decision: "skip",
					}),
				).toBeUndefined();
				expect(await listOsReviewFeedback(db, "org", "batch")).toEqual([saved]);
			},
		);
		it("rejects feedback outside its tenant, session, link, gadget, card or batch", async () => {
			await createOsReviewBatch(db, batch, now);
			for (const patch of [
				{ organizationId: "other" },
				{ access: { ...params.access, sessionHash: "foreign" } },
				{ access: { ...params.access, shareId: "foreign" } },
				{ access: { kind: "workspace" as const, gadgetId: "foreign" } },
				{ cardId: "missing" },
				{ batchId: "foreign" },
			]) {
				expect(
					await saveOsReviewFeedback(db, { ...params, ...patch }),
					JSON.stringify(patch),
				).toBeUndefined();
			}
		});
		it("shares one feedback record with the workspace until the link is revoked", async () => {
			const lookup = { organizationId: "org", gadgetId: "gadget", now };
			await createOsReviewBatch(db, batch, now);
			expect((await getActiveOsReviewBatchForGadget(db, lookup))?.id).toBe(
				"batch",
			);
			expect(
				await getActiveOsReviewBatchForGadget(db, {
					...lookup,
					organizationId: "other",
				}),
			).toBeUndefined();
			const workspace = {
				...params,
				access: { kind: "workspace" as const, gadgetId: "gadget" },
			};
			await saveOsReviewFeedback(db, workspace);
			await saveOsReviewFeedback(db, { ...params, expectedRevision: 1 });
			expect(await listOsReviewFeedback(db, "org", "batch")).toMatchObject([
				{ revision: 2 },
			]);
			await exec(revokeLink);
			expect(await getActiveOsReviewBatchForGadget(db, lookup)).toBeUndefined();
			expect(
				await saveOsReviewFeedback(db, { ...workspace, expectedRevision: 2 }),
			).toBeUndefined();
		});
		it.each([
			["revoked link", revokeLink],
			["expired link", expireLink],
			[
				"different owner",
				"UPDATE os_share_links SET created_by_id='someone-else'",
			],
		])("refuses to create a batch for a %s", async (_, mutation) => {
			await exec(mutation);
			expect(await createOsReviewBatch(db, batch, now)).toBeUndefined();
		});
	});
}
