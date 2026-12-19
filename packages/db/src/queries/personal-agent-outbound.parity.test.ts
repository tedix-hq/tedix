import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type {
	PersonalAgentEnrollment,
	PersonalAgentOutcome,
} from "@tedix/api-contract/schemas/personal-agent-inbound";
import { coreTable } from "../core-store/client";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { userConfigs } from "../schema/user-configs";
import { organizationMembers } from "../schema/organization-members";
import { tediEmailAddresses } from "../schema/tedi-email";
import { tedis } from "../schema/tedis";
import { organizations } from "../schema/organizations";
import { projects } from "../schema/projects";
import { workEvents } from "../schema/work-events";
import { workEvidence } from "../schema/work-evidence";
import { workItems, workItemComments } from "../schema/work-items";
import {
	workInteractions,
	workInteractionResponses,
} from "../schema/work-interactions";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	claimPersonalAgentEmail,
	finishPersonalAgentEmail,
	getPersonalAgentEmailDestination,
	listPendingPersonalAgentEmails,
} from "./personal-agent-outbound/email";
import {
	acknowledgePersonalAgentOutcome,
	listPersonalAgentOutcomes,
	recordPersonalAgentOutcome,
} from "./personal-agent-outbound/outcomes";
import { listPersonalAgentOutcomeSources } from "./personal-agent-outbound/sources";
import { getPersonalAgentValue } from "./personal-agent-outbound/value";

const at = "2026-11-20T12:00:00.000Z";
const enrollment: PersonalAgentEnrollment = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org",
	projectId: "project",
	representedUserId: "person",
	sourceAgentName: "Scout",
	secretName: "fictional-secret",
	active: true,
	createdAt: at,
	delivery: {
		workComment: true,
		email: { memberId: "agent-member", senderAddressId: "sender" },
	},
};
const owner = {
	orgId: enrollment.orgId,
	userId: enrollment.representedUserId,
	enrollmentId: enrollment.id,
};
const outcome: PersonalAgentOutcome = {
	id: "pa-outcome:response:decision",
	sourceAgentId: enrollment.id,
	externalFindingId: "finding",
	workItemId: "work",
	interactionId: "interaction",
	responseId: "response",
	decision: "Approved",
	option: null,
	decidedBy: "person",
	decidedAt: at,
	sourceVersion: 2,
	correctsResponseId: null,
	supersedes: null,
	recordedAt: at,
	execution: {
		state: "verified",
		evidenceId: null,
		evidenceUri: null,
		evidenceVersion: null,
		observationSource: null,
		observerType: null,
		observerId: null,
		verificationId: null,
		observedAt: null,
	},
};

