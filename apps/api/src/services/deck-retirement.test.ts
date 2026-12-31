import { expect, it } from "vite-plus/test";
import { migratedCoreFixture } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/orpc";
import { mergeDeckCards, retireDeckCard } from "./deck-retirement";
import { reviseCardContent } from "./card-revisions";

const org = "11111111-1111-4111-8111-111111111111";
const work = "22222222-2222-4222-8222-222222222222";
const otherWork = "66666666-6666-4666-8666-666666666666";
const agent = "33333333-3333-4333-8333-333333333333";
const card = "44444444-4444-4444-8444-444444444444";
const twin = "55555555-5555-4555-8555-555555555555";
const evidence = ["https://example.test/work/evidence"];

async function fixture() {
	const { db, engine } = await migratedCoreFixture();
	await engine.exec(
		`INSERT INTO organizations(id,name,slug) VALUES('${org}','Fictional','fictional'); INSERT INTO users(id,email) VALUES('person','person@example.test'),('other','other@example.test'); INSERT INTO organization_members(id,organization_id,user_id,email,status,role) VALUES('member','${org}','person','person@example.test','active','owner'),('other-member','${org}','other','other@example.test','active','member'); INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('${agent}','${org}','Draft author','draft-author','active'); INSERT INTO work_items(id,org_id,title,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('${work}','${org}','Draft','hygiene','2027-01-01T00:00:00.000Z','fixture','2026-10-19T00:00:00.000Z'),('${otherWork}','${org}','Other','hygiene','2027-01-01T00:00:00.000Z','fixture','2026-10-19T00:00:00.000Z');`,
	);
	const insert = (
		id: string,
		subject: string,
		metadata: Record<string, unknown> = {},
		workItemId: string | null = work,
	) =>
		engine.query(
			`INSERT INTO work_interactions
			 (id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
			 VALUES ($1,$2,$3,'question',$4,'Original text','tedi',$5,'user','person','2026-10-19T00:00:00.000Z',$6)`,
			[id, org, workItemId, subject, agent, JSON.stringify(metadata)],
		);
	const base = {
		db,
		env: { AUTOMATION_EVENTS: { send: async () => {} } },
		headers: new Headers(),
		organizationId: org,
		url: new URL("https://api.example.test/rpc"),
	};
	const user = (id: string) =>
		({
			...base,
			authType: "user",
			userId: id,
			userRole: id === "person" ? "owner" : "member",
			user: { sub: `${id}-sub` },
		}) as BaseContext;
	return {
		insert,
		agentContext: {
			...base,
			authType: "service-binding",
			tediId: agent,
			tediScopes: ["mcp:messaging.read", "mcp:messaging.write"],
			headers: new Headers({ "X-Service-Binding": "true" }),
		} as BaseContext,
		owner: user("person"),
		other: user("other"),
		state: async (id: string) =>
			(
				await engine.query(
					"SELECT status,version FROM work_interactions WHERE id=$1",
					[id],
				)
			).rows[0],
	};
}

it("keeps critical cards with the recipient but lets an agent fold its protected duplicate", async () => {
	const f = await fixture();
	await f.insert(card, "Approve the payment?", { protectedEffects: ["money"] });
	await f.insert(twin, "Approve the payment?", { protectedEffects: ["money"] });
	await expect(
		retireDeckCard(f.agentContext, {
			requestId: card,
			reason: "no_longer_relevant",
			note: "Looks stale",
			evidenceRefs: evidence,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const merged = await mergeDeckCards(f.agentContext, {
		keepId: twin,
		duplicateIds: [card],
		note: "Deadline automation asked twice",
		evidenceRefs: evidence,
	});
	expect(merged.keptId).toBe(twin);
	expect(await f.state(card)).toMatchObject({ status: "cancelled" });
	expect(await f.state(twin)).toMatchObject({ status: "open" });
	await retireDeckCard(f.owner, {
		requestId: twin,
		reason: "no_longer_relevant",
		note: "Paid by bank transfer",
	});
	expect(await f.state(twin)).toMatchObject({ status: "cancelled" });
});

it("refuses merges that would drop protection or join different asks", async () => {
	const f = await fixture();
	await f.insert(card, "Approve the payment?", { protectedEffects: ["money"] });
	await f.insert(twin, "Review the summary?");
	await expect(
		mergeDeckCards(f.owner, {
			keepId: twin,
			duplicateIds: [card],
			note: "Same ask",
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const third = "77777777-7777-4777-8777-777777777777";
	await f.insert(third, "Review the summary?", {}, otherWork);
	await expect(
		mergeDeckCards(f.owner, {
			keepId: third,
			duplicateIds: [twin],
			note: "Same ask",
		}),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		retireDeckCard(f.other, {
			requestId: twin,
			reason: "no_longer_relevant",
			note: "Not mine",
			evidenceRefs: evidence,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(await f.state(twin)).toMatchObject({ status: "open" });
});

it("files an informational card without answering and lets only its recipient undo it", async () => {
	const f = await fixture();
	const option = {
		label: "Review",
		consequence: "Files the notice",
		cost: "None",
	};
	const decisionDeck = {
		version: 1,
		kind: "decision",
		classId: "status",
		proposal: "Retry recovered",
		whyNow: "For your information",
		recommendation: "No action needed",
		reversibility: "two_way",
		informational: true,
		blastRadius: "None",
		confidence: null,
		costOfWaiting: "None",
		reasoning: "The second attempt worked",
		options: [
			{ ...option, id: "review", intent: "approve" },
			{ ...option, id: "later", intent: "later" },
		],
	};
	await f.insert(card, "Retry recovered", { decisionDeck }, null);
	await f.insert(
		twin,
		"A payment needs review",
		{
			decisionDeck: { ...decisionDeck, protectedEffects: ["money"] },
		},
		null,
	);
	const input = {
		requestId: card,
		expectedRequestVersion: 1,
		reason: "reviewed" as const,
		note: "Reviewed",
	};
	await expect(retireDeckCard(f.agentContext, input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		retireDeckCard(f.owner, { ...input, requestId: twin }),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	const result = await retireDeckCard(f.owner, input);
	expect(await f.state(card)).toMatchObject({ status: "cancelled" });
	await expect(retireDeckCard(f.owner, input)).rejects.toMatchObject({
		code: "CONFLICT",
	});
	await expect(reviseCardContent(f.other, result.undo)).rejects.toBeDefined();
	await reviseCardContent(f.owner, result.undo);
	expect(await f.state(card)).toMatchObject({ status: "open" });
	expect(await f.state(twin)).toMatchObject({ status: "open" });
});
