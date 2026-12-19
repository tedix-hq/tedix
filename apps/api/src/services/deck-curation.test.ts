import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { attentionContractRouter } from "../rpc/routers/attention";
import * as curationAccess from "./deck-curation-access";
import { curateDeckCard, rankCurationInbox } from "./deck-curation";
import * as copyModel from "./decision-card-copy-model";

afterEach(() => vi.restoreAllMocks());

const org = "11111111-1111-4111-8111-111111111111";
const work = "22222222-2222-4222-8222-222222222222";
const agent = "33333333-3333-4333-8333-333333333333";
const card = "44444444-4444-4444-8444-444444444444";
function fixture(metadata: Record<string, unknown> = {}) {
	const sqlite = createMigratedSqlite();
	sqlite.exec(
		`INSERT INTO organizations(id,name,slug) VALUES('${org}','Fictional','fictional'); INSERT INTO users(id,email) VALUES('person','person@example.test'),('other','other@example.test'); INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role) VALUES('member','${org}','person-sub','person','person@example.test','active','owner'),('other-member','${org}','other-sub','other','other@example.test','active','member'); INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${agent}','${org}','Draft author','draft-author','active'); INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('${work}','${org}','Draft','hygiene','2027-01-01T00:00:00.000Z','fixture','2026-10-19T00:00:00.000Z'); INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES('${card}','${org}','${work}','question','Review this draft?','Original text','tedi','${agent}','user','person','2026-10-19T00:00:00.000Z');`,
	);
	sqlite.prepare("UPDATE organizations SET metadata=? WHERE id=?").run(
		JSON.stringify({
			decisionLearning: {
				deckCurators: [
					{
						tediId: agent,
						recipientId: "person",
						gadgetId: work,
						enabled: true,
					},
				],
			},
		}),
		org,
	);
	if (Object.keys(metadata).length) {
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
			)
			.run(
				successor,
				org,
				work,
				"question",
				"Critical decision?",
				"Money requires you",
				"tedi",
				agent,
				"user",
				"person",
				"2026-10-19T00:00:00.000Z",
				JSON.stringify(metadata),
			);
	}
	const db = createDbClient(createD1Facade(sqlite));
	const sent: unknown[] = [];
	const base = {
		db,
		env: {
			AUTOMATION_EVENTS: {
				send: async (event: unknown) => {
					sent.push(event);
				},
			},
		},
		headers: new Headers(),
		organizationId: org,
		url: new URL("https://api.example.test/rpc"),
	};
	return {
		sqlite,
		context: {
			...base,
			authType: "service-binding",
			tediId: agent,
			tediScopes: ["mcp:messaging.read", "mcp:messaging.write"],
			headers: new Headers({ "X-Service-Binding": "true" }),
		} as BaseContext,
		humanContext: {
			...base,
			authType: "user",
			userId: "person",
			userRole: "owner",
			user: { sub: "person-sub" },
		} as BaseContext,
		sent,
	};
}
const scope = { recipientId: "person", gadgetId: work };
const input = {
	...scope,
	requestId: card,
	expectedRequestVersion: 1,
	expectedRevision: 0,
	reason: "A newer template replaces this draft",
	evidenceRefs: ["https://example.test/new-template"],
};
const successor = "55555555-5555-4555-8555-555555555555";
it("enforces the active recipient and gadget grant, and withholds decision actions", async () => {
	const { sqlite, context } = fixture();
	const client = createRouterClient(attentionContractRouter, { context });
	const inbox = await client.curationInbox(scope);
	expect(inbox.complete).toBe(true);
	expect(inbox.items).toHaveLength(1);
	expect(inbox.items[0]).toMatchObject({
		canRespond: false,
		canCancel: false,
	});
	await expect(
		curateDeckCard(context, {
			...input,
			gadgetId: successor,
			body: "Short story.",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		curateDeckCard(context, {
			...input,
			recipientId: "other",
			body: "Short story.",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	sqlite.prepare("UPDATE organizations SET metadata='{}' WHERE id=?").run(org);
	await expect(client.curationInbox(scope)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		curateDeckCard(context, { ...input, body: "Short story." }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("resolves curation access once across multiple labeled cards", async () => {
	const { sqlite, context } = fixture();
	sqlite
		.prepare(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			 SELECT ?,org_id,work_item_id,kind,'Review this outline?',prompt,creator_type,creator_id,target_type,target_id,created_at
			 FROM work_interactions WHERE id=?`,
		)
		.run(successor, card);
	sqlite.prepare("UPDATE organizations SET metadata=? WHERE id=?").run(
		JSON.stringify({
			decisionLearning: {
				deckCuratorRanker: { enabled: true },
				deckCurators: [
					{
						...scope,
						tediId: agent,
						enabled: true,
						examples: Array.from({ length: 8 }, (_, i) => ({
							id: `example-${i}`,
							cardId: `past-card-${i}`,
							title: `Past draft ${i}`,
							summary: "A past draft",
							label: "NOISE",
							evidenceRef: `https://example.test/past/${i}`,
							decidedAt: "2026-10-18T00:00:00.000Z",
						})),
					},
				],
			},
		}),
		org,
	);
	const access = vi.spyOn(curationAccess, "deckCurationAccess");
	vi.spyOn(copyModel, "runDecisionCardCopyModel").mockResolvedValue(
		'{"label":"NOISE"}',
	);

	const { signals } = await rankCurationInbox(context, scope);

	expect(signals.map((signal) => signal.label)).toEqual(["NOISE", "NOISE"]);
	expect(access).toHaveBeenCalledTimes(1);
});

it("refuses critical supersession and long stories", async () => {
	const { context } = fixture({ protectedEffects: ["money"] });
	await expect(
		curateDeckCard(context, {
			...input,
			body: Array(61).fill("word").join(" "),
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await expect(
		curateDeckCard(context, {
			...input,
			requestId: successor,
			successorId: card,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});

const editedFace = {
	version: 2 as const,
	title: "Review the account access?",
	context: "Only you can change the account settings.",
	body: "Keeps the remaining manual steps visible.",
	recommendation: "Check the audit before making changes.",
};
it("allows a scoped curator to edit ordinary faces but protects credential cards and foreign recipients", async () => {
	const { sqlite, context, humanContext } = fixture({ secureAction: true });
	await curateDeckCard(context, { ...input, presentation: editedFace });
	expect(
		JSON.parse(
			String(
				sqlite
					.prepare(
						"SELECT presentation FROM work_interaction_card_presentations WHERE interaction_id=?",
					)
					.get(card)?.presentation,
			),
		),
	).toMatchObject(editedFace);
	await expect(
		curateDeckCard(context, {
			...input,
			requestId: successor,
			presentation: editedFace,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		curateDeckCard(humanContext, {
			...input,
			recipientId: "other",
			presentation: editedFace,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("rejects secrets and executable changes in a face correction before writing a revision", async () => {
	const { sqlite, humanContext } = fixture();
	await expect(
		curateDeckCard(humanContext, {
			...input,
			presentation: { ...editedFace, body: `sk-${"fictional".repeat(5)}` },
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await expect(
		curateDeckCard(humanContext, {
			...input,
			presentation: editedFace,
			handleInternally: true,
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await expect(
		curateDeckCard(humanContext, {
			...input,
			presentation: editedFace,
			body: "Replace the underlying action.",
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(
		sqlite
			.prepare("SELECT count(*) AS n FROM work_interaction_card_revisions")
			.get()?.n,
	).toBe(0);
});
