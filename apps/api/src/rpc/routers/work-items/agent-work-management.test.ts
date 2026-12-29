import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { sql, sql as sqlText } from "drizzle-orm";
import { createProcedure } from "./work-item-create";
import { setParentProcedure } from "./coordination-git";
import {
	addWorkItemComment,
	deleteWorkItemComment,
} from "@tedix/db/queries/work-items/comments";
import { declineProcedure } from "./triage";
import { deleteCommentProcedure } from "./lifecycle-marketing";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { cmsSites } from "@tedix/db/schema-pg/tables/cms";
import { externalAgentPrincipals } from "@tedix/db/schema-pg/tables/external-agents";
import { skillEntries, skillRuns } from "@tedix/db/schema-pg/tables/skills";
import {
	gitCommitAliases,
	workAttempts,
	workEvidence,
	workAdmissions,
} from "@tedix/db/schema-pg/tables/work";
import { describe, expect, it, vi } from "vite-plus/test";
import type { DbClient } from "@tedix/db/client";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
	seedUnchecked,
} from "../../../../test/core-postgres";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import { createWorkItem } from "@tedix/db/queries/work-items/work-item-create";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { completeLandedWork } from "@tedix/db/queries/work-items/production-verification-closeout";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { outputRevisionBodyKey } from "../../../services/os-output-revision-body-store";
import type { BaseContext } from "../../orpc";
import { workItemStewardActor } from "./steward-policy";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import { acceptProcedure } from "./work-item-accept";
import {
	cancelFactoryWorkItemProcedure,
	restoreWithdrawnProposalProcedure,
} from "./work-item-review";
import { completeProcedure } from "./work-item-complete";
import { updateSpecificationProcedure } from "./work-item-update-specification";
import {
	putBudgetEnvelopeProcedure,
	putResourcePoolProcedure,
} from "./work-resource-pools";
import { settleAttemptProcedure } from "./attempt-heartbeat-settle";

const { session } = vi.hoisted(() => ({ session: vi.fn() }));
const native = vi.hoisted(() => ({
	output: vi.fn(),
	revision: vi.fn(),
	gadget: vi.fn(),
	code: vi.fn(),
}));
vi.mock("../../../services/unrouted-model-egress", () => ({
	organizationModelEnv: (env: unknown) => env,
	modelEnvOrganization: () => undefined,
}));
// Production requests run in a core-store scope; the model call reads it.
vi.mock("@tedix/db/core-store/scope", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/scope")>()),
	coreDb: () => ({}),
}));
vi.mock("../../../services/jev-judgment", async () => ({
	executeJevJudgment: (await import("../../../lib/clef-binding.test-fixture"))
		.clefOnTestBinding,
}));
vi.mock("../../../services/workspace-output-storage-reads", () => ({
	getOsOutput: native.output,
	readOutputRevisionRow: native.revision,
}));
vi.mock("@tedix/db/queries/os-workspaces/gadgets", () => ({
	getOsGadget: native.gadget,
}));
vi.mock("../../../services/os-app-runtime-code", () => ({
	loadAppRuntimeRevision: native.code,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/external-agent-identity/mcp-credentials")
		>()),
		resolveAuthorizedExternalAgentMcpSession: session,
	}),
);
// The organization's checks keep Work needing the billing authority for its owner.
vi.mock("@tedix/db/queries/runner-policy", async (original) => {
	const { defaultRunnerChecks } =
		await import("@tedix/api-contract/schemas/runner-policy");
	return {
		...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
		getRunnerChecks: async () => ({
			...defaultRunnerChecks,
			ownerOnly: ["billing"],
		}),
	};
});
const id = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const contract = { version: 1, doneLooksLike: "The fix is on main." };
const codex = { executorReference: { type: "external_agent", id: "codex" } };
const later = () => new Date(Date.now() + 300000).toISOString();
const refuse = (promise: Promise<unknown>, code = "FORBIDDEN") =>
	expect(promise).rejects.toMatchObject({ code });

