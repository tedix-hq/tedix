import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { eq } from "drizzle-orm";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { policyPacks } from "@tedix/db/schema/control-plane";
import { kernelRequests } from "@tedix/db/schema/kernel-requests";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workEvents } from "@tedix/db/schema/work-events";
import { workItemComments, workItems } from "@tedix/db/schema/work-items";
import { getKernelRequest } from "@tedix/db/queries/kernel-requests/requests";
import type { BaseContext } from "../rpc/orpc";
import { captureDispatcherWorkAttempts } from "./request-work-attempt-capture";
import { completeVerifiedDispatcherWork } from "./request-work-attempt-completion";
import { reconcileWorkAttemptKernelRequest } from "./request-work-attempt-reconcile";

const ship = vi.hoisted(() => vi.fn());
vi.mock("./request-target-readers", () => ({
	readConfiguredRepositoryDelivery: ship,
}));
const sha = (c: string) => c.repeat(40);
const commit = sha("a");
const shipEvidence = "https://github.com/example/ops/actions/runs/1";
const greenShip = {
	mainSha: commit,
	shipSha: commit,
	liveSha: commit,
	shipStatus: "success",
	surface: "api",
	evidenceRefs: [shipEvidence],
};

afterEach(() => {
	vi.useRealTimers();
});
beforeEach(() => {
	ship.mockReset().mockResolvedValue(greenShip);
});

const org = "org-example";
const observerProject = "project-observer";
const policy: KernelRequestPolicy = {
	version: 1,
	enabled: true,
	nextOwner: "kernel-example",
	retryMs: 1000,
	probeTimeoutMs: 1000,
	maxProbeAttempts: 3,
	runBudgetMs: 5000,
	repositoryTargets: [],
	workAttemptDelivery: {
		observerProjectId: observerProject,
		verifyWindowMs: 3_600_000,
	},
};
const ago = (minutes: number) =>
	new Date(Date.now() - minutes * 60_000).toISOString();

const request = {
	organizationId: org,
	ownerUserId: "agent-example",
	id: "attempt:attempt-one",
};

async function fixture(deployedSha = commit) {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, org, "other-org");
	// Seeds write settled Attempts directly; admission is not under test here.
	await engine.exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);
	await engine.query(
		`INSERT INTO projects (id,org_id,key,name,created_at)
		 VALUES ('project-work',$1,'work','Work',$3),($2,$1,'observer','Observer',$3)`,
		[org, observerProject, ago(120)],
	);
	const context = { db, env: { GIT_SHA: deployedSha } } as BaseContext;
	await db.insert(workItems).values({
		id: "work-one",
		orgId: org,
		projectId: "project-work",
		title: "Fix the example",
		workKind: "coding",
		disposition: "accepted",
		admissionSpecRevision: "test",
		createdAt: ago(120),
	});
	let attemptNumber = 0;
	const attempt = async (
		id = "attempt-one",
		{
			outcome = "succeeded",
			startedMinutesAgo = 30,
			metadata = {},
			workItemId = "work-one",
			organizationId = org,
		}: {
			outcome?: "succeeded" | "failed";
			startedMinutesAgo?: number;
			metadata?: typeof workAttempts.$inferInsert.metadata;
			workItemId?: string;
			organizationId?: string;
		} = {},
	) => {
		await db.insert(workAttempts).values({
			id,
			orgId: organizationId,
			workItemId,
			executorType: "external_agent",
			executorId: "agent-example",
			executorSessionId: "session-example",
			externalSessionKey: "codex:example",
			attemptNumber: ++attemptNumber,
			runtimeState: outcome === "succeeded" ? "finished" : "failed",
			outcome,
			summary: outcome === "failed" ? "exit 1" : "done",
			startedAt: ago(startedMinutesAgo),
			heartbeatAt: ago(startedMinutesAgo - 5),
			expiresAt: ago(startedMinutesAgo - 10),
			finishedAt: ago(startedMinutesAgo - 5),
			metadata: { dispatchVersion: 1, ...metadata },
		});
	};
	const push = (id: string, head: string, minutesAgo: number) =>
		db.insert(workItems).values({
			id,
			orgId: org,
			projectId: observerProject,
			title: `Commit watch ${head.slice(0, 9)}`,
			admissionSpecRevision: "test",
			createdAt: ago(minutesAgo),
			metadata: {
				repositoryObserver: 1,
				event: {
					kind: "push",
					sha: head,
					evidenceUrl: `https://github.com/example/product/actions/runs/${id}`,
				},
			},
		});
	let activePolicy = policy;
	const enable = async (
		projectIds = ["project-work"],
		organizationId: string | null = org,
	) => {
		activePolicy = {
			...policy,
			workAttemptDelivery: {
				...policy.workAttemptDelivery!,
				completion: { projectIds, repositoryTargetId: "product-api" },
			},
			repositoryTargets: [
				{
					id: "product-api",
					repository: "example/product",
					shipRepository: "example/ops",
					workflowId: "ship.yml",
					surface: "api",
					liveManifestUrl: "https://api.example.com/build.json",
					maxAgeMs: 60_000,
				},
			],
		};
		await db.insert(policyPacks).values({
			id: "policy-one",
			organizationId,
			name: "Example timer",
			slug: "example",
			status: "active",
			publishedAt: ago(120),
			definition: { kernelRequestCoordinator: activePolicy },
		});
	};
	const run = async () => {
		await captureDispatcherWorkAttempts(context, org, activePolicy);
		const row = await getKernelRequest(db, request);
		return reconcileWorkAttemptKernelRequest(context, row!, activePolicy);
	};
	const repairs = () =>
		db
			.select()
			.from(workItems)
			.where(eq(workItems.sourceIntentId, "dispatcher-repair:work-one"));
	const work = async () =>
		(await db.select().from(workItems).where(eq(workItems.id, "work-one")))[0];
	return { db, attempt, push, run, repairs, enable, context, work };
}

