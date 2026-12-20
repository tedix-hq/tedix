import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	listUndeliveredWorkInteractionResponses,
	listWorkInteractionDeliveries,
	recordWorkInteractionDeliveries,
} from "./interaction-deliveries";
import { listWorkInteractionInbox } from "./interaction-inbox";

const USER = { type: "user" as const, id: "user-a" };
const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
const SCOPE = { orgId: "org", actor: USER };
const PENDING = { ...SCOPE, respondedAfter: "2026-10-08T12:00:00.000Z" };

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org');
		INSERT INTO users (id,email) VALUES ('user-a','a@example.test'), ('user-b','b@example.test');
		INSERT INTO work_items (id,org_id,title,created_at,admission_spec_revision)
		VALUES ('work','org','Work','2026-10-07T08:00:00.000Z','test');
		INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,role,status)
		VALUES ('member-a','org','subject-a','user-a','a@example.test','member','active'),
		       ('member-b','org','subject-b','user-b','b@example.test','member','active');
	`);
	const question = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES ($1,'org','work','question',$2,'?','user',$3,'user',$4,'2026-10-07T09:00:00.000Z',$5)`,
			params,
		);
	const answer = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_interaction_responses
		(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at)
		VALUES ($1,'org',$2,2,'fence','user',$3,$4,'answer',true,$5,$6)`,
			params,
		);

	async function seedAnswer(
		key: string,
		{
			userId = USER.id,
			session = { sessionId: SESSION, host: "claude-code" },
			metadata = {},
			subject = "Ship it?",
			body = "Yes, ship",
			respondedAt = "2026-10-09T10:00:00.000Z",
		}: {
			userId?: string;
			session?: { sessionId: string; host: string } | null;
			metadata?: Record<string, string>;
			subject?: string;
			body?: string;
			respondedAt?: string;
		} = {},
	) {
		const interactionId = `q-${key}`;
		await question(interactionId, subject, userId, userId, session ?? {});
		await answer(
			`r-${key}`,
			interactionId,
			userId,
			body,
			metadata,
			respondedAt,
		);
	}

	return { db, seedAnswer };
}

describe("Work interaction delivery ledger", () => {
	it("lists eligible answers oldest first and routes them to the asking session", async () => {
		const { db, seedAnswer } = await fixture();
		await seedAnswer("os");
		await seedAnswer("older", { respondedAt: "2026-10-09T09:30:00.000Z" });
		const chatReply = { source: "user-reply", sessionId: SESSION };
		await seedAnswer("same-chat", { metadata: chatReply });
		await seedAnswer("codex", {
			session: { sessionId: OTHER_SESSION, host: "codex" },
			metadata: chatReply,
			subject: "Retry?",
			body: "Retry once",
			respondedAt: "2026-10-09T10:10:00.000Z",
		});
		await seedAnswer("closed", { metadata: { delivery: "none" } });
		await seedAnswer("plain", { session: null });
		await seedAnswer("other", { userId: "user-b" });
		await seedAnswer("old", { respondedAt: "2026-10-07T10:00:00.000Z" });

		const rows = await listUndeliveredWorkInteractionResponses(db, PENDING);
		expect(rows.map((row) => row.responseId)).toEqual([
			"r-older",
			"r-os",
			"r-codex",
		]);
		expect(
			await listUndeliveredWorkInteractionResponses(db, {
				...PENDING,
				sessionId: OTHER_SESSION,
				host: "codex",
			}),
		).toMatchObject([
			{
				responseId: "r-codex",
				subject: "Retry?",
				body: "Retry once",
				sessionId: OTHER_SESSION,
				host: "codex",
			},
		]);
	});

	it("bounds the number of undelivered answers returned", async () => {
		const { db, seedAnswer } = await fixture();
		for (let index = 0; index < 101; index++)
			await seedAnswer(`answer-${index}`);

		expect(
			await listUndeliveredWorkInteractionResponses(db, {
				...PENDING,
				limit: -1,
			}),
		).toHaveLength(1);
		expect(
			await listUndeliveredWorkInteractionResponses(db, {
				...PENDING,
				limit: 1000,
			}),
		).toHaveLength(100);
	});

	it("shows handoff in the inbox and keeps one delivery through acknowledgement retries", async () => {
		const { db, seedAnswer } = await fixture();
		await seedAnswer("os");
		await seedAnswer("also-delivered");
		await seedAnswer("pending");
		await seedAnswer("other", { userId: "user-b" });

		const deliveredAt = "2026-10-09T11:00:00.000Z";
		const delivered = await recordWorkInteractionDeliveries(db, {
			...SCOPE,
			responseIds: ["r-os", "r-os", "r-also-delivered", "r-other", "missing"],
			via: "handoff",
			acknowledged: false,
			handoffTo: "LEARN",
			handoffRef: "work-2",
			now: deliveredAt,
		});
		expect(delivered.map((row) => row.responseId).sort()).toEqual([
			"r-also-delivered",
			"r-os",
		]);
		const pending = await listUndeliveredWorkInteractionResponses(db, PENDING);
		expect(pending.map((row) => row.responseId)).toEqual(["r-pending"]);

		const page = await listWorkInteractionInbox(db, {
			orgId: SCOPE.orgId,
			targetType: USER.type,
			targetId: USER.id,
			observedAt: "2026-10-09T12:00:00.000Z",
		});
		expect(
			page.data.find((row) => row.request.id === "q-os")?.resolution,
		).toMatchObject({
			id: "r-os",
			deliveredAt,
			deliveredVia: "handoff",
			acknowledgedAt: null,
		});
		expect(
			page.data.find((row) => row.request.id === "q-pending")?.resolution,
		).toMatchObject({ deliveredAt: null });

		const acknowledgedAt = "2026-10-09T11:05:00.000Z";
		const acknowledgement = {
			...SCOPE,
			responseIds: ["r-os"],
			via: "supervisor_resume" as const,
			acknowledged: true,
			now: acknowledgedAt,
		};
		await recordWorkInteractionDeliveries(db, acknowledgement);
		await recordWorkInteractionDeliveries(db, {
			...acknowledgement,
			now: "2026-10-09T11:10:00.000Z",
		});
		expect(
			await listWorkInteractionDeliveries(db, {
				orgId: SCOPE.orgId,
				interactionId: "q-os",
			}),
		).toMatchObject([
			{
				responseId: "r-os",
				deliveredAt,
				deliveredVia: "handoff",
				acknowledgedAt,
				handoffTo: "LEARN",
				handoffRef: "work-2",
			},
		]);
	});
});
