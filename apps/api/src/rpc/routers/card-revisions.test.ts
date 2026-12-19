import { createRouterClient } from "@orpc/server";
import { CARD_SECRET_MESSAGE } from "@tedix/api-contract/utils/card-secrets";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { enrichInputValidationError } from "../input-validation-error";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";

const styleModel = vi.hoisted(() => ({
	run: vi
		.fn<(...args: [unknown, string, unknown]) => Promise<string | null>>()
		.mockResolvedValue("Prefer short sentences without a sign-off."),
}));
vi.mock("../../services/lesson-distiller", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../services/lesson-distiller")>()),
	runDistillModel: styleModel.run,
}));

// Build the shared migration template during collection, before timing router
// behavior. Each fixture below still receives an independent writable copy.
createMigratedSqlite().close();

const org = "11111111-1111-4111-8111-111111111111";
const work = "22222222-2222-4222-8222-222222222222";
const agent = "33333333-3333-4333-8333-333333333333";
const card = "44444444-4444-4444-8444-444444444444";
const changeRequest = {
	requestId: card,
	expectedRequestVersion: 1,
	instruction: "Shorter please",
};

function fixture({
	kind = "question",
	originalBody = "Original text",
	metadata = {},
	failSend,
}: {
	kind?: "question" | "coordination" | "handoff";
	originalBody?: string;
	metadata?: object;
	failSend?: Error;
} = {}) {
	const sqlite = createMigratedSqlite();
	onTestFinished(() => sqlite.close());
	sqlite.exec(
		`INSERT INTO organizations(id,name,slug) VALUES('${org}','Fictional','fictional'); INSERT INTO users(id,email) VALUES('person','person@example.test'),('other','other@example.test'); INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role) VALUES('member','${org}','person-sub','person','person@example.test','active','owner'),('other-member','${org}','other-sub','other','other@example.test','active','member'); INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${agent}','${org}','Draft author','draft-author','active'); INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('${work}','${org}','Draft','hygiene','2027-01-01T00:00:00.000Z','fixture','2026-10-19T00:00:00.000Z');`,
	);
	sqlite
		.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES(?,?,?,?,'Review this draft?',?,'tedi',?,'user','person','2026-10-19T00:00:00.000Z',?)",
		)
		.run(card, org, work, kind, originalBody, agent, JSON.stringify(metadata));
	const db = createDbClient(createD1Facade(sqlite));
	const sent: unknown[] = [];
	const base = {
		db,
		env: {
			AUTOMATION_EVENTS: {
				send: async (event: unknown) => {
					if (failSend) throw failSend;
					sent.push(event);
				},
			},
		},
		headers: new Headers(),
		organizationId: org,
		url: new URL("https://api.example.test/rpc"),
	};
	const human = (id: string, organizationId = org) =>
		createRouterClient(workInteractionsContractRouter, {
			context: {
				...base,
				organizationId,
				authType: "user",
				userId: id,
				userRole: "owner",
				user: { sub: `${id}-sub` },
			} as BaseContext,
		});
	const owner = createRouterClient(workInteractionsContractRouter, {
		context: {
			...base,
			headers: new Headers({ "X-Service-Binding": "true" }),
			authType: "service-binding",
			tediId: agent,
			tediScopes: ["mcp:messaging.read", "mcp:messaging.write"],
		} as BaseContext,
	});
	return {
		sqlite,
		db,
		target: human("person"),
		other: human("other"),
		human,
		owner,
		sent,
	};
}
it("delivers feedback, pairs the owning rewrite, and keeps an append-only diff and restore history", async () => {
	const { sqlite, target, other, owner, sent } = fixture();
	await expect(other.requestCardChanges(changeRequest)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const asked = await target.requestCardChanges({
		...changeRequest,
		chips: ["Shorter"],
		anchors: [
			{
				quote: "Original",
				prefix: "",
				suffix: " text",
				field: "draft",
				note: "Keep the facts",
			},
		],
	});
	expect(asked).toMatchObject({ state: "open", version: 2 });
	expect(sent).toEqual([
		expect.objectContaining({
			tediId: agent,
			content: expect.stringContaining("Keep the facts"),
		}),
	]);
	const { pending } = await owner.cardHistory({ requestId: card });
	expect(pending?.instruction).toBe("Shorter please");
	const rewrite = {
		requestId: card,
		expectedRequestVersion: 2,
		expectedRevision: 1,
		body: "Short text",
	};
	await expect(owner.reviseCard(rewrite)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await owner.reviseCard({
		...rewrite,
		responseId: pending!.responseId,
		summary: "Shortened the draft.",
		anchorsResolved: [{ index: 0, status: "done" }],
	});
	const listed = await target.listCardVersions({ requestId: card });
	expect(listed.pending).toBeNull();
	expect(listed.markdown).toContain("-Original text\n+Short text");
	await expect(
		other.listCardVersions({ requestId: card }),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const keptHunks = [
		{ fromRevision: 2, index: 0, original: "Original", replacement: "Short" },
	];
	await target.reviseCard({
		requestId: card,
		expectedRequestVersion: 3,
		expectedRevision: 2,
		body: "Original wording",
		keptHunks,
	});
	await target.reviseCard({
		requestId: card,
		expectedRequestVersion: 4,
		expectedRevision: 3,
		restoreRevision: 1,
	});
	expect(
		(await target.cardHistory({ requestId: card })).revisions,
	).toMatchObject([
		{ revision: 1, body: "Original text" },
		{
			revision: 2,
			body: "Short text",
			cause: "agent_rewrite",
			summary: "Shortened the draft.",
			anchorsResolved: [{ index: 0, status: "done" }],
		},
		{ revision: 3, body: "Original wording", cause: "human_edit", keptHunks },
		{ revision: 4, body: "Original text", cause: "restore", parentRevision: 1 },
	]);
	expect(
		sqlite
			.prepare(
				"SELECT event_kind FROM learning_interaction_events WHERE target_id=? AND scope_kind='personal' AND scope_id='person-sub' ORDER BY event_kind",
			)
			.all(card)
			.map((row) => row.event_kind),
	).toEqual(["edited", "edited", "retried", "undone"]);
	expect(() =>
		sqlite.exec(
			"UPDATE work_interaction_card_revisions SET body='changed' WHERE revision=1",
		),
	).toThrow("append-only");
	expect(() =>
		sqlite.exec("DELETE FROM work_interaction_card_revisions WHERE revision=1"),
	).toThrow("append-only");
});

it("keeps feedback pending and logs the cause if owner delivery fails", async () => {
	const { target } = fixture({ failSend: new TypeError("queue unavailable") });
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	onTestFinished(() => {
		warn.mockRestore();
	});
	await target.requestCardChanges(changeRequest);
	expect(
		(await target.cardHistory({ requestId: card })).pending?.instruction,
	).toBe("Shorter please");
	expect(warn).toHaveBeenCalledWith(
		expect.any(String),
		expect.objectContaining({
			requestId: card,
			errorClass: "TypeError",
			errorMessage: "queue unavailable",
		}),
	);
});

it("releases a card whose owner never applies the change request", async () => {
	const { target } = fixture();
	await target.requestCardChanges(changeRequest);
	const retry = {
		...changeRequest,
		expectedRequestVersion: 2,
		instruction: "Shorter still",
	};
	await expect(target.requestCardChanges(retry)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 16 * 60_000 });
	onTestFinished(() => {
		vi.useRealTimers();
	});
	expect(await target.cardHistory({ requestId: card })).toMatchObject({
		pending: null,
		stalled: { instruction: "Shorter please" },
	});
	await expect(target.requestCardChanges(retry)).resolves.toMatchObject({
		version: 3,
	});
});

it.each([
	["coordination", "BAD_REQUEST"],
	["question", "CONFLICT"],
] as const)(
	"rejects a stale request for a %s card with %s",
	async (kind, code) => {
		const { target } = fixture({ kind });
		await expect(
			target.requestCardChanges({
				...changeRequest,
				expectedRequestVersion: 9,
			}),
		).rejects.toMatchObject({ code });
	},
);

it("isolates revisions from the same recipient in another organization", async () => {
	const { sqlite, target, human } = fixture();
	const otherOrg = "55555555-5555-4555-8555-555555555555";
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('${otherOrg}','Elsewhere','elsewhere');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role)
		VALUES('elsewhere-member','${otherOrg}','person-sub','person','person@example.test','active','owner');
	`);
	await target.requestCardChanges(changeRequest);
	await expect(
		human("person", otherOrg).listCardVersions({ requestId: card }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it.each(["instruction", "initial revision"] as const)(
	"returns the secret warning without saving a change when the %s contains a secret",
	async (source) => {
		const secret = "fc-" + "fictional".repeat(5);
		const { target, sent } = fixture({
			originalBody:
				source === "initial revision"
					? `Original text with ${secret}`
					: undefined,
		});
		await expect(
			target
				.requestCardChanges({
					...changeRequest,
					instruction:
						source === "instruction"
							? `Add ${secret}`
							: changeRequest.instruction,
				})
				.catch((error: unknown) => {
					throw enrichInputValidationError(error);
				}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: CARD_SECRET_MESSAGE,
		});
		expect(await target.cardHistory({ requestId: card })).toMatchObject({
			revisions: [],
			pending: null,
		});
		expect(sent).toHaveLength(0);
	},
);

it("versions a structured plan together with its visible text and restores both", async () => {
	const original = {
		key: "fictional-plan",
		item: { title: "First task", sourceIntentId: "fictional-plan:first" },
		children: [],
	};
	const revised = {
		...original,
		item: { ...original.item, title: "Revised task" },
	};
	const { sqlite, target, owner } = fixture({
		kind: "handoff",
		originalBody: "Create the first task.",
		metadata: { schema: "tedix.work-proposal.v1", proposal: original },
	});
	await target.requestCardChanges({
		...changeRequest,
		instruction: "Change the task title",
	});
	await expect(
		target.respond({
			requestId: card,
			expectedRequestVersion: 2,
			responseKind: "handoff_accepted",
			body: "Start this plan",
			resolvesRequest: true,
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(
		sqlite.prepare("SELECT COUNT(*) AS count FROM work_items").get()?.count,
	).toBe(1);
	const { pending } = await target.cardHistory({ requestId: card });
	const input = {
		requestId: card,
		expectedRequestVersion: 2,
		expectedRevision: 1,
		responseId: pending!.responseId,
		body: "Create the revised task.",
	};
	await expect(owner.reviseCard(input)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	await owner.reviseCard({ ...input, proposal: revised });
	expect(
		(await target.get({ requestId: card })).request.metadata,
	).toMatchObject({
		cardContent: input.body,
		proposal: revised,
	});
	await target.reviseCard({
		requestId: card,
		expectedRequestVersion: 3,
		expectedRevision: 2,
		restoreRevision: 1,
	});
	expect(
		(await target.get({ requestId: card })).request.metadata,
	).toMatchObject({
		cardContent: "Create the first task.",
		proposal: original,
	});
});

it("feeds only explicitly saved personal style into future drafts and removes it on Not true", async () => {
	const { db, target, other, owner } = fixture();
	await target.requestCardChanges({
		...changeRequest,
		instruction: "Use short sentences without a sign-off",
	});
	const { pending } = await target.cardHistory({ requestId: card });
	await owner.reviseCard({
		requestId: card,
		expectedRequestVersion: 2,
		expectedRevision: 1,
		responseId: pending!.responseId,
		body: "Short draft.",
	});
	const input = {
		requestId: card,
		expectedRevision: 2,
		contentKind: "email" as const,
	};
	const { readDraftPreferences } =
		await import("../../services/decision-learning");
	expect(await readDraftPreferences(db, org, "person", "email")).not.toContain(
		"without a sign-off",
	);
	await expect(owner.rememberCardStyle(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const rule = await target.rememberCardStyle(input);
	expect((await target.rememberCardStyle(input)).id).toBe(rule.id);
	expect((await owner.cardHistory({ requestId: card })).styleRules).toEqual([]);
	expect(await readDraftPreferences(db, org, "person", "email")).toContain(
		"without a sign-off",
	);
	expect(await readDraftPreferences(db, org, "other", "email")).not.toContain(
		"without a sign-off",
	);
	const review = {
		requestId: card,
		ruleId: rule.id,
		decision: "not_true" as const,
	};
	await expect(other.reviewCardStyleRule(review)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(target.reviewCardStyleRule(review)).resolves.toMatchObject({
		status: "rejected",
	});
	expect(await readDraftPreferences(db, org, "person", "email")).not.toContain(
		"without a sign-off",
	);
	await target.reviseCard({
		requestId: card,
		expectedRequestVersion: 3,
		expectedRevision: 2,
		body: "Original text",
		keptHunks: [
			{
				fromRevision: 2,
				index: 0,
				original: "Original text",
				replacement: "Short draft.",
			},
		],
	});
	await expect(
		target.rememberCardStyle({ ...input, expectedRevision: 3 }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await target.reviseCard({
		requestId: card,
		expectedRequestVersion: 4,
		expectedRevision: 3,
		body: "A new short draft.",
	});
	const latest = { ...input, expectedRevision: 4 };
	for (const text of ["NONE", "Prefer contact jamie@example.test."]) {
		styleModel.run.mockResolvedValueOnce(text);
		await expect(target.rememberCardStyle(latest)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	}
	expect((await target.cardHistory({ requestId: card })).styleRules).toEqual(
		[],
	);
	styleModel.run.mockResolvedValueOnce("Prefer short paragraphs.");
	await expect(target.rememberCardStyle(latest)).resolves.toMatchObject({
		status: "active",
	});
});
