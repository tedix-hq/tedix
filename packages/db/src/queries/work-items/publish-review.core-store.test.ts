import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
	organizationMembers,
	organizations,
} from "../../schema-pg/tables/access";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "../../schema-pg/tables/external-agents";
import {
	projects,
	workAttempts,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { createMigratedPostgres } from "../../test/test-postgres";
import { previewWorkAdmission } from "./admission-record";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { listRecentWorkItemComments } from "./comments";
import { respondToWorkInteraction } from "./interaction-responses";
import { decideEscalatedWorkReview } from "./hand-in";
import { settleLapsedChecks } from "./lapsed-check-settlement";
import { completeCheckedWork } from "./landed-work-close";
import { openOwedPublishedChecks } from "./owed-published-checks";
import { completeLandedWork } from "./production-verification-closeout";
import { deriveWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { cancelWorkItem } from "./work-item-cancel";
import { changePendingWorkReviewPolicy } from "./work-review-policy";
import { listWorkItemsPage } from "./work-item-lists";
import { getWorkItemById } from "./work-item-reads";

const sha = (digit: string) => digit.repeat(40);
const at = (minutes: number) =>
	new Date(Date.parse("2026-11-28T00:00:00.000Z") + minutes * 60_000)
		.toISOString()
		.replace(/\.\d+Z$/, ".000Z");
/** Two tedis and one other agent, all on the same runner. */
const sessions = {
	ada: { harness: "tedi", modelId: "ada", key: "tedi:ada-run" },
	ben: { harness: "tedi", modelId: "ben", key: "tedi:ben-run" },
	reviewer: { harness: "claude-code", modelId: "model", key: "claude-code:1" },
};
type Session = keyof typeof sessions;

describe("reviews of commits a runner publishes for a tedi", () => {
	let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
	let db: typeof fixture.db;
	let clock = 0;
	const now = () => at(++clock);

	beforeAll(async () => {
		fixture = await createMigratedPostgres();
		db = fixture.db;
		await fixture.engine.exec("SET session_replication_role = replica");
		await db
			.insert(organizations)
			.values({ id: "org", name: "Org", slug: "org" });
		await db.insert(organizationMembers).values({
			id: "owner-member",
			organizationId: "org",
			userId: "owner",
			email: "owner@example.test",
		});
		await db.insert(externalAgentPrincipals).values({
			id: "runner",
			organizationId: "org",
			key: "runner",
			displayName: "Runner",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		});
		await db.insert(externalAgentSessions).values(
			Object.entries(sessions).map(([id, { harness, modelId, key }]) => ({
				id,
				organizationId: "org",
				principalId: "runner",
				externalSessionKey: key,
				harness,
				harnessVersion: "fixture",
				modelProvider: "fixture",
				modelId,
				modelVersion: "fixture",
				identitySource: "explicit" as const,
				startedAt: at(0),
				lastSeenAt: at(0),
			})),
		);
		await fixture.engine.exec("SET session_replication_role = origin");
	});
	afterAll(() => fixture?.close());

	const work = async (id: string) => (await getWorkItemById(db, id, "org"))!;
	const seedTediWork = (
		id: string,
		overrides: Partial<typeof workItems.$inferInsert> = {},
	) =>
		db.insert(workItems).values({
			id,
			orgId: "org",
			title: `Change ${id}`,
			disposition: "accepted",
			workKind: "coding",
			riskLevel: "low",
			reviewPolicy: "none",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			executorType: "external_agent",
			executorId: "tedi",
			dispatchState: "ready",
			acceptanceContract: { version: 1, doneLooksLike: "The page works." },
			metadata: {
				onlyExecutor: true,
				laneDispatch: { repository: "https://example.test/app" },
			},
			createdAt: at(0),
			acceptedAt: at(0),
			admissionSpecRevision: `${id}-spec`,
			...overrides,
		});

	/** One finished run of this Work, settled the way a runner settles it. */
	const run = async (
		workItemId: string,
		session: Session,
		settlement: Pick<
			Parameters<typeof settleWorkItemAttempt>[1],
			"outcome" | "metadata" | "tediCommit"
		>,
	) => {
		const attemptId = crypto.randomUUID();
		const startedAt = now();
		const previous = await db
			.select({ id: workAttempts.id })
			.from(workAttempts)
			.where(eq(workAttempts.workItemId, workItemId));
		await fixture.engine.exec("SET session_replication_role = replica");
		await db.insert(workAttempts).values({
			id: attemptId,
			orgId: "org",
			workItemId,
			executorType: "external_agent",
			executorId: "runner",
			executorSessionId: session,
			externalSessionKey: sessions[session].key,
			attemptNumber: previous.length + 1,
			runtimeState: "running",
			startedAt,
			heartbeatAt: startedAt,
			expiresAt: at(clock + 60),
			metadata: {
				lane: true,
				routing: { executor: "x", model: sessions[session].modelId },
			},
		});
		await fixture.engine.exec("SET session_replication_role = origin");
		const params = {
			orgId: "org",
			workItemId,
			attemptId,
			executor: { type: "external_agent" as const, id: "runner" },
			sessionId: session,
			externalSessionKey: sessions[session].key,
			settledAt: now(),
			...settlement,
		};
		return { params, ...(await settleWorkItemAttempt(db, params)) };
	};

	const needsReview = (commit: string) => ({
		outcome: "cancelled" as const,
		tediCommit: {
			state: "needs_review" as const,
			commitSha: commit,
			ref: `refs/lane-evicted/example/review-${commit.slice(0, 12)}`,
			machine: "Studio",
			reason: "It changes sign-in",
			checks: ["type check"],
		},
	});
	const landed = (commit: string, ...more: string[]) => ({
		outcome: "succeeded" as const,
		metadata: {
			laneResult: { outcome: "completed", commitSha: commit },
			settlement: { mode: "commit", commitShas: [commit, ...more] },
		},
	});
	const published = (commit: string) => ({
		...landed(commit),
		tediCommit: { state: "published" as const, commits: [commit] },
	});
	const verdict = (result: Record<string, string | boolean | string[]>) => ({
		outcome: "succeeded" as const,
		metadata: { laneResult: { outcome: "review_verdict", ...result } },
	});

	const steps = (parentId: string, reviewStep: string) =>
		db
			.select()
			.from(workItems)
			.where(eq(workItems.reviewOfWorkItemId, parentId))
			.then((rows) =>
				rows.filter((row) => row.metadata?.reviewStep === reviewStep),
			);
	/** Why this session may not start the Work now; nothing when it may. */
	const refusal = async (workItemId: string, session: Session) => {
		const item = await work(workItemId);
		const answer = await previewWorkAdmission(db, {
			orgId: "org",
			workItemId,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			executorType: "external_agent",
			executorId: "runner",
			executorSessionId: session,
			externalSessionKey: sessions[session].key,
			now: now(),
		});
		return answer.rejection?.reason;
	};

	/** Whether the list a runner starts Work from holds this Work now. */
	const offered = async (workItemId: string, executor = "tedi") => {
		const page = await listWorkItemsPage(db, {
			orgId: "org",
			executorType: "external_agent",
			executor,
			dispatchReadyOnly: true,
			limit: 100,
			now: now(),
		});
		return page.data.some((row) => row.id === workItemId);
	};

	it("only offers independent Checks within the ten-edge admission cap", async () => {
		let parentWorkItemId: string | null = null;
		for (let depth = 0; depth < 9; depth++) {
			const id = crypto.randomUUID();
			await seedTediWork(id, {
				parentWorkItemId,
				disposition: "completed",
			});
			parentWorkItemId = id;
		}
		const boundary = crypto.randomUUID();
		await seedTediWork(boundary, {
			parentWorkItemId,
			disposition: "completed",
		});
		const readiness = (workItemId: string) =>
			deriveWorkItemReadiness(db, {
				orgId: "org",
				workItemId,
				derivedAt: now(),
			});
		for (const [parent, blocked] of [
			[parentWorkItemId, false],
			[boundary, true],
		] as const) {
			const id = crypto.randomUUID();
			await seedTediWork(id, {
				parentWorkItemId: parent,
				reviewPolicy: "check",
				executorId: "any-local",
				metadata: {},
			});
			await run(id, "ben", landed(sha(blocked ? "b" : "a")));
			const checkId = (await work(id)).reviewWorkItemId!;
			expect(await offered(checkId, "any-local")).toBe(!blocked);
			expect(await refusal(checkId, "reviewer")).toBe(
				blocked ? "Lane ancestry exceeds the admission depth cap" : undefined,
			);
			expect((await readiness(checkId)).ready).toBe(!blocked);
			if (!blocked) continue;
			const expected = {
				state: "evaluation_required",
				ready: false,
				reasons: [
					{
						detail: expect.stringMatching(
							/more than 10 parent links.*independent verification.*Approval/,
						),
					},
				],
			};
			expect(await readiness(checkId)).toMatchObject(expected);
			expect((await readiness(id)).reasons[0]?.detail).toContain(
				`Check ${checkId}: This Check is more than 10 parent links deep`,
			);
			const { data } = await listWorkItemReadinessProjection(db, {
				orgId: "org",
				workItemIds: [checkId],
				observedAt: now(),
			});
			expect(data[0]?.readiness).toMatchObject(expected);
			expect(await offered(checkId, "any-local")).toBe(false);
			const pendingApproval = await changePendingWorkReviewPolicy(
				db,
				await work(id),
				"approval",
				{ type: "user", id: "owner" },
				now(),
			);
			expect(pendingApproval).toMatchObject({
				disposition: "accepted",
				reviewPolicy: "approval",
				reviewerId: "owner",
			});
			expect((await work(checkId)).parentWorkItemId).toBe(id);
		}
	});

	it("holds the Work for one review, returns its findings, then continues after publication", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id, { riskLevel: "medium" });
		const first = await run(id, "ada", needsReview(sha("a")));
		// The same settlement sent again after a runner restart.
		await settleWorkItemAttempt(db, first.params).catch(() => undefined);
		const [review, ...others] = await steps(id, "publish");
		expect(others).toEqual([]);
		expect(review).toMatchObject({
			disposition: "accepted",
			executorId: "any-local",
			reviewPolicy: "none",
			metadata: {
				reviewExcludedTedis: ["ada"],
				runnerCapabilities: ["machine:Studio"],
				laneDispatch: { repository: "https://example.test/app" },
			},
		});
		expect(review!.description).toContain(sha("a"));
		expect(
			await db
				.select({ type: workItemRelations.relationType })
				.from(workItemRelations)
				.where(
					and(
						eq(workItemRelations.fromWorkItemId, review!.id),
						eq(workItemRelations.toWorkItemId, id),
					),
				),
		).toEqual([{ type: "blocks" }]);
		expect(await refusal(id, "ada")).toContain(`Work ${review!.id}`);
		expect(await offered(id)).toBe(false);
		// The runner tells by this that the cancelled run is no final result.
		expect(first.attempt).toMatchObject({
			outcome: "cancelled",
			metadata: { tediCommit: { state: "needs_review" } },
		});
		const { version } = await work(id);
		for (const tedi of ["ada", "ben"] as const)
			expect(await refusal(review!.id, tedi)).toContain("cannot publish");
		expect(await refusal(review!.id, "reviewer")).toBeUndefined();

		// A run that neither published nor named a fault is no result.
		const empty = await run(
			review!.id,
			"reviewer",
			verdict({ verdict: "pass" }),
		);
		expect(empty.attempt.outcome).toBe("failed");
		expect(empty.workItem.disposition).toBe("accepted");

		// Long enough that the fix it suggests came after the old cuts.
		const finding = `Anyone can sign in. ${"How to see it. ".repeat(200)}Fix: check the session.`;
		const sentBack = await run(
			review!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: [finding, finding, finding] }),
		);
		expect(sentBack.workItem.disposition).toBe("completed");
		const back = await work(id);
		expect(back.disposition).toBe("accepted");
		const { reason } = back.metadata!.handInFeedback as { reason: string };
		expect(reason.split(finding)).toHaveLength(4);
		expect(reason).toContain(sha("a"));
		expect(await refusal(id, "ada")).toBeUndefined();
		expect(await refusal(id, "ben")).toContain("the tedi that wrote");
		expect(back.version).toBe(version);
		expect(await offered(id)).toBe(true);

		await run(id, "ada", needsReview(sha("b")));
		expect(await offered(id)).toBe(false);
		const reviews = await steps(id, "publish");
		expect(reviews).toHaveLength(2);
		const [second] = reviews.filter((row) => row.disposition === "accepted");
		expect(second!.description).toContain(sha("b"));
		await run(second!.id, "reviewer", landed(sha("c")));
		const ready = await work(id);
		expect(ready.metadata).toMatchObject({
			publishReview: { result: "published", commits: [sha("c")] },
		});
		expect(ready.metadata).not.toHaveProperty("handInFeedback");
		expect(await refusal(id, "ada")).toBeUndefined();
		expect(ready.version).toBe(version);
		expect(await offered(id)).toBe(true);
		// Reviewed before publication, so nothing asks for a second look.
		const done = await run(id, "ada", landed(sha("c")));
		expect(done.workItem.disposition).toBe("completed");
	});

	it("checks an unreviewed change afterwards and gives a fault back to its tedi", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		const { workItem } = await run(id, "ada", published(sha("d")));
		expect(workItem).toMatchObject({
			disposition: "accepted",
			reviewPolicy: "check",
		});
		const [check] = await steps(id, "check");
		expect(check!.description).toContain("Nobody reviewed this change");
		// The Work has no project, so the Check lands where a runner takes it.
		const [inbox] = await db
			.select({ id: projects.id })
			.from(projects)
			.where(eq(projects.key, "INBOX"));
		expect(check!.projectId).toBe(inbox!.id);
		expect(check!.description).toContain(sha("d"));
		expect(await refusal(check!.id, "ada")).toContain("cannot review it");
		expect(await refusal(check!.id, "reviewer")).toBeUndefined();
		// A late Check stays owed, unlike a Check that only policy asked for.
		await settleLapsedChecks(db, "org", at(60 * 24 * 90));
		expect((await work(id)).disposition).toBe("accepted");

		const longFault = `The demo never starts again after a rename. ${"Steps to see it. ".repeat(200)}Test: rename, then start.`;
		await run(
			check!.id,
			"reviewer",
			verdict({
				verdict: "fail",
				findings: [
					longFault,
					`${longFault} Also after a move.`,
					`${longFault} Also twice.`,
					`${longFault} Also offline.`,
				],
				urgent: true,
			}),
		);
		const [fix] = await steps(id, "fix");
		expect(fix).toMatchObject({
			priority: "urgent",
			executorId: "tedi",
			metadata: {
				onlyExecutor: true,
				onlyTedis: ["ada"],
				laneDispatch: { repository: "https://example.test/app" },
			},
		});
		// The Fix brief holds every finding whole, past the old 10,000 total.
		expect(fix!.description).toContain(`${longFault} Also offline.`);
		expect(await refusal(fix!.id, "ada")).toBeUndefined();
		expect(await refusal(fix!.id, "ben")).toContain("the tedi that wrote");

		await run(fix!.id, "ada", published(sha("e")));
		expect((await work(id)).disposition).toBe("accepted");
		const [again] = (await steps(id, "check")).filter(
			(row) => row.disposition === "accepted",
		);
		await run(
			again!.id,
			"reviewer",
			verdict({ verdict: "pass", evidence: "Renamed it and started twice." }),
		);
		expect(await work(id)).toMatchObject({
			disposition: "completed",
			metadata: {
				publishedWithoutReview: { commits: [sha("d"), sha("e")] },
			},
		});
	});

	it("checks a change whose run failed after publishing it, without a later hand-in", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", failed(sha("1")));
		const [check] = await steps(id, "check");
		expect(check!.description).toContain(sha("1"));
		expect(check!.metadata).toMatchObject({
			reviewVersion: `commits ${sha("1")}`,
			reviewExcludedTedis: ["ada"],
		});
		expect(await refusal(check!.id, "ada")).toContain("cannot review it");
		expect(await refusal(check!.id, "reviewer")).toBeUndefined();
		// The Work itself is not held back, and its next run reports it again.
		expect(await refusal(id, "ada")).toBeUndefined();
		await run(id, "ada", failed(sha("1")));
		expect(await steps(id, "check")).toHaveLength(1);

		// Not live yet is no verdict: this Check stays and runs again.
		await run(
			check!.id,
			"reviewer",
			verdict({ verdict: "cannot_judge", missing: "The deploy" }),
		);
		expect(await work(check!.id)).toMatchObject({
			disposition: "accepted",
			metadata: { runBlock: { missing: "The deploy" } },
		});
		// Someone closes the Work without its Check; a fault still opens a Fix.
		await db
			.update(workItems)
			.set({
				disposition: "completed",
				metadata: { ...(await work(id)).metadata, reviewCompletionId: "x" },
			})
			.where(eq(workItems.id, id));
		await run(
			check!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."], urgent: true }),
		);
		expect((await work(check!.id)).disposition).toBe("completed");
		const fixes = (
			await db
				.select()
				.from(workItems)
				.where(eq(workItems.parentWorkItemId, id))
		).filter((row) => row.metadata?.reviewStep === "fix");
		expect(fixes).toMatchObject([
			{
				disposition: "accepted",
				priority: "urgent",
				metadata: { onlyTedis: ["ada"] },
			},
		]);
		expect(fixes[0]!.description).toContain("It loses data.");
	});

	it("hands in to the Check a failed run already opened", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", { ...published(sha("f")), outcome: "failed" });
		const [check] = await steps(id, "check");
		const { workItem } = await run(id, "ada", landed(sha("f")));
		expect(workItem).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: check!.id,
		});
		expect(await steps(id, "check")).toHaveLength(1);

		await run(
			check!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It is slow."] }),
		);
		const [fix, ...others] = await steps(id, "fix");
		expect(others).toEqual([]);
		// The Fix also fails after publishing, then hands the same commit in.
		await run(fix!.id, "ada", { ...published(sha("e")), outcome: "failed" });
		const open = (await steps(id, "check")).filter(
			(row) => row.disposition === "accepted",
		);
		expect(open).toMatchObject([
			{ metadata: { reviewVersion: `commits ${sha("e")}` } },
		]);
		await run(fix!.id, "ada", landed(sha("e")));
		expect((await work(id)).reviewWorkItemId).toBe(open[0]!.id);
		expect(await steps(id, "check")).toHaveLength(2);
		await run(open[0]!.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
	});

	it("gives a later commit its own Check while the first is still open", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", { ...published(sha("1")), outcome: "failed" });
		const [first] = await steps(id, "check");
		const { workItem } = await run(id, "ada", published(sha("2")));
		expect(await steps(id, "check")).toHaveLength(2);
		expect(workItem.reviewWorkItemId).not.toBe(first!.id);
		const second = await work(workItem.reviewWorkItemId!);
		expect(second.description).toContain(sha("2"));
		await run(first!.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("accepted");
		await run(second.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
	});

	it.each([
		["the older Check passes first", 0],
		["the newer Check passes first", 1],
	] as const)(
		"closes a hand-in of two published commits only once both are checked: %s",
		async (_, firstToPass) => {
			const id = crypto.randomUUID();
			await seedTediWork(id);
			for (const commit of [sha("1"), sha("2")])
				await run(id, "ada", { ...published(commit), outcome: "failed" });
			const { workItem } = await run(id, "ada", landed(sha("1"), sha("2")));
			expect(workItem.disposition).toBe("accepted");
			const checks = (await steps(id, "check")).sort((a, b) =>
				a.createdAt.localeCompare(b.createdAt),
			);
			expect(checks.map((row) => row.metadata?.reviewVersion)).toEqual([
				`commits ${sha("1")}`,
				`commits ${sha("2")}`,
			]);
			const first = checks[firstToPass]!;
			const second = checks[1 - firstToPass]!;
			await run(first.id, "reviewer", verdict({ verdict: "pass" }));
			expect(await work(id)).toMatchObject({
				disposition: "accepted",
				reviewWorkItemId: second.id,
			});
			await run(second.id, "reviewer", verdict({ verdict: "pass" }));
			expect((await work(id)).disposition).toBe("completed");
			expect(await steps(id, "check")).toHaveLength(2);
		},
	);

	it("keeps the Work open for the fault in one of its commits", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", { ...published(sha("1")), outcome: "failed" });
		const [first] = await steps(id, "check");
		const { workItem } = await run(id, "ada", {
			...landed(sha("1"), sha("2")),
			tediCommit: { state: "published", commits: [sha("2")] },
		});
		// The first commit has its Check, so this one covers the second only.
		const second = await work(workItem.reviewWorkItemId!);
		expect(second.metadata).toMatchObject({
			reviewVersion: `commits ${sha("2")}`,
		});
		expect(second.description).toContain(`The runner pushed ${sha("2")},`);
		await run(
			first!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."] }),
		);
		const [fix, ...others] = await steps(id, "fix");
		expect(others).toEqual([]);
		expect(await refusal(fix!.id, "ada")).toBeUndefined();
		await run(second.id, "reviewer", verdict({ verdict: "pass" }));
		expect(await work(id)).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: fix!.id,
		});
		// The hourly sweep leaves the Fix and its Work open.
		await settleLapsedChecks(db, "org", at(60 * 24 * 90));
		expect((await work(fix!.id)).disposition).toBe("accepted");

		await run(fix!.id, "ada", published(sha("3")));
		const [again] = (await steps(id, "check")).filter(
			(row) => row.disposition === "accepted",
		);
		expect(again!.description).toContain("It loses data.");
		expect(again!.description).toContain(`The runner pushed ${sha("3")},`);
		await run(again!.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
	});

	it("checks a Fix that lands before its Work is handed in", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", { ...published(sha("1")), outcome: "failed" });
		const [first] = await steps(id, "check");
		await run(
			first!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."] }),
		);
		const [fix] = await steps(id, "fix");
		// The tedi says there is nothing to repair; a Check still judges that.
		await run(fix!.id, "ada", landed(sha("1")));
		expect((await work(fix!.id)).disposition).toBe("completed");
		const [again, ...others] = (await steps(id, "check")).filter(
			(row) => row.disposition === "accepted",
		);
		expect(others).toEqual([]);
		expect(again!.description).toContain("It loses data.");
		const { workItem } = await run(id, "ada", landed(sha("1")));
		expect(workItem).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: again!.id,
		});
		await run(again!.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
	});

	const failed = (commit: string) => ({
		...published(commit),
		outcome: "failed" as const,
	});
	const openChecks = async (parentId: string) =>
		(await steps(parentId, "check")).filter(
			(row) => row.disposition === "accepted",
		);
	/** Written past every rule, as another program or an old release could. */
	const vanish = (id: string) =>
		db
			.update(workItems)
			.set({ disposition: "cancelled", cancelledAt: now() })
			.where(eq(workItems.id, id));
	const cancel = (workItemId: string) =>
		cancelWorkItem(db, {
			orgId: "org",
			workItemId,
			actor: { type: "user", id: "owner" },
			cancelledAt: now(),
		});
	const sweep = () => settleLapsedChecks(db, "org", at(clock + 60 * 24));

	/** Commits 1 and 2 each have a Check, and the Work waits for one of them. */
	const handedInWithTwoChecks = async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		for (const commit of [sha("1"), sha("2")])
			await run(id, "ada", failed(commit));
		const { workItem } = await run(id, "ada", landed(sha("1"), sha("2")));
		const checks = await openChecks(id);
		const awaited = checks.find((row) => row.id === workItem.reviewWorkItemId)!;
		const sibling = checks.find((row) => row.id !== awaited.id)!;
		return { id, awaited, sibling };
	};

	it("replaces a cancelled Check in the settlement that would close the Work", async () => {
		const { id, awaited, sibling } = await handedInWithTwoChecks();
		await vanish(sibling.id);
		await run(awaited.id, "reviewer", verdict({ verdict: "pass" }));
		const [again, ...others] = await openChecks(id);
		expect(others).toEqual([]);
		expect(await work(id)).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: again!.id,
		});
		expect(again!.metadata).toMatchObject({
			reviewVersion: sibling.metadata!.reviewVersion,
			reviewExcludedTedis: ["ada"],
			reviewExcludedSessionId: "ada",
		});
		expect(await refusal(again!.id, "ada")).toContain("cannot review it");
		expect(await refusal(again!.id, "reviewer")).toBeUndefined();
		await run(again!.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
	});

	it.each(["awaited", "sibling"] as const)(
		"replaces the %s Check at once when someone cancels it",
		async (which) => {
			const checks = await handedInWithTwoChecks();
			const { id } = checks;
			await cancel(checks[which].id);
			expect(await openChecks(id)).toHaveLength(2);
			for (let left = 2; left > 0; left--) {
				const { disposition, reviewWorkItemId } = await work(id);
				expect(disposition).toBe("accepted");
				await run(reviewWorkItemId!, "reviewer", verdict({ verdict: "pass" }));
			}
			expect((await work(id)).disposition).toBe("completed");
			expect(await openChecks(id)).toEqual([]);
		},
	);

	it("replaces the only Check hourly, however the Work and its Check ended", async () => {
		const handedIn = crypto.randomUUID();
		await seedTediWork(handedIn);
		await run(handedIn, "ada", published(sha("1")));
		const unfinished = crypto.randomUUID();
		await seedTediWork(unfinished);
		await run(unfinished, "ada", failed(sha("2")));
		const closed = crypto.randomUUID();
		await seedTediWork(closed);
		await run(closed, "ada", failed(sha("3")));
		await db
			.update(workItems)
			.set({ disposition: "completed" })
			.where(eq(workItems.id, closed));
		const ids = [handedIn, unfinished, closed];
		for (const id of ids) await vanish((await openChecks(id))[0]!.id);
		await completeLandedWork(db, { orgId: "org", now: now() });
		await Promise.all([
			openOwedPublishedChecks(db, { orgId: "org", at: now() }),
			openOwedPublishedChecks(db, { orgId: "org", at: now() }),
		]);
		await sweep();
		for (const id of ids) expect(await openChecks(id)).toHaveLength(1);
		expect(await work(handedIn)).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: (await openChecks(handedIn))[0]!.id,
		});
		// A fault in closed Work opens one Fix, and nothing asks for more.
		await run(
			(await openChecks(closed))[0]!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."] }),
		);
		await sweep();
		expect(
			await db
				.select({ step: workItems.title })
				.from(workItems)
				.where(
					and(
						eq(workItems.parentWorkItemId, closed),
						eq(workItems.disposition, "accepted"),
					),
				),
		).toEqual([{ step: `Fix: Change ${closed}` }]);
	});

	it.each(["cancel", "vanish", "complete without verdict"] as const)(
		"replaces an ordinary Check that high-risk Work waits for (%s)",
		async (how) => {
			const handIn = async (riskLevel: "high" | "low") => {
				const id = crypto.randomUUID();
				await seedTediWork(id, {
					riskLevel,
					reviewPolicy: "check",
					executorId: "any-local",
					metadata: {},
				});
				await run(id, "ben", landed(sha("7")));
				const [check] = await openChecks(id);
				expect(check!.metadata?.coversPublished).toBeUndefined();
				if (how === "complete without verdict")
					await db
						.update(workItems)
						.set({ disposition: "completed", completedAt: now() })
						.where(eq(workItems.id, check!.id));
				else await (how === "cancel" ? cancel : vanish)(check!.id);
				return { id, check: check! };
			};
			const high = await handIn("high");
			const low = await handIn("low");
			await openOwedPublishedChecks(db, { orgId: "org", at: now() });
			await openOwedPublishedChecks(db, { orgId: "org", at: now() });
			const [again, ...others] = await openChecks(high.id);
			expect(others).toEqual([]);
			expect((await work(high.id)).reviewWorkItemId).toBe(again!.id);
			expect(again!.metadata).toMatchObject({
				reviewVersion: high.check.metadata!.reviewVersion,
				reviewExcludedSessionId: high.check.metadata!.reviewExcludedSessionId,
			});
			expect(await openChecks(low.id)).toEqual([]);
			await run(again!.id, "reviewer", verdict({ verdict: "pass" }));
			expect((await work(high.id)).disposition).toBe("completed");
		},
	);

	it.each(["cancel", "sweep"] as const)(
		"shows a scheduled Fix and returns the hand-in to its owner if the Fix ends (%s)",
		async (how) => {
			const id = crypto.randomUUID();
			await seedTediWork(id, {
				riskLevel: how === "cancel" ? "low" : "high",
				reviewPolicy: "check",
				executorId: "any-local",
				metadata: {},
			});
			await run(id, "ben", landed(sha("7")));
			await run(
				(await openChecks(id))[0]!.id,
				"reviewer",
				verdict({ verdict: "fail", findings: ["It loses data."] }),
			);
			const [fix] = await steps(id, "fix");
			const startAt = at(clock + 60 * 48);
			await db
				.update(workItems)
				.set({ startAt })
				.where(eq(workItems.id, fix!.id));
			const readinessAt = (derivedAt: string) =>
				deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: id,
					derivedAt,
				});
			const observedAt = now();
			const scheduled = {
				state: "not_before",
				ready: false,
				reasons: [
					{
						code: "not_before",
						detail: `Its Fix is scheduled to start at ${startAt}.`,
					},
				],
			};
			expect(await readinessAt(observedAt)).toMatchObject(scheduled);
			const { data } = await listWorkItemReadinessProjection(db, {
				orgId: "org",
				workItemIds: [id],
				observedAt,
			});
			expect(data[0]?.readiness).toMatchObject(scheduled);
			expect((await readinessAt(startAt)).reasons[0]?.detail).toContain(
				`Waiting for Fix ${fix!.id}`,
			);
			await sweep();
			expect((await work(id)).reviewWorkItemId).toBe(fix!.id);

			if (how === "cancel") await cancel(fix!.id);
			else {
				await vanish(fix!.id);
				await sweep();
			}
			const handedBack = await work(id);
			expect(handedBack).toMatchObject({
				disposition: "accepted",
				reviewWorkItemId: null,
				reviewDueAt: null,
			});
			const wait = (await readinessAt(now())).reasons[0]?.detail;
			expect(wait).toContain(
				"Its Fix was cancelled without an answer. The accountable owner",
			);
			expect(wait).not.toContain(fix!.id);
			await sweep();
			expect((await work(id)).version).toBe(handedBack.version);
			const notes = await listRecentWorkItemComments(db, {
				orgId: "org",
				workItemId: id,
				limit: 20,
			});
			expect(
				notes.filter(({ body }) => body.startsWith("Its Fix was cancelled")),
			).toHaveLength(1);
			const rechecked = await decideEscalatedWorkReview(
				db,
				handedBack,
				"owner",
				{
					action: "recheck",
					reason: "Check the latest delivery.",
				},
				now(),
			);
			expect(rechecked.reviewWorkItemId).toBe((await openChecks(id))[0]!.id);
			expect(rechecked.metadata?.reviewOwnerWaitReason).toBeNull();
		},
	);

	it("keeps the Work open for a fault whose Fix was cancelled", async () => {
		const { id, awaited, sibling } = await handedInWithTwoChecks();
		await run(
			sibling.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."] }),
		);
		const [fix] = await steps(id, "fix");
		await vanish(fix!.id);
		await run(awaited.id, "reviewer", verdict({ verdict: "pass" }));
		const [again] = await openChecks(id);
		expect(await work(id)).toMatchObject({
			disposition: "accepted",
			reviewWorkItemId: again!.id,
		});
		expect(again!.description).toContain("It loses data.");
	});

	it("counts the answer of a Fix for the commit its fault is in", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await run(id, "ada", published(sha("1")));
		await run(
			(await openChecks(id))[0]!.id,
			"reviewer",
			verdict({ verdict: "fail", findings: ["It loses data."] }),
		);
		const [fix] = await steps(id, "fix");
		await run(fix!.id, "ada", failed(sha("2")));
		await run(
			(await openChecks(id))[0]!.id,
			"reviewer",
			verdict({ verdict: "pass" }),
		);
		expect((await work(id)).disposition).toBe("accepted");
		// Its Check already passed, so handing the Fix in asks for no other.
		await run(fix!.id, "ada", landed(sha("2")));
		expect((await work(id)).disposition).toBe("completed");
		expect(await steps(id, "check")).toHaveLength(2);
	});

	it("accepts a person's note in place of a verdict", async () => {
		const { id, awaited, sibling } = await handedInWithTwoChecks();
		await completeCheckedWork(
			db,
			await work(sibling.id),
			"owner",
			"I tried it myself.",
			now(),
		);
		expect((await work(id)).disposition).toBe("accepted");
		await run(awaited.id, "reviewer", verdict({ verdict: "pass" }));
		expect((await work(id)).disposition).toBe("completed");
		expect(await openChecks(id)).toEqual([]);
	});

	it("takes these reports only from a tedi's own run", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id);
		await expect(
			run(id, "reviewer", needsReview(sha("a"))),
		).rejects.toMatchObject({ code: "NOT_READY" });
		expect(await steps(id, "publish")).toEqual([]);
	});

	it("closes a hand-made review once its result is accepted", async () => {
		const id = crypto.randomUUID();
		const reviewId = crypto.randomUUID();
		const requestId = crypto.randomUUID();
		await seedTediWork(id);
		await seedTediWork(reviewId, {
			title: "Review and publish the change",
			executorId: "any-local",
			metadata: {
				runBlock: {
					kind: "done",
					evidence: "The search box loses its text.",
					version: 1,
					interactionId: requestId,
					startedAt: at(0),
				},
			},
		});
		await db.insert(workItemRelations).values({
			id: crypto.randomUUID(),
			orgId: "org",
			fromWorkItemId: reviewId,
			toWorkItemId: id,
			relationType: "blocks",
			createdAt: at(0),
		});
		await db.insert(workInteractions).values({
			id: requestId,
			orgId: "org",
			workItemId: reviewId,
			kind: "handoff",
			subject: "Review a Work blocker",
			prompt: "The search box loses its text.",
			creatorType: "system",
			creatorId: "tedix",
			targetType: "user",
			targetId: "owner",
			createdAt: at(0),
			metadata: { source: "work-run-block" },
		});
		expect(await refusal(id, "ada")).toBeDefined();
		await respondToWorkInteraction(db, {
			id: crypto.randomUUID(),
			orgId: "org",
			interactionId: requestId,
			expectedVersion: 1,
			responder: { type: "user", id: "owner" },
			responseKind: "handoff_accepted",
			body: "Accepted.",
			resolvesRequest: true,
			now: now(),
		});
		expect((await work(reviewId)).disposition).toBe("completed");
		expect((await work(id)).metadata).toMatchObject({
			handInFeedback: {
				reason: expect.stringContaining("The search box loses its text."),
			},
		});
		expect(await refusal(id, "ada")).toBeUndefined();
	});

	it("records a commit the cloud publisher put on main, and only from it", async () => {
		const id = crypto.randomUUID();
		await seedTediWork(id, { metadata: {} });
		const attemptId = crypto.randomUUID();
		await fixture.engine.exec("SET session_replication_role = replica");
		await db.insert(workAttempts).values({
			id: attemptId,
			orgId: "org",
			workItemId: id,
			executorType: "tedi",
			executorId: "ada",
			attemptNumber: 1,
			runtimeState: "running",
			startedAt: now(),
			heartbeatAt: at(clock),
			expiresAt: at(clock + 60),
			metadata: {},
		});
		await fixture.engine.exec("SET session_replication_role = origin");
		const params = {
			orgId: "org",
			workItemId: id,
			attemptId,
			executor: { type: "tedi" as const, id: "ada" },
			outcome: "succeeded" as const,
			tediCommit: { state: "published" as const, commits: [sha("c")] },
			settledAt: now(),
		};
		await expect(settleWorkItemAttempt(db, params)).rejects.toThrow(
			"Only a runner",
		);
		const settled = await settleWorkItemAttempt(db, {
			...params,
			cloudPublished: true,
		});
		// A commit no person or second agent read still gets its Check.
		expect(settled.workItem.metadata?.publishedWithoutReview).toBeDefined();
		expect(settled.attempt.outcome).toBe("succeeded");
	});
});