async function withCommitOnMain(deployedSha = commit, pushedMinutesAgo = 20) {
	const f = await fixture(deployedSha);
	await f.attempt("attempt-one", {
		metadata: { settlement: { mode: "commit", commitShas: [commit] } },
	});
	await f.push("push-a", commit, pushedMinutesAgo);
	return f;
}

describe("dispatcher Work Attempt request source", () => {
	it("filters a canary cohort before the intake limit and preserves tenant scope", async () => {
		const f = await fixture();
		for (let i = 0; i < 21; i++)
			await f.attempt(`ordinary-${i}`, { startedMinutesAgo: 60 });
		await f.db.insert(workItems).values(
			[
				{ id: "work-canary", orgId: org },
				{ id: "foreign-work", orgId: "other-org" },
			].map((work) => ({
				...work,
				title: "Canary",
				admissionSpecRevision: "test",
				createdAt: ago(120),
			})),
		);
		await f.attempt("canary", { workItemId: "work-canary" });
		await f.attempt("other-tenant", {
			workItemId: "foreign-work",
			organizationId: "other-org",
		});
		const scopedPolicy = {
			...policy,
			workAttemptDelivery: {
				...policy.workAttemptDelivery!,
				workItemIds: ["work-canary", "foreign-work"],
			},
		};
		await captureDispatcherWorkAttempts(f.context, org, scopedPolicy);
		expect(
			(await f.db.select().from(kernelRequests)).map((r) => r.sourceId),
		).toEqual(["canary"]);
		expect(
			await captureDispatcherWorkAttempts(f.context, org, scopedPolicy),
		).toBe(0);
	});

	it("drains an existing verified request after opt-in and completes exactly once", async () => {
		const f = await withCommitOnMain();
		expect((await f.run()).nextAction).toBe("ready_to_complete");
		await f.run();
		expect((await f.work())?.disposition).toBe("accepted");
		expect(await f.db.select().from(workItemComments)).toMatchObject([
			{ metadata: { deliveryVerification: { commitShas: [commit] } } },
		]);

		await f.enable();
		expect((await f.run()).snapshot.state).toBe("learned");
		await f.run();
		expect((await f.work())?.disposition).toBe("completed");
		expect(await f.db.select().from(workEvents)).toMatchObject([
			{ eventType: "work.completed" },
		]);
		const notes = (await f.db.select().from(workItemComments)).filter((c) =>
			c.id.endsWith(":completed"),
		);
		expect(notes).toMatchObject([
			{ metadata: { evidenceRefs: expect.arrayContaining([shipEvidence]) } },
		]);
	});

	it.each([
		"other-project",
		"system-default",
		"critical",
		"missing-request",
		"wrong-tenant",
	])("refuses completion authority for %s", async (mode) => {
		const f = await withCommitOnMain();
		await f.run();
		await f.enable(
			mode === "other-project" ? ["another-project"] : ["project-work"],
			mode === "system-default" ? null : org,
		);
		if (mode === "critical")
			await f.db
				.update(workItems)
				.set({
					riskLevel: "critical",
					version: 2,
					admissionSpecRevision: "test-critical",
				})
				.where(eq(workItems.id, "work-one"));
		await completeVerifiedDispatcherWork(f.context, {
			organizationId: mode === "wrong-tenant" ? "other-org" : org,
			workItemId: "work-one",
			requestId: mode === "missing-request" ? "missing" : request.id,
			ownerUserId: request.ownerUserId,
		});
		expect((await f.work())?.disposition).toBe("accepted");
	});

	it.each(["successor", "request", "policy", "policy-definition"])(
		"atomically refuses a %s change during the Ship read",
		async (mode) => {
			const f = await withCommitOnMain();
			await f.run();
			await f.enable();
			ship.mockImplementation(async () => {
				if (mode === "successor")
					await f.attempt("attempt-two", {
						outcome: "failed",
						startedMinutesAgo: 10,
					});
				if (mode === "request")
					await f.db
						.update(kernelRequests)
						.set({ version: 100 })
						.where(eq(kernelRequests.id, request.id));
				if (mode === "policy")
					await f.db
						.update(policyPacks)
						.set({ status: "retired" })
						.where(eq(policyPacks.id, "policy-one"));
				if (mode === "policy-definition")
					await f.db
						.update(policyPacks)
						.set({ definition: {} })
						.where(eq(policyPacks.id, "policy-one"));
				return greenShip;
			});
			await f.run();
			expect(ship).toHaveBeenCalled();
			expect((await f.work())?.disposition).toBe("accepted");
			expect(await f.db.select().from(workEvents)).toHaveLength(0);
			expect(
				(await f.db.select().from(workItemComments)).filter((c) =>
					c.id.endsWith(":completed"),
				),
			).toHaveLength(0);
		},
	);

	it("fails on the first reconcile when a succeeded coding Attempt recorded no commit", async () => {
		const f = await fixture();
		await f.attempt("attempt-one", {
			metadata: { settlement: { mode: "commit", commitShas: [] } },
		});
		expect((await f.run()).snapshot.outcome).toBe("failed");
		expect(await f.repairs()).toHaveLength(1);
	});

	it("waits for Ship then files one repair on timeout", async () => {
		const f = await withCommitOnMain();
		await f.enable();
		ship.mockRejectedValue(new Error("Ship red"));
		expect((await f.run()).snapshot.outcome).toBe("unknown");
		expect(await f.repairs()).toHaveLength(0);
		// Settled Attempts are immutable; let the verify window pass instead.
		vi.setSystemTime(Date.now() + 90 * 60_000);
		expect((await f.run()).snapshot.outcome).toBe("failed");
		await f.run();
		expect(await f.repairs()).toHaveLength(1);
	});

	it("does not infer ancestry from the time of an unrelated later push", async () => {
		const f = await withCommitOnMain(sha("b"));
		await f.push("push-b", sha("b"), 10);
		expect((await f.run()).snapshot.outcome).toBe("unknown");
	});

	it("rejects a commit that was already on main before the Attempt", async () => {
		const f = await withCommitOnMain(commit, 24 * 60);
		await f.enable();
		expect((await f.run()).snapshot.outcome).toBe("failed");
		expect(await f.repairs()).toHaveLength(1);
	});
});
