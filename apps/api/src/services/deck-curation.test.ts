import { createRouterClient } from "@orpc/server";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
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
async function fixture(metadata?: Record<string, unknown>) {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(
		`INSERT INTO organizations(id,name,slug) VALUES('${org}','Fictional','fictional');
		 INSERT INTO users(id,email) VALUES('person','person@example.test'),('other','other@example.test');
		 INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status,role)
		 VALUES('member','${org}','person-sub','person','person@example.test','active','owner'),
		       ('other-member','${org}','other-sub','other','other@example.test','active','member');
		 INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${agent}','${org}','Draft author','draft-author','active');
		 INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
		 VALUES('${work}','${org}','Draft','hygiene','2027-01-01T00:00:00.000Z','fixture','2026-10-19T00:00:00.000Z');
		 INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
		 VALUES('${card}','${org}','${work}','question','Review this draft?','Original text','tedi','${agent}','user','person','2026-10-19T00:00:00.000Z');`,
	);
	const setOrganizationMetadata = (value: Record<string, unknown>) =>
		engine.query("UPDATE organizations SET metadata=$1 WHERE id=$2", [
			JSON.stringify(value),
			org,
		]);
	await setOrganizationMetadata({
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
	});
	if (metadata) {
		await engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			 VALUES($1,$2,$3,'question','Review this outline?','Original text','tedi',$4,'user','person','2026-10-19T00:00:00.000Z',$5)`,
			[successor, org, work, agent, JSON.stringify(metadata)],
		);
	}
	const base = {
		db,
		env: {},
		headers: new Headers(),
		organizationId: org,
		url: new URL("https://api.example.test/rpc"),
	};
	return {
		engine,
		setOrganizationMetadata,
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
	const { setOrganizationMetadata, context } = await fixture();
	const client = createRouterClient(attentionContractRouter, { context });
	const inbox = await client.curationInbox(scope);
	expect(inbox.items).toMatchObject([{ canRespond: false, canCancel: false }]);
	const edit = { ...input, body: "Short story." };
	for (const mismatch of [{ gadgetId: successor }, { recipientId: "other" }]) {
		await expect(
			curateDeckCard(context, { ...edit, ...mismatch }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	}
	await setOrganizationMetadata({});
	await expect(client.curationInbox(scope)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(curateDeckCard(context, edit)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
});

it("resolves curation access once across multiple labeled cards", async () => {
	const { engine, setOrganizationMetadata, context } = await fixture({});
	await setOrganizationMetadata({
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
	});
	const access = vi.spyOn(curationAccess, "deckCurationAccess");
	vi.spyOn(copyModel, "runDecisionCardCopyModel").mockResolvedValue(
		'{"label":"NOISE"}',
	);

	await rankCurationInbox(context, scope);

	const revisions = await engine.query(
		"SELECT request_id FROM work_interaction_card_revisions WHERE cause <> 'initial' ORDER BY request_id",
	);
	expect(revisions.rows).toEqual([
		{ request_id: card },
		{ request_id: successor },
	]);
	expect(access).toHaveBeenCalledTimes(1);
});

const editedFace = {
	version: 2 as const,
	title: "Review the account access?",
	context: "Only you can change the account settings.",
	body: "Keeps the remaining manual steps visible.",
	recommendation: "Check the audit before making changes.",
};
it("allows a scoped curator to edit ordinary faces but protects credential cards and foreign recipients", async () => {
	const { engine, context, humanContext } = await fixture({
		secureAction: true,
	});
	await curateDeckCard(context, { ...input, presentation: editedFace });
	expect(
		(
			await engine.query<{ presentation: unknown }>(
				"SELECT presentation FROM work_interaction_card_presentations WHERE interaction_id=$1",
				[card],
			)
		).rows[0]?.presentation,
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

it("writes no revision for critical supersession, overlong stories or unsafe face corrections", async () => {
	const { engine, context, humanContext } = await fixture({
		protectedEffects: ["money"],
	});
	await expect(
		curateDeckCard(context, {
			...input,
			requestId: successor,
			successorId: card,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		curateDeckCard(context, {
			...input,
			body: Array(61).fill("word").join(" "),
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	for (const correction of [
		{ presentation: { ...editedFace, body: `sk-${"fictional".repeat(5)}` } },
		{ presentation: editedFace, handleInternally: true },
		{ presentation: editedFace, body: "Replace the underlying action." },
	]) {
		await expect(
			curateDeckCard(humanContext, { ...input, ...correction }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	}
	expect(
		(
			await engine.query<{ n: number }>(
				"SELECT count(*)::int AS n FROM work_interaction_card_revisions",
			)
		).rows[0]?.n,
	).toBe(0);
});
