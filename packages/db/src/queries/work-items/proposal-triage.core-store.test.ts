import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { workInteractions } from "../../schema/work-interactions";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";
import { createMigratedStore } from "../../test/migrated-stores";
import { chunkForBoundParams } from "../../utils/batch";
import { acceptWorkItem } from "./work-item-accept";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import {
	PROPOSAL_DIGEST_SCHEMA,
	retireStaleProposalDigests,
} from "./proposal-digests";
import {
	listUndeliveredProposalHolds,
	readProposalVerdictState,
	recordProposalHold,
	reverseProposalVerdict,
} from "./proposal-triage";

const at = "2026-12-01T10:00:00.000Z";
const later = "2026-12-01T11:00:00.000Z";
const verdict = (id: string, decision: "accept" | "hold") => ({
	id,
	decision,
	checks: [],
	score: 0.95,
	reason: "Fits the project.",
	recommendation: "Proceed.",
	decider: "Clef" as const,
	...(decision === "hold" ? { digestAfter: at } : {}),
});

for (const store of ["d1", "postgres"] as const)
	describe(`proposal triage on ${store}`, () => {
		let db: DbClient;
		let close: () => void | Promise<void>;
		let skipAdmissionGuard: () => unknown;
		beforeAll(async () => {
			const fixture = await createMigratedStore(store);
			// Attempts are seeded directly; admission is not under test here.
			skipAdmissionGuard = () =>
				fixture.sqlite?.exec(
					"DROP TRIGGER work_attempt_admission_insert_guard",
				) ?? fixture.engine?.exec("SET session_replication_role = replica");
			db = fixture.db;
			close = fixture.close;
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Example", slug: "example" });
			await db.insert(coreTable(db, workItems)).values(
				["held", "ran"].map((id) => ({
					id,
					orgId: "org",
					title: id,
					accountableOwnerType: "user" as const,
					accountableOwnerId: "owner",
					admissionSpecRevision: "test",
					createdAt: at,
					updatedAt: at,
				})),
			);
		}, 120000);
		afterAll(async () => {
			await close?.();
		});

		it("lists undelivered holds only for eligible organizations", async () => {
			const held = (await getWorkItemById(db, "held", "org"))!;
			const hold = verdict("11111111-1111-4111-8111-111111111111", "hold");
			expect(await recordProposalHold(db, held, hold, at)).toBe(true);
			expect(
				(await listUndeliveredProposalHolds(db, later)).map(({ id }) => id),
			).toEqual(["held"]);
			const orgs = coreTable(db, organizations);
			for (const metadata of [
				{ retiredAt: at },
				{ cancelledAt: at },
				{ workProposalTriage: { enabled: false } },
			]) {
				const [updated] = await db
					.update(orgs)
					.set({ metadata })
					.where(eq(orgs.id, "org"))
					.returning({ metadata: orgs.metadata });
				expect(updated?.metadata).toEqual(metadata);
				expect(
					await listUndeliveredProposalHolds(db, later),
					JSON.stringify(metadata),
				).toEqual([]);
			}
			await db.update(orgs).set({ metadata: null }).where(eq(orgs.id, "org"));
			await db.insert(coreTable(db, workInteractions)).values({
				id: "digest",
				orgId: "org",
				workItemId: "held",
				kind: "coordination",
				subject: "Work proposals for your decision",
				prompt: "Review these proposals.",
				creatorType: "system",
				creatorId: "tedix",
				createdAt: later,
				metadata: {
					schema: PROPOSAL_DIGEST_SCHEMA,
					proposalVerdictIds: [hold.id],
				},
			});
			expect(await listUndeliveredProposalHolds(db, later)).toEqual([]);
		});

		it("treats a held verdict as settled once a person accepts the proposal", async () => {
			const held = (await getWorkItemById(db, "held", "org"))!;
			expect(await readProposalVerdictState(db, held)).toMatchObject({
				status: "current",
				reversible: true,
			});
			// More history than one page of events, so the decision is not in it.
			for (const chunk of chunkForBoundParams(
				Array.from({ length: 100 }, (_, index) => ({
					id: `comment-${index}`,
					orgId: "org",
					workItemId: "held",
					eventType: "work.commented",
					actorType: "user" as const,
					actorId: "owner",
					payload: {},
					occurredAt: at,
				})),
				10,
			))
				await db.insert(coreTable(db, workEvents)).values(chunk);
			const accepted = await acceptWorkItem(db, {
				orgId: "org",
				workItemId: "held",
				actor: { type: "user", id: "owner" },
				acceptanceContract: {
					version: 1,
					doneLooksLike: "Publish the result.",
				},
				acceptedAt: later,
				keepUnfiled: true,
				applyHumanAcceptanceDefaults: true,
			});
			const cards = coreTable(db, workInteractions);
			const [retired] = await db
				.select()
				.from(cards)
				.where(eq(cards.id, "digest"));
			expect(retired).toMatchObject({ status: "cancelled", version: 2 });
			// Simulate delivery racing the acceptance decision, with the decided
			// proposal listed after a still-proposed anchor.
			await db.insert(cards).values({
				id: "late-digest",
				orgId: "org",
				workItemId: "ran",
				kind: "coordination",
				subject: "Work proposals for your decision",
				prompt: "Review these proposals.",
				creatorType: "system",
				creatorId: "tedix",
				createdAt: later,
				metadata: {
					schema: PROPOSAL_DIGEST_SCHEMA,
					proposalWorkItemIds: ["ran", "held"],
				},
			});
			await retireStaleProposalDigests(db, later);
			const [late] = await db
				.select()
				.from(cards)
				.where(eq(cards.id, "late-digest"));
			expect(late).toMatchObject({
				status: "cancelled",
				version: 2,
				metadata: {
					schema: PROPOSAL_DIGEST_SCHEMA,
					proposalWorkItemIds: ["ran", "held"],
				},
			});
			// The Work page reads this state; the reversal API enforces it.
			expect(await readProposalVerdictState(db, accepted)).toMatchObject({
				status: "superseded",
				verdict: { decision: "hold" },
				reversible: false,
			});
			await expect(
				reverseProposalVerdict(db, accepted, {
					actor: { type: "user", id: "owner" },
					expectedVersion: accepted.version,
					reason: "Not worth doing now",
					now: later,
				}),
			).rejects.toThrow("expected Tedix proposal verdict");
		});

		it("lets the owner reverse an automatic acceptance once its Attempt ends", async () => {
			const accept = verdict("22222222-2222-4222-8222-222222222222", "accept");
			await db
				.update(coreTable(db, workItems))
				.set({ disposition: "accepted", acceptedAt: at, version: 3 })
				.where(eq(coreTable(db, workItems).id, "ran"));
			await db.insert(coreTable(db, workEvents)).values({
				id: "accepted",
				orgId: "org",
				workItemId: "ran",
				eventType: "work.accepted",
				actorType: "system",
				actorId: "tedix",
				payload: { workItemVersion: 2, proposalVerdict: accept },
				occurredAt: at,
			});
			const attempts = coreTable(db, workAttempts);
			await skipAdmissionGuard();
			await db.insert(attempts).values({
				id: "33333333-3333-4333-8333-333333333333",
				orgId: "org",
				workItemId: "ran",
				executorType: "external_agent",
				executorId: "runner",
				executorSessionId: "session",
				externalSessionKey: "codex:ran",
				attemptNumber: 1,
				startedAt: at,
				heartbeatAt: at,
			});
			const reverse = async () =>
				reverseProposalVerdict(db, (await getWorkItemById(db, "ran", "org"))!, {
					actor: { type: "user", id: "owner" },
					expectedVersion: 3,
					reason: "Not worth doing now",
					now: later,
				});
			const ran = async () => (await getWorkItemById(db, "ran", "org"))!;
			expect(await readProposalVerdictState(db, await ran())).toMatchObject({
				status: "current",
				reversible: false,
			});
			await expect(reverse()).rejects.toThrow(
				"expected Tedix proposal verdict",
			);
			await db
				.update(attempts)
				.set({
					runtimeState: "finished",
					outcome: "succeeded",
					finishedAt: later,
					version: 2,
				})
				.where(eq(attempts.workItemId, "ran"));
			await expect(reverse()).resolves.toMatchObject({
				disposition: "proposed",
				version: 4,
			});
			expect(
				await db
					.select({ runtimeState: attempts.runtimeState })
					.from(attempts)
					.where(eq(attempts.workItemId, "ran")),
			).toEqual([{ runtimeState: "finished" }]);
			expect(await readProposalVerdictState(db, await ran())).toMatchObject({
				status: "reversed",
				ownerReason: "Not worth doing now",
				reversible: false,
			});
			await expect(reverse()).rejects.toThrow(
				"expected Tedix proposal verdict",
			);
		});
	});