type Procedure = { "~orpc": { handler?: (options: any) => any } };
function call<P extends Procedure>(
	procedure: P,
	context: BaseContext,
	input: Parameters<NonNullable<P["~orpc"]["handler"]>>[0]["input"],
): ReturnType<NonNullable<P["~orpc"]["handler"]>> {
	return procedure["~orpc"].handler!({
		context,
		input,
		path: [],
		procedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

type Db = DbClient;
const bot = {
	orgId: "org",
	workItemId: id,
	executorType: "external_agent" as const,
	executorId: "bot",
	executorSessionId: "session",
	externalSessionKey: "github-actions:example",
};
function insertAttempt(
	db: Db,
	row: Partial<typeof workAttempts.$inferInsert> & { id: string },
) {
	const now = new Date().toISOString();
	return db
		.insert(workAttempts)
		.values({
			...bot,
			attemptNumber: 1,
			startedAt: now,
			heartbeatAt: now,
			expiresAt: later(),
			...row,
		})
		.returning();
}
async function admitBot(
	db: Db,
	admissionId: string,
	workItemId = id,
	workItemVersion = 1,
) {
	const now = new Date().toISOString();
	const work = await getWorkItemById(db, workItemId);
	await db.insert(workAdmissions).values({
		...bot,
		id: admissionId,
		workItemId,
		workItemVersion,
		admissionSpecRevision: work!.admissionSpecRevision,
		decision: "admitted",
		createdAt: now,
		decidedAt: now,
		expiresAt: later(),
	});
}

async function fixture({
	prefixes = ["repair:"],
	actions = ["specification", "assignment", "cancellation"],
	principalOrg = "org",
	requiredAuthorities = [] as string[],
	status = "active" as "active" | "retired",
} = {}) {
	const core = await migratedCoreFixture();
	const sql = core.engine;
	// Seeds write and tamper with admissions, Attempts and admitted authority
	// directly, including unadmitted and foreign ones, to exercise the
	// application's own checks.
	for (const [trigger, table] of [
		["work_admission_scope_insert_guard", "work_admissions"],
		["work_admission_insert_guard", "work_admissions"],
		["work_admission_immutable_update", "work_admissions"],
		["work_attempt_admission_insert_guard", "work_attempts"],
		["work_attempt_admission_update_guard", "work_attempts"],
	])
		await sql.exec(`DROP TRIGGER ${trigger} ON ${table}`);
	const db = core.db;
	await seedCoreOrganizations(db, "org", "other", "other-org");
	const now = new Date().toISOString();
	await db.insert(externalAgentPrincipals).values({
		id: "bot",
		organizationId: principalOrg,
		key: "repair-bot",
		displayName: "Repair bot",
		status,
		credentialBindingType: "github_actions_oidc",
		credentialBindingId: "repo:example/repo:environment:repair",
		createdByType: "user",
		createdById: "owner",
		createdAt: now,
		updatedAt: now,
		metadata: { workManagement: { sourceIntentPrefixes: prefixes, actions } },
	});
	const item = await createWorkItem(db, {
		id,
		orgId: "org",
		title: "Repair test failure",
		requiredAuthorities,
		sourceIntentId: "repair:example",
		createdAt: now,
	});
	session.mockResolvedValue({
		session: {
			externalSessionKey: "github-actions:example",
			harness: "github-actions",
			creditEligible: false,
		},
	});
	const context = {
		db,
		env: { ENVIRONMENT: "test" },
		organizationId: "org",
		authType: "service-binding",
		headers: new Headers(),
		externalAgentPrincipalId: "bot",
		externalAgentSessionId: "session",
		externalAgentClientRecordId: "client",
	} as BaseContext;
	const update = (input: Record<string, unknown> & { id: string }) =>
		call(updateSpecificationProcedure, context, input);
	const grant = (
		actions: string[],
		scope: object = { scope: "organization" },
	) =>
		sql.query("UPDATE external_agent_principals SET metadata=$1", [
			JSON.stringify({ workManagement: { ...scope, actions } }),
		]);
	const query = async (statement: string) => (await sql.query(statement)).rows;
	// Accepted coding Work with no review, ready for an admitted Attempt.
	const codingWork = (metadata = {}) =>
		sql.query(
			"UPDATE work_items SET disposition='accepted',review_policy='none',work_kind='coding',acceptance_contract=$1,metadata=$2 WHERE id=$3",
			[JSON.stringify(contract), JSON.stringify(metadata), id],
		);
	return { db, core, sql, context, item, update, grant, codingWork, query };
}

describe("coding Work whose outcome asks for no code change", () => {
	// Work 9d1a8c8a, 1e863591 and bb30979e: each was filed as coding, delivered
	// its result without a commit, and waited for a person to close it.
	const cases = [
		[
			"Find out what it takes to offer the Desktop browser on Windows and Linux",
			"Investigate, do not build. Post the findings and file the follow-up Work Items.",
		],
		[
			"Write the SQL for the last three stored connection labels",
			"The exact SQL for these three is posted here. This item writes nothing to production.",
		],
		[
			"Fix: Tedi ladder 2: post one Work comment",
			"Exactly one comment from the tedi's own Attempt is on this Work Item with the requested text and its Attempt ID.",
		],
	] as const;

	async function replay(
		[title, doneLooksLike]: readonly [string, string],
		answer: string,
		probability: number,
	) {
		const { db, sql, context, query } = await fixture({ actions: [] });
		await sql.exec(
			"INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('project','org','P','Project','{}','2026-11-30')",
		);
		const item = await createWorkItem(db, {
			id: projectId,
			orgId: "org",
			projectId: "project",
			title,
			workKind: "coding",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			createdBy: { type: "external_agent", id: "bot", sessionId: "session" },
			createdAt: new Date().toISOString(),
		});
		const AI = {
			run: vi.fn(async () => ({
				model: "clef",
				usage: { input_tokens: 1, output_tokens: 1 },
				answers: {
					delivery: {
						type: "choice",
						choice: answer,
						probabilities: { [answer]: probability },
						confidence: probability,
					},
				},
			})),
		};
		await db.insert(organizationMembers).values({
			id: "membership",
			organizationId: "org",
			userId: "owner",
			email: "owner@example.test",
			role: "owner",
			status: "active",
		});
		await db.run(sqlText.raw(signInIdentities({ owner: "owner-subject" })));
		const accepted = await call(
			acceptProcedure,
			{
				db,
				env: { ...context.env, AI },
				organizationId: "org",
				authType: "user",
				user: { sub: "owner-subject" },
				headers: new Headers(),
			} as unknown as BaseContext,
			{ id: item.id, acceptanceContract: { version: 1, doneLooksLike } },
		);
		return { db, sql, context, query, item, accepted, doneLooksLike };
	}

	it.each(cases)(
		"finishes after one run with its result posted: %s",
		async (title, doneLooksLike) => {
			const { db, context, item, accepted } = await replay(
				[title, doneLooksLike],
				"no_change",
				0.97,
			);
			expect(accepted.workKind).toBe("research");
			await insertAttempt(db, {
				id: "run",
				workItemId: item.id,
				admissionId: "run-admission",
				metadata: { dispatchVersion: accepted.version },
			});
			await admitBot(db, "run-admission", item.id, accepted.version);
			await call(settleAttemptProcedure, context, {
				id: item.id,
				attemptId: "run",
				outcome: "succeeded",
				complete: { expectedWorkItemVersion: accepted.version },
				metadata: {
					dispatchVersion: accepted.version,
					laneResult: {
						outcome: "completed",
						workItemId: item.id,
						workVersion: accepted.version,
						contractVersion: 1,
						outcomeText: doneLooksLike,
					},
				},
			});
			expect((await getWorkItemById(db, item.id))?.disposition).toBe(
				"completed",
			);
		},
	);

	it.each([
		["change", 0.99],
		["unclear", 0.99],
		["no_change", 0.6],
	])("stays coding when the outcome reads %s at %s", async (answer, sure) => {
		const { accepted } = await replay(cases[0], answer, sure);
		expect(accepted.workKind).toBe("coding");
	});

	it("needs proof again once the accepted text changes", async () => {
		const { db, item } = await replay(cases[0], "no_change", 0.97);
		await updateWorkItemSpecification(db, {
			orgId: "org",
			workItemId: item.id,
			actor: { type: "user", id: "owner" },
			doneLooksLike: "The port is built and landed.",
		});
		expect((await getWorkItemById(db, item.id))?.workKind).toBe("coding");
	});
});

describe("filing agent stewardship acceptance", () => {
	async function proposal() {
		const fixtureState = await fixture({ actions: [] });
		const { db, sql } = fixtureState;
		await sql.exec(
			"INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('project','org','P','Project','{}','2026-11-30')",
		);
		const item = await createWorkItem(db, {
			id: projectId,
			orgId: "org",
			projectId: "project",
			title: "Red CI post-deploy",
			workKind: "stewardship",
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			createdBy: { type: "external_agent", id: "bot", sessionId: "session" },
			createdAt: new Date().toISOString(),
		});
		const accept = (extra = {}) =>
			call(acceptProcedure, fixtureState.context, {
				id: item.id,
				acceptanceContract: {
					version: 1,
					doneLooksLike: "Failure investigated and repair Work filed",
				},
				...extra,
			});
		return { ...fixtureState, item, accept };
	}

	it("accepts its own proposal with a default runner and records agent attribution", async () => {
		const { db, query, item, accept } = await proposal();
		expect(await accept()).toMatchObject({
			disposition: "accepted",
			executorType: "external_agent",
			executorId: "any-local",
			dispatchState: "ready",
		});
		const queued = await listWorkItemsPage(db, {
			orgId: "org",
			disposition: "accepted",
			executor: "any-local",
			dispatchReadyOnly: true,
		});
		expect(queued.data.map((work) => work.id)).toEqual([item.id]);
		expect(
			await query(
				"SELECT actor_type,actor_id FROM work_events WHERE event_type='work.accepted'",
			),
		).toEqual([{ actor_type: "external_agent", actor_id: "bot" }]);
	});

	it("does not let an agent attach a website authorization even when it may accept the proposal", async () => {
		const { accept } = await proposal();
		const websiteAuthorization = {
			site: "example",
			sourceCommit: "a".repeat(40),
		};
		await expect(accept({ websiteAuthorization })).rejects.toThrow(
			"signed-in organization owner or admin",
		);
	});

	it("lets the filer select an executor before acceptance and preserves that choice", async () => {
		const { item, update, accept } = await proposal();
		await update({ id: item.id, ...codex });
		expect(await accept()).toMatchObject({
			executorId: "codex",
			dispatchState: "ready",
		});
	});

	it.each([
		"UPDATE work_items SET risk_level='high',admission_spec_revision='reviewed',version=version+1",
		"UPDATE work_items SET work_kind='coding'",
		"UPDATE work_items SET required_authorities='[\"owner\"]',admission_spec_revision='reviewed',version=version+1",
		"UPDATE work_items SET project_id=NULL,admission_spec_revision='reviewed',version=version+1",
		"UPDATE work_items SET accountable_owner_id=NULL",
		"UPDATE work_events SET actor_id='other' WHERE event_type='work.created'",
	])(
		"does not extend acceptance authority beyond routine own proposals: %s",
		async (statement) => {
			const { core, accept } = await proposal();
			// Tamper with stored Work directly; only the acceptance checks are under test.
			await seedUnchecked(core.engine, statement);
			await refuse(accept());
		},
	);
});

describe("verified native artifact completion", () => {
	it.each(["native_sheet_revision", "runtime_app_revision"] as const)(
		"atomically completes %s without a commit and refuses invalid proof",
		async (mode) => {
			const { db, core, context, codingWork, query } = await fixture();
			const sheet = mode === "native_sheet_revision";
			const workspaceId = projectId;
			const artifactId = "33333333-3333-4333-8333-333333333333";
			const revisionId = "44444444-4444-4444-8444-444444444444";
			const evidenceId = "55555555-5555-4555-8555-555555555555";
			const target = { workspaceId, revisionId, revision: 3 };
			const artifact = { [sheet ? "outputId" : "gadgetId"]: artifactId };
			const evidenceUri = `tedix://workspaces/${workspaceId}/${sheet ? "outputs" : "gadgets"}/${artifactId}/revisions/${revisionId}`;
			const proof = { mode, ...target, ...artifact, evidenceId, evidenceUri };
			await codingWork({
				artifactKind: mode,
				[sheet ? "artifactNativeSheet" : "artifactRuntimeApp"]: {
					...target,
					...artifact,
				},
			});
			await admitBot(db, "native-admission");
			await insertAttempt(db, {
				id: "native-attempt",
				admissionId: "native-admission",
			});
			await db.insert(workEvidence).values({
				id: evidenceId,
				orgId: "org",
				workItemId: id,
				attemptId: "native-attempt",
				claimKey: "delivery",
				kind: mode,
				uri: evidenceUri,
				submittedByType: "external_agent",
				submittedById: "bot",
				submittedAt: new Date().toISOString(),
			});
			const output = { status: "active", kind: "sheet" };
			native.output.mockResolvedValue({
				...output,
				currentRevisionId: revisionId,
			});
			// A stored revision carries the pointer and digest of its body bytes.
			const storedRevision = async (body: string) => {
				const contentSha256 = await sha256Hex(body);
				return {
					id: revisionId,
					organizationId: "org",
					outputId: artifactId,
					revision: 3,
					content: body,
					contentSha256,
					contentBytes: new TextEncoder().encode(body).byteLength,
					bodyR2Key: outputRevisionBodyKey("org", contentSha256),
				};
			};
			native.revision.mockResolvedValue(
				await storedRevision(
					JSON.stringify(
						canonicalizeOutputContent({
							kind: "sheet",
							columns: ["Result"],
							rows: [["Verified"]],
						}),
					),
				),
			);
			const gadget = { workspaceId, currentRevisionId: revisionId };
			native.gadget.mockResolvedValue({ ...gadget, status: "active" });
			native.code.mockResolvedValue({
				revision: 3,
				files: {
					"client.tsx": "export default {}",
					"server.ts": "export default {}",
				},
			});
			const settle = (settlement = proof, callContext = context) =>
				call(settleAttemptProcedure, callContext, {
					id,
					attemptId: "native-attempt",
					outcome: "succeeded",
					settlement: WorkAttemptSettlementSchema.parse(settlement),
					complete: { expectedWorkItemVersion: 1 },
				});
			await refuse(settle({ ...proof, revision: 2 }));
			await refuse(settle({ ...proof, evidenceUri: "artifact://unrelated" }));
			await refuse(
				settle(proof, { ...context, organizationId: "other-org" }),
				"NOT_FOUND",
			);
			await expect(
				settle(proof, { ...context, externalAgentSessionId: "other-session" }),
			).rejects.toThrow();
			const reset = `UPDATE work_attempts SET expires_at='${later()}';
				DELETE FROM work_attempts WHERE id='newer';
				UPDATE work_admissions SET work_item_version=1,decision='admitted',rejection_code=NULL,rejection_reason=NULL,rejection_key=NULL;
				UPDATE work_items SET required_authorities='[]',disposition='accepted';
				UPDATE work_evidence SET attempt_id='native-attempt',org_id='org'`;
			for (const mutation of [
				"UPDATE work_attempts SET expires_at='2000-01-01T00:00:00.000Z'",
				"INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,attempt_number,started_at,heartbeat_at,finished_at,runtime_state,outcome) SELECT 'newer',org_id,work_item_id,executor_type,executor_id,executor_session_id,external_session_key,2,started_at,heartbeat_at,heartbeat_at,'failed','failed' FROM work_attempts WHERE id='native-attempt'",
				"UPDATE work_admissions SET work_item_version=2",
				"UPDATE work_admissions SET decision='rejected',rejection_code='denied',rejection_reason='Denied',rejection_key='denied'",
				// Edit the authority in place: only the owner-only list may refuse.
				"UPDATE work_items SET required_authorities='[\"billing\"]'",
				"UPDATE work_items SET disposition='cancelled'",
				"UPDATE work_evidence SET attempt_id='older-attempt'",
				"UPDATE work_evidence SET org_id='other-org'",
			]) {
				await seedUnchecked(core.engine, mutation);
				await expect(settle()).rejects.toThrow();
				await seedUnchecked(core.engine, reset);
			}
			if (sheet) {
				native.output.mockResolvedValueOnce({
					...output,
					currentRevisionId: "newer",
				});
				await refuse(settle());
				native.revision.mockResolvedValueOnce(await storedRevision("not JSON"));
				await expect(settle()).rejects.toMatchObject({
					code: "FORBIDDEN",
					message: "The native sheet revision must contain a valid sheet.",
				});
				native.revision.mockResolvedValueOnce(
					await storedRevision(JSON.stringify({ kind: "sheet" })),
				);
			} else {
				native.gadget.mockResolvedValueOnce({ ...gadget, status: "removed" });
				await refuse(settle());
				native.code.mockResolvedValueOnce({
					revision: 3,
					files: { "client.tsx": "" },
				});
			}
			await refuse(settle());
			expect(await getWorkItemById(db, id)).toMatchObject({
				disposition: "accepted",
				workKind: "coding",
				version: 1,
			});
			expect(await query("SELECT outcome FROM work_attempts")).toEqual([
				{ outcome: null },
			]);
			await expect(settle()).resolves.toMatchObject({
				workItem: { disposition: "completed", workKind: "coding", version: 2 },
				attempt: { outcome: "succeeded", metadata: { settlement: proof } },
			});
			await expect(settle()).resolves.toMatchObject({
				workItem: { disposition: "completed", version: 2 },
			});
			expect(
				await query(
					"SELECT id FROM work_events WHERE event_type='work.completed'",
				),
			).toHaveLength(1);
		},
	);
});

it("completes coding Work on a theme commit only while the organization's own site serves it", async () => {
	const { db, sql, context, codingWork } = await fixture();
	const commit = "a".repeat(40);
	const proof = {
		mode: "cms_theme_commit" as const,
		evidenceId: "55555555-5555-4555-8555-555555555555",
		evidenceUri: `tedix://cms/theme-commits/${commit}/receipts/tac-example`,
	};
	await codingWork();
	await admitBot(db, "theme-admission");
	await insertAttempt(db, {
		id: "theme-attempt",
		admissionId: "theme-admission",
	});
	await db.insert(workEvidence).values({
		id: proof.evidenceId,
		orgId: "org",
		workItemId: id,
		attemptId: "theme-attempt",
		claimKey: "delivery",
		kind: proof.mode,
		uri: proof.evidenceUri,
		submittedByType: "external_agent",
		submittedById: "bot",
		submittedAt: new Date().toISOString(),
	});
	for (const [slug, organizationId] of [
		["acme-site", "org"],
		["foreign-site", "other-org"],
	] as const)
		await db.insert(cmsSites).values({
			id: `${slug}-id`,
			organizationId,
			slug,
			name: slug,
			canonicalUrl: `https://${slug}.example.test`,
			status: "active",
		});
	const committedAt = later();
	const live = { receipt: { commit, committedAt }, activeVersion: 340 };
	const none = { receipt: null, activeVersion: null };
	const settle = (acme: object, foreign: object = none) =>
		call(
			settleAttemptProcedure,
			{
				...context,
				env: {
					...context.env,
					CMS: {
						fetch: async (request: Request) =>
							Response.json(request.url.includes("acme-site") ? acme : foreign),
					},
				},
			} as unknown as BaseContext,
			{
				id,
				attemptId: "theme-attempt",
				outcome: "succeeded",
				settlement: proof,
				complete: { expectedWorkItemVersion: 1 },
			},
		);
	await expect(settle(none, live)).rejects.toThrow("NOT_READY: No commit_");
	await expect(settle({ ...live, activeVersion: null })).rejects.toThrow(
		"is not in the active theme version",
	);
	await expect(
		settle({
			...live,
			receipt: { commit, committedAt: "2020-01-01T00:00:00.000Z" },
		}),
	).rejects.toThrow("before this Work existed");
	expect((await sql.query("SELECT outcome FROM work_attempts")).rows).toEqual([
		{ outcome: null },
	]);
	await expect(settle(live)).resolves.toMatchObject({
		workItem: { disposition: "completed", workKind: "coding" },
		attempt: { outcome: "succeeded", metadata: { settlement: proof } },
	});
});

it("completes coding Work on a customer's live skill revision only with a completed run on it", async () => {
	const { db, query, context, codingWork } = await fixture();
	const skillId = "33333333-3333-4333-8333-333333333333";
	const skillRunId = "44444444-4444-4444-8444-444444444444";
	const proof = {
		mode: "skill_revision" as const,
		skillId,
		skillRevision: 139,
		skillRunId,
		evidenceId: "55555555-5555-4555-8555-555555555555",
		evidenceUri: `tedix://skills/${skillId}/revisions/139/runs/${skillRunId}`,
	};
	await codingWork();
	await query(
		"UPDATE work_items SET accountable_owner_type='user',accountable_owner_id='owner'",
	);
	await admitBot(db, "skill-admission");
	await insertAttempt(db, {
		id: "skill-attempt",
		admissionId: "skill-admission",
		metadata: {
			lane: true,
			dispatchVersion: 1,
			laneResult: {
				workItemId: id,
				workVersion: 1,
				contractVersion: contract.version,
				outcomeText: contract.doneLooksLike,
				outcome: "completed",
			},
		},
	});
	await db.insert(workEvidence).values({
		id: proof.evidenceId,
		orgId: "org",
		workItemId: id,
		attemptId: "skill-attempt",
		claimKey: "delivery",
		kind: proof.mode,
		uri: proof.evidenceUri,
		submittedByType: "external_agent",
		submittedById: "bot",
		submittedAt: new Date().toISOString(),
	});
	await db.insert(organizationMembers).values(
		["org", "other-org"].map((organizationId) => ({
			id: `${organizationId}-owner`,
			organizationId,
			userId: "owner",
			email: "owner@example.test",
			role: "admin" as const,
			status: "active" as const,
			kind: "human" as const,
		})),
	);
	await db.run(sql.raw(signInIdentities({ owner: "owner-subject" })));
	await seedCoreTedi(db, "other-org", "customer-tedi");
	await db.insert(skillEntries).values({
		id: skillId,
		organizationId: "other-org",
		tediId: "customer-tedi",
		slug: "research",
		title: "Research",
		content: "Research",
		lifecycleState: "proven",
		revision: 139,
	});
	await db.insert(skillRuns).values({
		id: skillRunId,
		skillId,
		organizationId: "other-org",
		tediId: "customer-tedi",
		workflowInstanceId: "customer-run",
		runtimeEnvironment: "development",
		skillRevision: 139,
		status: "completed",
		startedAt: later(),
	});
	const settle = () =>
		call(
			settleAttemptProcedure,
			{
				...context,
				env: { ...context.env, ENVIRONMENT: "development" },
			} as BaseContext,
			{
				id,
				attemptId: "skill-attempt",
				outcome: "succeeded",
				settlement: proof,
				complete: { expectedWorkItemVersion: 1 },
			},
		);
	for (const [change, undo, refusal] of [
		[
			"UPDATE skill_runs SET status='failed'",
			"UPDATE skill_runs SET status='completed'",
			"NOT_READY: A completed run on skill revision 139 is required",
		],
		[
			"UPDATE skill_runs SET skill_revision=138",
			"UPDATE skill_runs SET skill_revision=139",
			"NOT_READY: A completed run on skill revision 139 is required",
		],
		[
			"UPDATE skill_entries SET revision=140",
			"UPDATE skill_entries SET revision=139",
			"NOT_READY: Skill revision 139 is not live",
		],
		[
			"UPDATE organization_members SET role='member' WHERE organization_id='other-org'",
			"UPDATE organization_members SET role='admin'",
			"NOT_READY: The skill was not found",
		],
	] as const) {
		await query(change);
		await expect(settle()).rejects.toThrow(refusal);
		await query(undo);
	}
	expect(await query("SELECT outcome FROM work_attempts")).toEqual([
		{ outcome: null },
	]);
	await expect(settle()).resolves.toMatchObject({
		workItem: { disposition: "completed", workKind: "coding" },
		attempt: { outcome: "succeeded", metadata: { settlement: proof } },
	});
});

describe("owner-granted external-agent Work management", () => {
	it.each([
		{ edit: "description", outcome: "succeeded" },
		{ edit: "done-when", outcome: "succeeded" },
		{ edit: "done-when", outcome: "landed_unverified" },
	] as const)(
		"records a $outcome Attempt once after its owner edits the $edit",
		async ({ edit, outcome }) => {
			const { db, context, codingWork, query, sql } = await fixture();
			await codingWork();
			await admitBot(db, "current-admission");
			await insertAttempt(db, {
				id: "current",
				admissionId: "current-admission",
				metadata: { lane: true, dispatchVersion: 1 },
			});
			const revised = await updateWorkItemSpecification(db, {
				orgId: "org",
				workItemId: id,
				actor: { type: "user", id: "owner" },
				riskLevel: "low",
				...(edit === "description"
					? { description: "Added context for the run." }
					: {
							doneLooksLike: "The fix is on main and verified after release.",
						}),
			});
			const laneResult = {
				outcome: outcome === "succeeded" ? "completed" : "landed_unverified",
				workItemId: id,
				workVersion: 1,
				contractVersion: 1,
				outcomeText: contract.doneLooksLike,
			};
			const settlement = { mode: "commit", commitShas: ["a".repeat(40)] };
			await sql.query("UPDATE work_items SET landed_at=$1 WHERE id=$2", [
				new Date(Date.now() - 1_000).toISOString(),
				id,
			]);
			const close = () =>
				call(settleAttemptProcedure, context, {
					id,
					attemptId: "current",
					outcome,
					...(outcome === "succeeded"
						? { complete: { expectedWorkItemVersion: 1 } }
						: {}),
					metadata: { laneResult },
					settlement,
				});
			const first = await close();
			expect(first).toMatchObject({
				attempt: {
					runtimeState: "finished",
					outcome,
					metadata: { dispatchVersion: 1, laneResult, settlement },
				},
				workItem:
					edit === "description"
						? { disposition: "completed", version: revised.version + 1 }
						: {
								disposition: "accepted",
								version: revised.version,
								handedInAt: null,
								completedAt: null,
							},
			});
			expect(await close()).toMatchObject({ attempt: first.attempt });
			expect(
				await query(
					"SELECT id FROM work_events WHERE event_type='attempt.settled'",
				),
			).toHaveLength(1);
			const queued = await listWorkItemsPage(db, {
				orgId: "org",
				disposition: "accepted",
				executor: "any-local",
				dispatchReadyOnly: true,
			});
			expect(queued.data.map((work) => work.id)).toEqual(
				edit === "description" ? [] : [id],
			);
			expect(
				await completeLandedWork(db, {
					orgId: "org",
					workItemId: id,
					now: new Date().toISOString(),
				}),
			).toBe(0);
		},
	);
	it("keeps budget and capacity changes reserved despite an organization management grant", async () => {
		const { context, grant } = await fixture();
		await grant(["specification", "assignment", "cancellation"]);
		await refuse(
			call(putBudgetEnvelopeProcedure, context, {
				scopeType: "work_item",
				scopeId: id,
				limitMicros: 1000,
				reservationMicros: 100,
			}),
		);
		await refuse(
			call(putResourcePoolProcedure, context, {
				resourceKey: "example:capacity",
				allocationMode: "capacity",
				capacity: 10,
			}),
		);
	});

	it("grants org-wide edits without a source and revokes them immediately", async () => {
		const { sql, update, db, context, item, grant, query } = await fixture();
		await sql.exec("UPDATE work_items SET source_intent_id=NULL");
		await grant(["specification", "cancellation"]);
		await update({ id, description: "Org-wide edit" });
		await call(cancelFactoryWorkItemProcedure, context, {
			id,
			reason: "Owner-authorized cleanup",
		});
		expect(await getWorkItemById(db, id)).toMatchObject({
			disposition: "cancelled",
		});
		expect(
			await query(
				"SELECT actor_type,actor_id FROM work_events WHERE event_type='work.cancelled'",
			),
		).toEqual([{ actor_type: "external_agent", actor_id: "bot" }]);
		await sql.exec("UPDATE external_agent_principals SET metadata='{}'");
		await refuse(update({ id, description: "Revoked" }));
		await refuse(workItemStewardActor(context, item, "cancellation"));
	});

	it("limits project grants to that project, including re-filing", async () => {
		const { sql, update, grant } = await fixture();
		await grant(["specification", "cancellation"], {
			scope: "project",
			projectId,
		});
		await refuse(update({ id, description: "Outside project" }));
		await sql.exec(
			"INSERT INTO projects(id,org_id,key,name,created_at) VALUES('22222222-2222-4222-8222-222222222222','org','P','Project','2026-11-30')",
		);
		await sql.query(
			"UPDATE work_items SET project_id=$1, source_intent_id=NULL, admission_spec_revision='reviewed', version=version+1",
			[projectId],
		);
		await update({ id, description: "Inside project" });
		await refuse(
			update({ id, projectId: "33333333-3333-4333-8333-333333333333" }),
		);
	});

	it.each([
		"failed",
		"expired",
		"succeeded",
		"cancelled",
		"aliased",
		"aliased wrong session",
		"other Work",
		"other org",
		"unadmitted",
		"wrong session",
		"missing Attempt",
		"missing settlement",
		"wrong commit",
		"owner-only closeout retry",
	])(
		"checks recovered commit custody and owner-only authorization at settlement and completion: %s",
		async (state) => {
			const ownerOnly = state === "owner-only closeout retry";
			const { db, core, sql, context, codingWork, query } = await fixture({
				requiredAuthorities: ownerOnly ? ["billing"] : [],
			});
			const now = Date.now();
			const sha = "a".repeat(40);
			const aliased = state.startsWith("aliased");
			const settlementSha = aliased ? "c".repeat(40) : sha;
			if (aliased)
				await db.insert(gitCommitAliases).values({
					oldSha: sha,
					newSha: settlementSha,
					repository: "example/repo",
				});
			await codingWork();
			// Foreign Work and organizations are seeded past their parent keys.
			const foreign = state === "other Work" || state === "other org";
			const cancelled = ["cancelled", "other Work", "wrong session"].includes(
				state,
			);
			if (foreign) await sql.exec("SET session_replication_role = replica");
			await insertAttempt(db, {
				id: "original",
				admissionId: state === "unadmitted" ? null : "original-admission",
				workItemId: state === "other Work" ? "other-work" : id,
				orgId: state === "other org" ? "other-org" : "org",
				executorId: "earlier-bot",
				executorSessionId: "earlier-session",
				externalSessionKey: "codex:earlier",
				runtimeState: cancelled ? "cancelled" : "finished",
				outcome:
					state === "failed" || state === "expired"
						? state
						: cancelled
							? "cancelled"
							: "succeeded",
				startedAt: new Date(now - 60000).toISOString(),
				finishedAt: new Date(now - 30000).toISOString(),
			});
			if (foreign) await sql.exec("SET session_replication_role = origin");
			await insertAttempt(db, {
				id: "current",
				admissionId: "current-admission",
				attemptNumber: 2,
				metadata: { dispatchVersion: 1 },
			});
			await admitBot(db, "current-admission");
			const metadata = {
				dispatchVersion: 1,
				laneResult: {
					outcome: "completed",
					workItemId: id,
					workVersion: 1,
					contractVersion: 1,
					outcomeText: contract.doneLooksLike,
				},
				recoveredCommits: [
					{
						commitSha: sha,
						attemptId: state === "missing Attempt" ? "missing" : "original",
						session: state.endsWith("wrong session")
							? "codex:unadmitted"
							: "codex:earlier",
					},
				],
			};
			const commitShas = [
				state === "wrong commit" ? "b".repeat(40) : settlementSha,
			];
			const settle = (expectedWorkItemVersion: number | null = 1) =>
				call(settleAttemptProcedure, context, {
					id,
					attemptId: "current",
					outcome: "succeeded",
					...(expectedWorkItemVersion === null
						? {}
						: { complete: { expectedWorkItemVersion } }),
					metadata,
					...(state === "missing settlement"
						? {}
						: { settlement: { mode: "commit", commitShas } }),
				});
			const complete = (actor = context) =>
				call(completeProcedure, actor, { id });
			const completionEvents = () =>
				query(
					"SELECT event_type FROM work_events WHERE event_type IN ('attempt.settled','work.completed') ORDER BY sequence",
				);
			if (ownerOnly) {
				await expect(settle()).rejects.toMatchObject({
					code: "FORBIDDEN",
					message:
						"The organization's checks keep Work that needs billing for its owner to complete.",
				});
				await expect(settle(null)).resolves.toMatchObject({
					attempt: { outcome: "succeeded" },
					workItem: {
						disposition: "accepted",
						completedAt: null,
						dispatchState: "held",
						handedInAt: null,
					},
				});
				await refuse(complete());
				expect(await completionEvents()).not.toContainEqual({
					event_type: "work.completed",
				});
				await sql.exec(`INSERT INTO organization_members
					(id,organization_id,user_id,email,role,status)
					VALUES('owner-membership','org','owner','owner@example.test','owner','active');
		${signInIdentities({ owner: "owner-subject" })}`);
				await expect(
					complete({
						db,
						organizationId: "org",
						authType: "user",
						user: { sub: "owner-subject", permissions: ["tedis:update"] },
						headers: new Headers(),
					} as BaseContext),
				).resolves.toMatchObject({ disposition: "completed" });
				return;
			}
			if (
				!["failed", "expired", "succeeded", "cancelled", "aliased"].includes(
					state,
				)
			) {
				await refuse(settle());
				// A retained or older server receipt must not bypass the completion check.
				await sql.query(
					"UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at=$1,metadata=$2 WHERE id='current'",
					[new Date(now + 1).toISOString(), JSON.stringify(metadata)],
				);
				await refuse(complete());
				expect(await getWorkItemById(db, id)).toMatchObject({
					disposition: "accepted",
				});
				return;
			}
			await refuse(settle(2), "CONFLICT");
			expect(await getWorkItemById(db, id)).toMatchObject({
				disposition: "accepted",
			});
			if (state === "failed") {
				await sql.exec(`CREATE FUNCTION reject_completion_event_fn() RETURNS trigger
					LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test completion event failure'; END $$;
					CREATE TRIGGER reject_completion_event BEFORE INSERT ON work_events
					FOR EACH ROW WHEN (NEW.event_type = 'work.completed')
					EXECUTE FUNCTION reject_completion_event_fn();`);
				await expect(settle()).rejects.toThrow();
				expect(await getWorkItemById(db, id)).toMatchObject({
					disposition: "accepted",
					version: 1,
				});
				expect(
					await query("SELECT outcome FROM work_attempts WHERE id='current'"),
				).toEqual([{ outcome: null }]);
				await sql.exec("DROP TRIGGER reject_completion_event ON work_events");
			}
			await expect(settle()).resolves.toMatchObject({
				workItem: { disposition: "completed", version: 2 },
				attempt: { outcome: "succeeded", metadata: { closedWorkVersion: 1 } },
				settlement: { mode: "commit", commitShas: [settlementSha] },
			});
			await expect(settle()).resolves.toMatchObject({
				workItem: { disposition: "completed", version: 2 },
			});
			expect(await completionEvents()).toEqual([
				{ event_type: "attempt.settled" },
				{ event_type: "work.completed" },
			]);
		},
	);

	it("refuses malformed recovery receipts before reading aliases", async () => {
		const { db, sql, context } = await fixture();
		const [attempt] = await insertAttempt(db, { id: "current" });
		await sql.exec("DROP TABLE git_commit_aliases CASCADE");
		const row = {
			commitSha: "a".repeat(40),
			attemptId: "original",
			session: "codex:earlier",
		};
		for (const [recoveredCommits, commitShas = [row.commitSha]] of [
			[null],
			[[]],
			[[null]],
			[[[]]],
			[["receipt"]],
			[[{ ...row, commitSha: "a".repeat(39) }]],
			[[{ ...row, commitSha: "g".repeat(40) }]],
			[[{ ...row, attemptId: null }]],
			[[{ ...row, session: null }]],
			[[row, { ...row, session: null }]],
			[[row], []],
		] as [unknown, string[]?][])
			await expect(
				hasRecoveredCommitCustody(context, attempt!, {
					recoveredCommits,
					settlement: { mode: "commit", commitShas },
				}),
			).resolves.toBe(false);
	});

	it("persists assignment and progress inside the granted intent namespace, never completion or a runtime app proof target", async () => {
		const { db, item, update, context } = await fixture();
		const runtimeAppProof = { workspaceId: id, gadgetId: id, revisionId: id };
		await refuse(
			update({
				id,
				expectedWorkItemVersion: 1,
				runtimeAppProof: { ...runtimeAppProof, revision: 1 },
			}),
		);
		await update({
			id,
			...codex,
			description: "Failure confirmed",
			expectedWorkItemVersion: item.version,
		});
		expect(await getWorkItemById(db, id)).toMatchObject({
			description: "Failure confirmed",
			executorType: "external_agent",
			executorId: "codex",
		});
		expect(
			await workItemStewardActor(context, item, "cancellation"),
		).toMatchObject({ type: "external_agent", id: "bot" });
		await refuse(workItemStewardActor(context, item, "completion"));
	});

	it.each([
		{ prefixes: ["other:"] },
		{ prefixes: [""] },
		{ actions: ["cancellation"] },
		{ principalOrg: "other" },
		{ status: "retired" as const },
	])(
		"refuses an absent, malformed, unrelated or inactive grant: %j",
		async (options) => {
			const { update } = await fixture(options);
			await refuse(update({ id, description: "Changed" }));
		},
	);

	it("keeps assignment separate from ordinary edits and cannot lower risk", async () => {
		const { update } = await fixture({ actions: ["specification"] });
		await update({ id, description: "Progress" });
		await refuse(update({ id, ...codex }));
		await refuse(update({ id, riskLevel: "low" }));
	});

	it.each(["queued", "running", "waiting", "retrying"] as const)(
		"preserves %s Attempts and requires a verified session",
		async (runtimeState) => {
			const { db, update } = await fixture();
			await insertAttempt(db, {
				id: "peer",
				executorId: "peer",
				executorSessionId: "peer-session",
				externalSessionKey: "github-actions:peer",
				expiresAt: null,
				runtimeState,
			});
			await refuse(update({ id, description: "Changed" }));
			session.mockResolvedValue(null);
			await refuse(update({ id, description: "Changed" }), "UNAUTHORIZED");
		},
	);
});

describe("creator proposal withdrawal", () => {
	async function proposal(creator = "bot") {
		const f = await fixture({ actions: [] });
		const item = await createWorkItem(f.db, {
			id: projectId,
			orgId: "org",
			title: "Mistaken proposal",
			createdBy: { type: "external_agent", id: creator },
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			createdAt: new Date().toISOString(),
		});
		const cancel = (reason: string | undefined = "Filed by mistake") =>
			call(cancelFactoryWorkItemProcedure, f.context, { id: item.id, reason });
		const comment = (
			authorType: "user" | "external_agent" | "system",
			authorId: string,
		) =>
			addWorkItemComment(f.db, {
				id: crypto.randomUUID(),
				orgId: "org",
				workItemId: item.id,
				authorType,
				authorId,
				body: "Note",
				createdAt: new Date().toISOString(),
				recordActivity: true,
			});
		const eventRows = () =>
			f.sql.query(
				"SELECT event_type,actor_type,actor_id,payload FROM work_events WHERE work_item_id=$1 ORDER BY sequence",
				[item.id],
			);
		return { ...f, item, cancel, comment, eventRows };
	}

	async function ownerContext(f: Awaited<ReturnType<typeof proposal>>) {
		await f.db.insert(organizationMembers).values({
			id: "membership",
			organizationId: "org",
			userId: "owner",
			email: "owner@example.test",
			role: "owner",
			status: "active",
		});
		await f.db.run(sql.raw(signInIdentities({ owner: "owner-subject" })));
		return {
			db: f.db,
			organizationId: "org",
			authType: "user",
			user: { sub: "owner-subject" },
			headers: new Headers(),
		} as BaseContext;
	}

	function serviceBindingTedi(context: BaseContext): BaseContext {
		return {
			...context,
			authType: "service-binding",
			serviceBindingPrincipal: "mcp-edge",
			tediId: "tedi-filer",
			tediScopes: ["mcp:work.read", "mcp:work.write"],
			externalAgentPrincipalId: undefined,
			externalAgentSessionId: undefined,
			externalAgentClientRecordId: undefined,
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Tedi-Id": "tedi-filer",
				"X-Tedix-Org-Id": "org",
				"X-Tedix-Tedi-Scopes": "mcp:work.read mcp:work.write",
			}),
		};
	}

	it.each(["external_agent", "tedi", "service-binding tedi"] as const)(
		"records ordinary %s creation and allows its creator to withdraw",
		async (type) => {
			const f = await proposal();
			await ownerContext(f);
			await seedCoreTedi(f.db, "org", "tedi-filer");
			const context =
				type === "external_agent"
					? f.context
					: type === "service-binding tedi"
						? serviceBindingTedi(f.context)
						: ({
								...f.context,
								authType: "tedi",
								tediId: "tedi-filer",
								externalAgentPrincipalId: undefined,
								externalAgentSessionId: undefined,
								externalAgentClientRecordId: undefined,
							} as BaseContext);
			const input = {
				title: "Mistaken new proposal",
				workKind: "stewardship",
				workClass: "maintenance",
				purposeExceptionExpiresAt: later(),
				accountableOwnerType: "user",
				accountableOwnerId: "owner",
			} as const;
			const item = await call(createProcedure, context, input);
			expect(
				(
					await f.sql.query(
						"SELECT actor_type,actor_id FROM work_events WHERE work_item_id=$1 AND event_type='work.created'",
						[item.id],
					)
				).rows,
			).toEqual([
				{
					actor_type: type === "external_agent" ? "external_agent" : "tedi",
					actor_id: type === "external_agent" ? "bot" : "tedi-filer",
				},
			]);
			expect(
				await call(cancelFactoryWorkItemProcedure, context, {
					id: item.id,
					reason: "Filed by mistake",
				}),
			).toMatchObject({ disposition: "cancelled" });
		},
	);

	it("restores after an owner changes the cancelled proposal parent", async () => {
		const f = await proposal();
		const context = await ownerContext(f);
		await f.cancel();
		await call(setParentProcedure, context, {
			id: f.item.id,
			parentWorkItemId: id,
			expectedWorkItemVersion: 2,
		});
		expect(await getWorkItemById(f.db, f.item.id)).toMatchObject({
			disposition: "cancelled",
			version: 3,
		});
		expect(
			await call(restoreWithdrawnProposalProcedure, context, {
				id: f.item.id,
				expectedWorkItemVersion: 3,
			}),
		).toMatchObject({ disposition: "proposed", version: 4 });
	});

	it.each([
		"tedi owner",
		"service-binding tedi owner",
		"tedi steward",
		"external grant",
	])(
		"marks eligible creator withdrawal through existing %s rights and allows restoration",
		async (right) => {
			const f = await proposal();
			const owner = await ownerContext(f);
			let context = f.context;
			let item = f.item;
			if (right === "external grant") await f.grant(["cancellation"]);
			else {
				await seedCoreTedi(f.db, "org", "tedi-filer");
				context = {
					...f.context,
					authType: "tedi",
					tediId: "tedi-filer",
					externalAgentPrincipalId: undefined,
					externalAgentSessionId: undefined,
					externalAgentClientRecordId: undefined,
				} as BaseContext;
				if (right === "service-binding tedi owner")
					context = serviceBindingTedi(f.context);
				const input = {
					title: "Tedi proposal",
					accountableOwnerType: "tedi",
					accountableOwnerId: "tedi-filer",
					workKind: "stewardship",
					workClass: "maintenance",
					purposeExceptionExpiresAt: later(),
					...(right === "tedi steward"
						? {
								accountableOwnerType: "user",
								accountableOwnerId: "owner",
								stewardType: "tedi",
								stewardId: "tedi-filer",
							}
						: {}),
				} as const;
				item = await call(createProcedure, context, input);
				if (right === "tedi owner" || right === "service-binding tedi owner")
					expect(item).toMatchObject({
						accountableOwnerType: "tedi",
						accountableOwnerId: "tedi-filer",
					});
			}
			await call(cancelFactoryWorkItemProcedure, context, {
				id: item.id,
				reason: "Mistake",
			});
			expect(
				(
					await f.sql.query(
						"SELECT payload FROM work_events WHERE work_item_id=$1 AND event_type='work.cancelled'",
						[item.id],
					)
				).rows,
			).toEqual([
				expect.objectContaining({
					payload: expect.objectContaining({ withdrawnByCreator: true }),
				}),
			]);
			expect(
				await call(restoreWithdrawnProposalProcedure, owner, {
					id: item.id,
					expectedWorkItemVersion: 2,
				}),
			).toMatchObject({ disposition: "proposed" });
		},
	);

	it.each(["tedi", "external_agent"] as const)(
		"ordinary %s filings follow the existing routine filer acceptance and editing boundary",
		async (type) => {
			const f = await proposal();
			const owner = await ownerContext(f);
			await seedCoreTedi(f.db, "org", "tedi-filer");
			await f.sql.exec(
				`INSERT INTO projects(id,org_id,key,name,metadata,created_at) VALUES('${projectId}','org','P','Project','{}','2026-12-27')`,
			);
			const context =
				type === "tedi" ? serviceBindingTedi(f.context) : f.context;
			context.tediScopes = ["mcp:work.write"];
			context.headers.set("X-Tedix-Tedi-Scopes", "mcp:work.write");
			for (const kind of ["routine", "high risk", "coding"] as const) {
				const input = {
					title: `Ordinary ${kind} filing`,
					projectId,
					workKind: kind === "coding" ? "coding" : "stewardship",
					workClass: "maintenance",
					purposeExceptionExpiresAt: later(),
					accountableOwnerType: "user",
					accountableOwnerId: "owner",
				} as const;
				const item = await call(createProcedure, context, input);
				// Risk is owner-held: reproduce a human raising this agent's filing.
				if (kind === "high risk")
					await call(updateSpecificationProcedure, owner, {
						id: item.id,
						riskLevel: "high",
					});
				const edit = () =>
					call(updateSpecificationProcedure, context, {
						id: item.id,
						description: "Clarified by its filer",
					});
				const accept = () =>
					call(acceptProcedure, context, {
						id: item.id,
						acceptanceContract: contract,
					});
				if (kind === "routine") {
					expect(await edit()).toMatchObject({
						description: "Clarified by its filer",
					});
					expect(await accept()).toMatchObject({
						disposition: "accepted",
						executorType: "external_agent",
						executorId: "any-local",
						dispatchState: "ready",
					});
				} else {
					await refuse(edit());
					await expect(accept()).rejects.toMatchObject({
						code: "FORBIDDEN",
						message: expect.stringContaining("work:accept scope"),
					});
				}
			}
		},
	);

	it.each(["", undefined, "comment"])(
		"keeps granted cancellation without a withdrawal mark for %s",
		async (reason) => {
			const f = await proposal();
			const owner = await ownerContext(f);
			await f.grant(["cancellation"]);
			if (reason === "comment") await f.comment("user", "owner");
			await call(cancelFactoryWorkItemProcedure, f.context, {
				id: f.item.id,
				reason,
			});
			const event = (await f.eventRows()).rows.at(-1);
			expect(event?.payload).not.toHaveProperty("withdrawnByCreator");
			expect(event?.payload.reason).toBe(reason ?? null);
			await expect(
				call(restoreWithdrawnProposalProcedure, owner, {
					id: f.item.id,
					expectedWorkItemVersion: 2,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
		},
	);

	it("does not restore an ordinary cancellation following a restored withdrawal", async () => {
		const f = await proposal();
		const context = await ownerContext(f);
		await f.cancel();
		await call(restoreWithdrawnProposalProcedure, context, {
			id: f.item.id,
			expectedWorkItemVersion: 2,
		});
		await call(cancelFactoryWorkItemProcedure, context, {
			id: f.item.id,
			reason: "Owner decision",
		});
		await expect(
			call(restoreWithdrawnProposalProcedure, context, {
				id: f.item.id,
				expectedWorkItemVersion: 4,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it.each(["external_agent", "tedi"] as const)(
		"keeps the next step when refusing %s cancellation of someone elses accepted Work",
		async (type) => {
			const f = await proposal("other");
			await f.sql.query(
				"UPDATE work_items SET disposition='accepted' WHERE id=$1",
				[f.item.id],
			);
			await seedCoreTedi(f.db, "org", "tedi-filer");
			const context =
				type === "external_agent"
					? f.context
					: ({
							...f.context,
							authType: "tedi",
							tediId: "tedi-filer",
							externalAgentPrincipalId: undefined,
							externalAgentSessionId: undefined,
							externalAgentClientRecordId: undefined,
						} as BaseContext);
			const result = call(cancelFactoryWorkItemProcedure, context, {
				id: f.item.id,
				reason: "Mistake",
			});
			await expect(result).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining(
					"Ask them in a comment with add_work_item_comment and say why",
				),
			});
			await expect(result).rejects.toMatchObject({
				message: expect.stringContaining("take back your own untouched"),
			});
			if (type === "tedi")
				await expect(result).rejects.toMatchObject({
					message: expect.stringContaining("after seven days without a change"),
				});
		},
	);

	it("deletes a runner's own comment and refuses another author's comment", async () => {
		const f = await proposal();
		const other = await f.comment("user", "owner");
		const own = await f.comment("external_agent", "bot");
		const remove = (commentId: string) =>
			call(deleteCommentProcedure, f.context, { id: f.item.id, commentId });
		await expect(remove(other.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(remove(own.id)).resolves.toEqual({ deleted: true });
		await expect(remove(own.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("withdraws the creator's proposal with its own comments and system notes, preserving who, when and why", async () => {
		const f = await proposal();
		const ownComment = await f.comment("external_agent", "bot");
		await deleteWorkItemComment(f.db, {
			orgId: "org",
			workItemId: f.item.id,
			commentId: ownComment.id,
			authorType: "external_agent",
			authorId: "bot",
		});
		await f.comment("external_agent", "bot");
		await f.comment("system", "tedix");
		const cancelled = await f.cancel();
		expect(cancelled).toMatchObject({ disposition: "cancelled", version: 2 });
		expect(cancelled.cancelledAt).toBeTruthy();
		expect(await getWorkItemById(f.db, f.item.id)).toMatchObject({
			disposition: "cancelled",
		});
		const events = (await f.eventRows()).rows;
		expect(events.at(-1)).toMatchObject({
			event_type: "work.cancelled",
			actor_type: "external_agent",
			actor_id: "bot",
			payload: {
				withdrawnByCreator: true,
				reason: "Filed by mistake",
				workItemVersion: 2,
			},
		});
	});

	it("lets a verified tedi withdraw its own proposal without owning or stewarding it", async () => {
		const f = await proposal();
		await seedCoreTedi(f.db, "org", "tedi-filer");
		const item = await createWorkItem(f.db, {
			id: crypto.randomUUID(),
			orgId: "org",
			title: "Tedi mistake",
			createdBy: { type: "tedi", id: "tedi-filer" },
			accountableOwnerType: "user",
			accountableOwnerId: "owner",
			createdAt: new Date().toISOString(),
		});
		const context = {
			db: f.db,
			organizationId: "org",
			authType: "tedi",
			tediId: "tedi-filer",
			headers: new Headers(),
		} as BaseContext;
		expect(
			await call(cancelFactoryWorkItemProcedure, context, {
				id: item.id,
				reason: "Mistake",
			}),
		).toMatchObject({ disposition: "cancelled" });
	});

	it("lets a member take back only their own untouched proposal", async () => {
		const f = await proposal();
		await f.db.insert(organizationMembers).values({
			id: "member-row",
			organizationId: "org",
			userId: "member",
			email: "member@example.test",
			role: "member",
			status: "active",
		});
		await f.db.run(sql.raw(signInIdentities({ member: "member-subject" })));
		const context = {
			db: f.db,
			organizationId: "org",
			authType: "user",
			user: { sub: "member-subject" },
			headers: new Headers(),
		} as BaseContext;
		const mine = async () =>
			createWorkItem(f.db, {
				id: crypto.randomUUID(),
				orgId: "org",
				title: "Buy a kettle",
				createdBy: { type: "user", id: "member" },
				accountableOwnerType: "user",
				accountableOwnerId: "member",
				createdAt: new Date().toISOString(),
			});
		const cancel = (workItemId: string) =>
			call(cancelFactoryWorkItemProcedure, context, {
				id: workItemId,
				reason: "Not needed",
			});
		expect(await cancel((await mine()).id)).toMatchObject({
			disposition: "cancelled",
		});
		await expect(cancel(f.item.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const discussed = await mine();
		await addWorkItemComment(f.db, {
			id: crypto.randomUUID(),
			orgId: "org",
			workItemId: discussed.id,
			authorType: "user",
			authorId: "owner",
			body: "Good idea",
			createdAt: new Date().toISOString(),
			recordActivity: true,
		});
		await expect(cancel(discussed.id)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});

	it("refuses another agent's proposal instead of trusting provenance", async () => {
		const f = await proposal("other-agent");
		await f.sql.query(
			"UPDATE work_items SET metadata=$1,provenance=$1 WHERE id=$2",
			[{ agentSession: "session", createdBy: "bot" }, f.item.id],
		);
		await expect(f.cancel()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining(
				"take back your own untouched, never-accepted proposal",
			),
		});
	});

	it("refuses a proposal with no creation event even when metadata names this actor", async () => {
		const f = await fixture({ actions: [] });
		await expect(
			call(cancelFactoryWorkItemProcedure, f.context, {
				id,
				reason: "Mistake",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("work.created"),
		});
	});

	it.each([undefined, "", "   "])(
		"requires a nonblank reason (%s)",
		async (reason) => {
			const f = await proposal();
			await expect(
				call(cancelFactoryWorkItemProcedure, f.context, {
					id: f.item.id,
					reason,
				}),
			).rejects.toMatchObject({
				code: "BAD_REQUEST",
				message: expect.stringContaining("requires a reason"),
			});
			expect((await getWorkItemById(f.db, f.item.id))?.disposition).toBe(
				"proposed",
			);
		},
	);

	it("refuses currently accepted work", async () => {
		const f = await proposal();
		await f.sql.query(
			"UPDATE work_items SET disposition='accepted',accepted_at=$1 WHERE id=$2",
			[new Date().toISOString(), f.item.id],
		);
		await expect(f.cancel()).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("never-accepted"),
		});
	});

	it.each([
		"acceptance timestamp",
		"acceptance history",
		"finished run",
		"person comment",
		"other agent comment",
		"accepted child",
		"accepted dependent",
	])("refuses %s in the mutation", async (kind) => {
		const f = await proposal();
		if (kind === "acceptance timestamp")
			await f.sql.query("UPDATE work_items SET accepted_at=$1 WHERE id=$2", [
				new Date().toISOString(),
				f.item.id,
			]);
		if (kind === "acceptance history")
			await f.sql.query(
				"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES($1,'org',$2,'work.accepted','user','owner','{}',$3)",
				[crypto.randomUUID(), f.item.id, new Date().toISOString()],
			);
		if (kind === "finished run")
			await insertAttempt(f.db, {
				id: "old-run",
				workItemId: f.item.id,
				runtimeState: "finished",
				outcome: "failed",
				finishedAt: new Date().toISOString(),
				expiresAt: "2026-01-01T00:00:00.000Z",
			});
		if (kind === "person comment") await f.comment("user", "owner");
		if (kind === "other agent comment")
			await f.comment("external_agent", "other");

		if (kind === "accepted child" || kind === "accepted dependent") {
			const child = await createWorkItem(f.db, {
				id: crypto.randomUUID(),
				orgId: "org",
				title: "Accepted dependency",
				createdAt: new Date().toISOString(),
				parentWorkItemId: kind === "accepted child" ? f.item.id : undefined,
			});
			await f.sql.query(
				"UPDATE work_items SET disposition='accepted' WHERE id=$1",
				[child.id],
			);
			if (kind === "accepted dependent")
				await f.sql.query(
					"INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,metadata,created_at) VALUES($1,'org',$2,$3,'blocks','{}',$4)",
					[crypto.randomUUID(), f.item.id, child.id, new Date().toISOString()],
				);
		}
		await expect(f.cancel()).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Withdrawal refused"),
		});
		expect((await getWorkItemById(f.db, f.item.id))?.disposition).toBe(
			"proposed",
		);
		expect(
			(await f.eventRows()).rows.filter(
				(e) => e.event_type === "work.cancelled",
			),
		).toEqual([]);
	});

	it("rejects a comment that arrives after the authorization read but before the batch", async () => {
		const f = await proposal();
		const batch = f.db.batch.bind(f.db);
		let pending = true;
		const spy = vi
			.spyOn(f.db, "batch")
			.mockImplementation(async (statements) => {
				if (pending) {
					pending = false;
					await f.comment("user", "owner");
				}
				return batch(statements);
			});
		try {
			await expect(f.cancel()).rejects.toMatchObject({
				code: "CONFLICT",
				message: expect.stringContaining("Withdrawal refused"),
			});
		} finally {
			spy.mockRestore();
		}
		expect((await getWorkItemById(f.db, f.item.id))?.disposition).toBe(
			"proposed",
		);
	});

	it("decline uses the same guarded creator withdrawal path", async () => {
		const f = await proposal();
		expect(
			await call(declineProcedure, f.context, {
				id: f.item.id,
				reason: "Mistake",
			}),
		).toMatchObject({ disposition: "cancelled" });
		expect((await f.eventRows()).rows.at(-1)?.payload).toMatchObject({
			withdrawnByCreator: true,
			triageExit: "declined",
		});
	});

	it.each(["owner", "admin"])(
		"allows %s restoration at the exact version and keeps the withdrawal history",
		async (role) => {
			const f = await proposal();
			const cancelled = await f.cancel();
			await f.db.insert(organizationMembers).values({
				id: "membership",
				organizationId: "org",
				userId: "owner",
				email: "owner@example.test",
				role: role as "owner" | "admin",
				status: "active",
			});
			await f.db.run(sql.raw(signInIdentities({ owner: "owner-subject" })));
			const context = {
				db: f.db,
				organizationId: "org",
				authType: "user",
				user: { sub: "owner-subject" },
				headers: new Headers(),
			} as BaseContext;
			await expect(
				call(restoreWithdrawnProposalProcedure, context, {
					id: f.item.id,
					expectedWorkItemVersion: cancelled.version - 1,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				await call(restoreWithdrawnProposalProcedure, context, {
					id: f.item.id,
					expectedWorkItemVersion: cancelled.version,
				}),
			).toMatchObject({
				disposition: "proposed",
				version: 3,
				cancelledAt: null,
			});
			expect((await f.eventRows()).rows.at(-1)).toMatchObject({
				event_type: "work.proposal_restored",
				actor_type: "user",
				actor_id: "owner",
			});
			expect(
				(await f.eventRows()).rows.filter(
					(e) => e.event_type === "work.cancelled",
				),
			).toHaveLength(1);
			await expect(
				call(restoreWithdrawnProposalProcedure, context, {
					id: f.item.id,
					expectedWorkItemVersion: 3,
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
		},
	);

	it("refuses agent restoration", async () => {
		const f = await proposal();
		await f.cancel();
		await expect(
			call(restoreWithdrawnProposalProcedure, f.context, {
				id: f.item.id,
				expectedWorkItemVersion: 2,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("refuses restoration of ordinary cancelled work even with forged metadata", async () => {
		const f = await proposal();
		await f.sql.query(
			"UPDATE work_items SET disposition='cancelled',metadata=$1 WHERE id=$2",
			[{ withdrawnByCreator: true }, f.item.id],
		);
		await f.db.insert(organizationMembers).values({
			id: "membership",
			organizationId: "org",
			userId: "owner",
			email: "owner@example.test",
			role: "owner",
			status: "active",
		});
		await f.db.run(sql.raw(signInIdentities({ owner: "owner-subject" })));
		const context = {
			db: f.db,
			organizationId: "org",
			authType: "user",
			user: { sub: "owner-subject" },
			headers: new Headers(),
		} as BaseContext;
		await expect(
			call(restoreWithdrawnProposalProcedure, context, {
				id: f.item.id,
				expectedWorkItemVersion: 1,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