for (const store of ["d1", "postgres"] as const)
	describe(`personal outbound ${store}`, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		let rejectComment: () => Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(
					createD1Facade(sqlite, { maxBoundParams: 100 }),
				);
				close = () => sqlite.close();
				rejectComment = async () => {
					sqlite.exec(`CREATE TRIGGER reject_outbound_fixture BEFORE INSERT ON work_item_comments
					 WHEN NEW.id='rollback' BEGIN SELECT RAISE(ABORT,'fixture comment failure'); END;`);
				};
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
				rejectComment = async () => {
					await fixture.engine.exec(`
					 CREATE FUNCTION reject_outbound_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
					 BEGIN IF NEW.id='rollback' THEN RAISE EXCEPTION 'fixture comment failure'; END IF; RETURN NEW; END; $$;
					 CREATE TRIGGER reject_outbound_fixture BEFORE INSERT ON work_item_comments
					 FOR EACH ROW EXECUTE FUNCTION reject_outbound_fixture();
					`);
				};
			}
			await db
				.insert(coreTable(db, organizations))
				.values({ id: "org", name: "Org", slug: "org" });
			await db.insert(coreTable(db, projects)).values({
				id: "project",
				orgId: "org",
				key: "TEST",
				name: "Project",
				createdAt: at,
			});
			await db.insert(coreTable(db, tedis)).values({
				id: "tedi",
				organizationId: "org",
				name: "Tedi",
				slug: "tedi",
			});
			await db.insert(coreTable(db, organizationMembers)).values([
				{
					id: "person-member",
					organizationId: "org",
					userId: "person",
					descopeUserId: "person",
					email: "person@example.test",
					status: "active",
					role: "owner",
				},
				{
					id: "agent-member",
					organizationId: "org",
					userId: "agent",
					descopeUserId: "agent",
					representedUserId: "person",
					kind: "external_agent",
					email: "agent@example.test",
					status: "active",
					role: "member",
				},
			]);
			await db.insert(coreTable(db, tediEmailAddresses)).values({
				id: "sender",
				organizationId: "org",
				tediId: "tedi",
				address: "scout@example.test",
				localPart: "scout",
				domain: "example.test",
				kind: "primary",
				status: "active",
				createdBy: "person",
			});
			await db.insert(coreTable(db, userConfigs)).values({
				id: "config",
				userId: "person",
				namespace: "personal-agent-inbound.v1",
				key: `org:${enrollment.id}`,
				value: enrollment,
			});
			await db.insert(coreTable(db, workItems)).values({
				id: "work",
				orgId: "org",
				projectId: "project",
				title: "Finding",
				workKind: "coding",
				admissionSpecRevision: "fixture-admission",
				accountableOwnerType: "user",
				accountableOwnerId: "person",
				createdAt: at,
				updatedAt: at,
				provenance: {
					personalAgentContribution: {
						sourceAgentId: enrollment.id,
						representedUserId: "person",
						externalFindingId: "finding",
						kind: "proposal",
					},
				},
			});
			await db.insert(coreTable(db, workInteractions)).values({
				id: "interaction",
				orgId: "org",
				workItemId: "work",
				kind: "question",
				subject: "Review",
				prompt: "Approve?",
				creatorType: "user",
				creatorId: "person",
				targetType: "user",
				targetId: "person",
				createdAt: at,
				metadata: {
					source: "personal-agent-inbound",
					decisionDeck: { version: 1 },
				},
			});
			await db.insert(coreTable(db, workInteractionResponses)).values({
				id: "response",
				orgId: "org",
				interactionId: "interaction",
				resolvedRequestVersion: 2,
				resolutionFence: "response",
				responderType: "user",
				responderId: "person",
				body: "Approved",
				responseKind: "answer",
				resolvesRequest: true,
				respondedAt: at,
				metadata: { cardAction: "approve" },
			});
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("reads the direct human response and keeps JSON string and numeric result types", async () => {
			const sources = await listPersonalAgentOutcomeSources(db);
			expect(sources).toMatchObject([
				{
					responseId: "response",
					sourceVersion: 2,
					sourceKey: "response:decision",
				},
			]);
			const [source] = sources;
			expect(JSON.parse(source!.enrollment)).toMatchObject({
				id: enrollment.id,
			});
			expect(JSON.parse(source!.contribution)).toMatchObject({
				externalFindingId: "finding",
			});
			expect(JSON.parse(source!.metadata)).toEqual({ cardAction: "approve" });
		});

		it("records an outcome and comment once and rolls back if the comment fails", async () => {
			await recordPersonalAgentOutcome(db, owner.orgId, outcome);
			await recordPersonalAgentOutcome(db, owner.orgId, outcome);
			const workComments = coreTable(db, workItemComments);
			const comments = await db
				.select({ metadata: workComments.metadata })
				.from(workComments)
				.where(eq(workComments.workItemId, outcome.workItemId));
			expect(comments).toMatchObject([
				{
					metadata: {
						personalAgentOutcome: { id: outcome.id, decision: "Approved" },
					},
				},
			]);
			expect(await listPersonalAgentOutcomeSources(db)).toEqual([]);
			await rejectComment();
			await expect(
				recordPersonalAgentOutcome(db, owner.orgId, {
					...outcome,
					id: "rollback",
				}),
			).rejects.toThrow();
			expect(await listPersonalAgentOutcomes(db, owner)).toMatchObject([
				{ id: outcome.id },
			]);
		});

		it("claims delivery once and scopes acknowledgements and polling", async () => {
			expect(await getPersonalAgentEmailDestination(db, enrollment)).toEqual({
				to: "agent@example.test",
				from: "scout@example.test",
			});
			const pending = await listPendingPersonalAgentEmails(db);
			expect(pending).toHaveLength(1);
			expect(JSON.parse(pending[0]!.payload)).toMatchObject({ id: outcome.id });
			expect(await claimPersonalAgentEmail(db, enrollment, outcome)).toBe(true);
			expect(await claimPersonalAgentEmail(db, enrollment, outcome)).toBe(
				false,
			);
			expect(await listPendingPersonalAgentEmails(db)).toEqual([]);
			await finishPersonalAgentEmail(db, owner.orgId, outcome.id, {
				status: "sent",
			});

			const acknowledgement = { ...owner, outcomeId: outcome.id };
			expect(
				await acknowledgePersonalAgentOutcome(db, {
					...acknowledgement,
					userId: "other",
				}),
			).toBe(false);
			await acknowledgePersonalAgentOutcome(db, {
				...acknowledgement,
				reminderId: "reminder",
			});
			expect(await listPersonalAgentOutcomes(db, owner)).toMatchObject([
				{ emailStatus: "sent", acknowledgedAt: expect.any(String) },
			]);
			expect(
				await listPersonalAgentOutcomes(db, { ...owner, orgId: "other" }),
			).toEqual([]);
		});

		it("returns numeric cohort counts for decisions, verification, and delivery", async () => {
			expect(
				await getPersonalAgentValue(db, enrollment, "2026-11-01", "9999-01-01"),
			).toMatchObject({
				findings: 1,
				decidedFromCard: 1,
				verifiedOutcomes: 1,
				emailsSent: 1,
				agentReportedReminderRetirements: 1,
			});
		});

		it("keeps boolean verification observations and evidence-version comparisons in the backlog", async () => {
			await db.insert(coreTable(db, workEvidence)).values({
				id: "evidence",
				orgId: "org",
				workItemId: "work",
				claimKey: "claim",
				kind: "url",
				uri: "https://example.test/proof",
				submittedByType: "user",
				submittedById: "person",
				submittedAt: at,
				version: 2,
			});
			const observations = [
				{ id: "current", evidenceVersion: "2", matchesClaim: true },
				{ id: "stale", evidenceVersion: "1", matchesClaim: true },
				{ id: "mismatch", evidenceVersion: "2", matchesClaim: false },
			];
			await db.insert(coreTable(db, workEvents)).values(
				observations.map(({ id, evidenceVersion, matchesClaim }) => ({
					id: `work-observation:verification:${id}`,
					orgId: "org",
					workItemId: "work",
					eventType: "work.observation_recorded",
					actorType: "system" as const,
					actorId: "work-observation-migration",
					payload: {
						schema: "tedix.work-observation.v1",
						kind: "verification",
						record: {
							id,
							orgId: "org",
							workItemId: "work",
							evidenceId: "evidence",
							source: `checker-${id}`,
							verifierType: "system",
							verifierId: "checker",
							claimed: { evidenceVersion },
							observed: {},
							matchesClaim,
							observedAt: at,
						},
					},
					occurredAt: at,
				})),
			);
			const rows = await listPersonalAgentOutcomeSources(db);
			expect(rows).toHaveLength(3);
			expect(rows).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						verificationId: "current",
						observationState: "verified",
						evidenceVersion: "2",
					}),
					expect.objectContaining({
						verificationId: "stale",
						observationState: "unverified",
					}),
					expect.objectContaining({
						verificationId: "mismatch",
						observationState: "contradicted",
					}),
				]),
			);
			expect(new Set(rows.map((row) => row.sourceKey)).size).toBe(3);
		});

		it("stops new outbound writes when the enrollment becomes inactive", async () => {
			await db
				.update(coreTable(db, userConfigs))
				.set({ value: { ...enrollment, active: false } })
				.where(eq(coreTable(db, userConfigs).id, "config"));
			const late = { ...outcome, id: "inactive" };
			await recordPersonalAgentOutcome(db, owner.orgId, late);
			expect(await listPersonalAgentOutcomes(db, owner)).toMatchObject([
				{ id: outcome.id },
			]);
			expect(await claimPersonalAgentEmail(db, enrollment, late)).toBe(false);
		});
	});
