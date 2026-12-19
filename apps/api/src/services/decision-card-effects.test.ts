import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import {
	respondToWorkInteraction,
	type RespondWorkInteractionParams,
} from "@tedix/db/queries/work-items/interaction-responses";
import {
	DecisionEnvelopeSchema,
	type DecisionEnvelope,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { describe, expect, it } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { executeDecisionCardEffect } from "./decision-card-effect-execution";

const org = "00000000-0000-4000-8000-000000000001";
const work = "00000000-0000-4000-8000-000000000002";
const otherWork = "00000000-0000-4000-8000-000000000003";
const commitSha = "a".repeat(40);
const envelope: DecisionEnvelope = {
	version: 1,
	kind: "adr",
	classId: "architecture.contract",
	proposal: "Keep the reviewed contract boundary",
	whyNow: "The contract shipped today",
	recommendation: "Approve the documented boundary",
	reversibility: "one_way",
	tasteOrStrategy: true,
	protectedEffects: ["contract"],
	blastRadius: "Public clients",
	confidence: 0.9,
	costOfWaiting: "Future changes lack a recorded rationale",
	reasoning: "The immutable source documents the boundary",
	lessons: [],
	options: [
		{
			id: "approve",
			label: "Approve",
			intent: "approve",
			consequence: "Record this architecture approval",
			cost: "None",
			effect: {
				kind: "record_adr",
				workItemId: work,
				commitSha,
			},
		},
		{
			id: "later",
			label: "Later",
			intent: "later",
			consequence: "Leave the decision open",
			cost: "Review later",
		},
	],
};

const adrMetadata = {
	decisionDeck: envelope,
	decisionSources: [{ kind: "work", id: work, version: 1, commentCount: 0 }],
};

async function fixture(
	requestOverrides: Partial<
		Pick<
			Parameters<typeof createWorkInteraction>[1],
			"kind" | "subject" | "prompt" | "metadata"
		>
	> = {},
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const insertWork = sqlite.prepare(
		"INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision) VALUES (?,?,?,'2026-10-17T00:00:00.000Z','test')",
	);
	insertWork.run(work, org, "Acme contract");
	sqlite
		.prepare(
			"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status) VALUES (?,?,?,?,?,?,'active')",
		)
		.run("membership", org, "person", "subject", "person@acme.test", "owner");
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	const context = {
		db,
		env: {
			DB: facade,
			ENVIRONMENT: "test",
			AUTOMATION_EVENTS: { send: async () => {} },
		},
		authType: "user",
		userId: "person",
		userRole: "owner",
		user: { sub: "subject" },
		headers: new Headers(),
		url: new URL("https://api.acme.test/rpc"),
		organizationId: org,
	} as BaseContext;
	const request = await createWorkInteraction(db, {
		id: crypto.randomUUID(),
		orgId: org,
		workItemId: work,
		kind: "question",
		subject: envelope.proposal,
		prompt: envelope.reasoning,
		creator: { type: "user", id: "person" },
		targetType: "user",
		targetId: "person",
		metadata: adrMetadata,
		now: new Date().toISOString(),
		...requestOverrides,
	});
	const input: Omit<RespondWorkInteractionParams, "id" | "now"> = {
		orgId: org,
		interactionId: request.id,
		expectedVersion: 1,
		responder: { type: "user", id: "person" },
		responseKind: "answer",
		body: "Approved the boundary",
		resolvesRequest: true,
		metadata: {
			source: "os-decision-card",
			cardAction: "approve",
			decisionChoice: "approve",
			feedbackSignal: "approve-as-is",
		},
	};
	const comments = () =>
		sqlite
			.prepare(
				"select id, author_type, author_id, body, metadata from work_item_comments",
			)
			.all();
	const save = (response: typeof input, now = new Date().toISOString()) =>
		respondToWorkInteraction(db, {
			...response,
			id: crypto.randomUUID(),
			now,
		});
	return { sqlite, context, input, comments, save, insertWork };
}

describe("decision card effects", () => {
	async function delegation({ owner = "person", version = 3 } = {}) {
		const decision = structuredClone(envelope);
		decision.kind = "approval";
		decision.classId = "lane-delegation";
		decision.reversibility = "unknown";
		decision.protectedEffects = [];
		decision.preview = {
			body: "Codex may handle keys only as this task describes, and nothing beyond it.",
		};
		decision.options[0]!.effect = {
			kind: "delegate_work",
			workItemId: work,
			executor: "codex",
			workVersion: 3,
		};
		const f = await fixture({ metadata: { decisionDeck: decision } });
		f.sqlite
			.prepare(
				`update work_items set disposition='accepted', version=?, executor_type='external_agent', executor_id='codex', accountable_owner_type='user', accountable_owner_id=? where id=?`,
			)
			.run(version, owner, work);
		return f;
	}

	it("posts the owner's delegation for the current version with the edited scope", async () => {
		const f = await delegation();
		await executeDecisionCardEffect(f.context, {
			...f.input,
			metadata: {
				...f.input.metadata,
				feedbackSignal: "edited",
				editedBody: "Codex may rotate only the fictional staging key.",
			},
		});
		expect(f.comments()).toMatchObject([
			{
				author_type: "user",
				author_id: "person",
				body: "Delegation: codex work-version=3 Codex may rotate only the fictional staging key.",
			},
		]);
	});
	it.each([
		["the task changed", { version: 4 }, "CONFLICT"],
		["the person is not its owner", { owner: "someone-else" }, "FORBIDDEN"],
	])("refuses delegation when %s", async (_reason, task, code) => {
		const f = await delegation(task);
		await expect(
			executeDecisionCardEffect(f.context, f.input),
		).rejects.toMatchObject({ code });
		expect(f.comments()).toHaveLength(0);
	});
	it("refuses to execute an old effect after the written proposal is revised", async () => {
		const f = await fixture({
			metadata: {
				...adrMetadata,
				cardContent: "A revised proposal that needs a source review",
			},
		});
		await expect(
			executeDecisionCardEffect(f.context, f.input),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(f.comments()).toHaveLength(0);
	});
	it("records an actual ADR approval and returns its server receipt before resolving", async () => {
		const f = await fixture();
		const result = await executeDecisionCardEffect(f.context, f.input);
		const [comment] = f.comments();
		expect(result.metadata?.decisionEffect).toMatchObject({
			kind: "record_adr",
			status: "succeeded",
			receiptId: comment?.id,
		});
		expect(JSON.parse(String(comment?.metadata))).toMatchObject({
			decision: "approved",
			commitSha,
		});
		await f.save(result);
		expect(
			f.sqlite.prepare("select status from work_interactions").get()?.status,
		).toBe("resolved");
	});
	it.each([
		{ feedbackSignal: "edited" },
		{ editedBody: "A different proposal" },
	])(
		"refuses edited approval metadata before claiming or executing: %j",
		async (metadata) => {
			const f = await fixture();
			await expect(
				executeDecisionCardEffect(f.context, {
					...f.input,
					metadata: { ...f.input.metadata, ...metadata },
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(f.comments()).toHaveLength(0);
			expect(
				f.sqlite
					.prepare("select count(*) as n from work_interaction_responses")
					.get()?.n,
			).toBe(0);
		},
	);
	it("Later saves no effect and an invented action cannot dispatch", async () => {
		const f = await fixture();
		const later = await executeDecisionCardEffect(f.context, {
			...f.input,
			resolvesRequest: false,
			metadata: {
				cardAction: "later",
				decisionChoice: "later",
				decisionEffect: { status: "forged" },
			},
		});
		expect(later.metadata?.decisionEffect).toBeUndefined();
		await expect(
			executeDecisionCardEffect(f.context, {
				...f.input,
				metadata: { cardAction: "send_anything", decisionChoice: "approve" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(f.comments()).toHaveLength(0);
	});
	it("executes only one of two concurrent approvals", async () => {
		const f = await fixture();
		const results = await Promise.allSettled([
			executeDecisionCardEffect(f.context, f.input),
			executeDecisionCardEffect(f.context, f.input),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(f.comments()).toHaveLength(1);
	});
	it("blocks replay when 100 responses precede the saved claim and 100 follow it", async () => {
		const f = await fixture();
		const start = Date.now();
		let version = f.input.expectedVersion;
		for (let index = 0; index <= 200; index++) {
			const response = await f.save(
				{
					...f.input,
					expectedVersion: version,
					resolvesRequest: false,
					body: index === 100 ? "Decision action started" : "Review later",
					metadata:
						index === 100
							? { decisionEffect: { kind: "record_adr", status: "started" } }
							: {},
				},
				new Date(start + index).toISOString(),
			);
			version = response.resolvedRequestVersion;
		}
		await expect(
			executeDecisionCardEffect(f.context, {
				...f.input,
				expectedVersion: version,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/^This action already started\./),
		});
		expect(f.comments()).toHaveLength(0);
	});
	it("keeps a failed cross-tenant effect open with an unconfirmed receipt and forbids replay", async () => {
		const decision = structuredClone(envelope);
		decision.options[0]!.effect = {
			kind: "record_adr",
			workItemId: otherWork,
			commitSha,
		};
		const f = await fixture({
			metadata: { ...adrMetadata, decisionDeck: decision },
		});
		f.insertWork.run(otherWork, "other-org", "Other tenant contract");
		await expect(
			executeDecisionCardEffect(f.context, f.input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const request = f.sqlite
			.prepare("select status, version from work_interactions")
			.get();
		expect(request?.status).toBe("open");
		expect(f.comments()).toHaveLength(0);
		const receipts = f.sqlite
			.prepare("select metadata from work_interaction_responses")
			.all();
		expect(
			receipts.map((row) => JSON.parse(String(row.metadata)).decisionEffect),
		).toContainEqual({ kind: "record_adr", status: "unconfirmed" });
		await expect(
			executeDecisionCardEffect(f.context, {
				...f.input,
				expectedVersion: Number(request?.version),
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("already started"),
		});
	});
	it("rejects machine actors and another person's click", async () => {
		const f = await fixture();
		await expect(
			executeDecisionCardEffect(
				{ ...f.context, authType: "tedi", tediId: "worker" },
				f.input,
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			executeDecisionCardEffect(f.context, {
				...f.input,
				responder: { type: "user", id: "someone-else" },
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
	it("does not accept arbitrary tool dispatch in the card schema", () => {
		const decision = structuredClone(envelope);
		Object.assign(decision.options[0]!, {
			effect: { kind: "execute_tool", callable: "gmail.send" },
		});
		expect(DecisionEnvelopeSchema.safeParse(decision).success).toBe(false);
	});
});

describe("a runner's hold request", () => {
	async function hold(version = 4) {
		const f = await fixture({
			kind: "input",
			subject: 'What should happen with "Acme contract"?',
			prompt: 'Claude Code stopped working on "Acme contract".',
			metadata: {
				source: "lane-dispatch-blocker",
				laneBlocker: {
					kind: "execution_hold",
					executor: "claude-code",
					workVersion: 4,
				},
			},
		});
		f.sqlite
			.prepare(
				`update work_items set disposition='accepted', version=?, executor_type='external_agent', executor_id='claude-code', dispatch_state='held', accountable_owner_type='user', accountable_owner_id='person' where id=?`,
			)
			.run(version, work);
		const answer = (cardAction: string, decisionChoice: string) => ({
			...f.input,
			responseKind: "input_provided" as const,
			body: cardAction,
			metadata: { source: "os-decision-card", cardAction, decisionChoice },
		});
		const task = () =>
			f.sqlite
				.prepare(
					"select disposition, executor_id, dispatch_state from work_items where id=?",
				)
				.get(work);
		return { ...f, answer, task };
	}

	it("Try again lifts the hold and queues the task for the same agent", async () => {
		const f = await hold();
		await executeDecisionCardEffect(f.context, f.answer("retry", "approve"));
		expect(f.task()).toMatchObject({
			executor_id: "claude-code",
			dispatch_state: "ready",
		});
	});

	it("cannot close a changed task from a stale hold card", async () => {
		const f = await hold(5);
		await expect(
			executeDecisionCardEffect(f.context, f.answer("close", "reject")),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(f.task()).toMatchObject({
			disposition: "accepted",
			dispatch_state: "held",
		});
	});
});
