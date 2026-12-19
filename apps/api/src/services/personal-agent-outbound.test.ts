import { createRouterClient } from "@orpc/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { workInteractionResponses } from "@tedix/db/schema/work-interactions";
import { tediEmailAddresses } from "@tedix/db/schema/tedi-email";
import {
	listPersonalAgentOutcomes,
	recordPersonalAgentOutcome,
} from "@tedix/db/queries/personal-agent-outbound/outcomes";
import { claimPersonalAgentEmail } from "@tedix/db/queries/personal-agent-outbound/email";
import { getPersonalAgentValue } from "@tedix/db/queries/personal-agent-outbound/value";
import { PersonalAgentOutcomeSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { personalAgentInboundContractRouter } from "../rpc/routers/personal-agent-inbound";
import { personalAgentInboundRoutes } from "../personal-agent-inbound-routes";
import type { BaseContext } from "../rpc/orpc";
import { receivePersonalAgentFinding } from "./personal-agent-inbound";
import { reconcilePersonalAgentOutcomes } from "./personal-agent-outbound";

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const agentMember = "33333333-3333-4333-8333-333333333333";
const senderAddress = "44444444-4444-4444-8444-444444444444";
const user = "fictional-luz";

async function setup() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite
		.prepare(
			"INSERT INTO projects(id,org_id,key,name,objective_id,created_at) VALUES(?,?,?,'Fictional research','fictional-objective',?)",
		)
		.run(project, org, "RESEARCH", new Date().toISOString());
	const send = vi.fn().mockResolvedValue({ messageId: "fictional-message" });
	const env = {
		DB: createD1Facade(sqlite),
		SECRETS_MASTER_KEY: btoa("a".repeat(32)),
		EMAIL: { send },
	} as unknown as CloudflareEnv;
	const db = createDbClient(env.DB);
	await db.insert(organizationMembers).values([
		{
			id: crypto.randomUUID(),
			organizationId: org,
			userId: user,
			descopeUserId: user,
			email: "luz@example.test",
			role: "owner",
			status: "active",
		},
		{
			id: agentMember,
			organizationId: org,
			userId: "fictional-cedar",
			descopeUserId: "cedar",
			email: "cedar@example.test",
			kind: "external_agent",
			representedUserId: user,
			role: "member",
			status: "active",
		},
	]);
	await db.insert(tediEmailAddresses).values({
		id: senderAddress,
		organizationId: org,
		tediId: "fictional-tedi",
		address: "scout@example.test",
		localPart: "scout",
		domain: "example.test",
		kind: "primary",
		status: "active",
		createdBy: "system",
	});
	const client = createRouterClient(personalAgentInboundContractRouter, {
		context: {
			authType: "user",
			userId: user,
			organizationId: org,
			db,
			env,
			headers: new Headers(),
			user: { sub: user, permissions: ["os:author"], roles: [], dct: org },
		} as BaseContext,
	});
	const e = await client.enroll({
		sourceAgentName: "Cedar Scout",
		projectId: project,
	});
	const url = `https://intake.example/${org}/${user}/${e.enrollment.id}/outcomes`;
	const headers = {
		Authorization: `Bearer ${e.token}`,
		"Content-Type": "application/json",
	};
	async function finding(n: number, kind: "proposal" | "fyi" = "proposal") {
		return receivePersonalAgentFinding(db, env.SECRETS_MASTER_KEY, {
			orgId: org,
			userId: user,
			enrollmentId: e.enrollment.id,
			token: e.token,
			channel: "webhook",
			finding: {
				externalFindingId: `cedar-${n}`,
				title: `Finding ${n}`,
				body: "Review this fictional finding.",
				evidenceUrl: "https://cedar.example/findings",
				kind,
			},
		});
	}
	async function decide(
		workItemId: string,
		metadata: Record<string, string> = {
			cardAction: "explore",
			decisionChoice: "approve",
		},
		responderId = user,
	) {
		const id = crypto.randomUUID();
		await db.insert(workInteractionResponses).values({
			id,
			orgId: org,
			interactionId: workItemId,
			resolvedRequestVersion: 2,
			resolutionFence: crypto.randomUUID(),
			responderType: "user",
			responderId,
			body: "Explore",
			responseKind: "answer",
			resolvesRequest: true,
			metadata,
			respondedAt: new Date().toISOString(),
		});
		return id;
	}
	return { sqlite, db, env, send, client, e, url, headers, finding, decide };
}

/**
 * The value summary reads a half-open window ending at `new Date()`. Only
 * `Date` is faked, so each test controls when that end moves past the last
 * recorded event instead of sleeping and hoping the wall clock ticked.
 */
function moveWindowEndPastRecordedEvents() {
	vi.setSystemTime(Date.now() + 1);
}

describe("personal-agent outbound", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("does not treat automated acknowledgments in the person's name as their decision", async () => {
		const h = await setup();
		try {
			for (const [n, metadata] of [
				[
					1,
					{
						source: "triage-fyi",
						cardAction: "explore",
						decisionChoice: "approve",
					},
				],
				[
					2,
					{
						draftOutcome: "auto",
						cardAction: "explore",
						decisionChoice: "approve",
					},
				],
			] as const) {
				const receipt = await h.finding(n);
				await h.decide(receipt.workItemId, metadata);
			}
			await reconcilePersonalAgentOutcomes(h.db, h.env);
			expect(
				await listPersonalAgentOutcomes(h.db, {
					orgId: org,
					userId: user,
					enrollmentId: h.e.enrollment.id,
				}),
			).toEqual([]);
			moveWindowEndPastRecordedEvents();
			expect((await h.client.value({}))[0]).toMatchObject({
				findings: 2,
				decisionCards: 2,
				decidedFromCard: 0,
				outcomes: 0,
			});
			expect(h.send).not.toHaveBeenCalled();
		} finally {
			h.sqlite.close();
		}
	});
	it("fences concurrent reconciliation and revocation after source reads", async () => {
		const h = await setup();
		try {
			const enrollment = await h.client.configureDelivery({
				id: h.e.enrollment.id,
				email: { memberId: agentMember, senderAddressId: senderAddress },
			});
			const receipt = await h.finding(1);
			await h.decide(receipt.workItemId);
			await Promise.all([
				reconcilePersonalAgentOutcomes(h.db, h.env),
				reconcilePersonalAgentOutcomes(h.db, h.env),
			]);
			expect(h.send).toHaveBeenCalledTimes(1);
			const [row] = await listPersonalAgentOutcomes(h.db, {
				orgId: org,
				userId: user,
				enrollmentId: h.e.enrollment.id,
			});
			const outcome = PersonalAgentOutcomeSchema.parse(row!.payload);
			await h.client.revoke({ id: h.e.enrollment.id });
			const late = { ...outcome, id: `${outcome.id}:late` };
			await recordPersonalAgentOutcome(h.db, org, late);
			expect(await claimPersonalAgentEmail(h.db, enrollment, late)).toBe(false);
			expect(
				h.sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get(),
			).toEqual({ n: 1 });
		} finally {
			h.sqlite.close();
		}
	});
	it("skips a stored outcome that fails the schema and still advances the cursor past it", async () => {
		const h = await setup();
		try {
			for (const n of [1, 2]) await h.decide((await h.finding(n)).workItemId);
			await reconcilePersonalAgentOutcomes(h.db, {});
			const { sequence: last } = h.sqlite
				.prepare(
					"SELECT max(sequence) AS sequence FROM work_events WHERE event_type='personal_agent.outcome_recorded'",
				)
				.get() as { sequence: number };
			h.sqlite
				.prepare(
					"UPDATE work_events SET payload=json_set(payload,'$.decidedAt','not a date') WHERE sequence=?",
				)
				.run(last);
			const res = await personalAgentInboundRoutes.request(
				h.url,
				{ headers: h.headers },
				h.env,
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				outcomes: { sequence: number }[];
				nextCursor: number;
			};
			expect(body.outcomes).toHaveLength(1);
			expect(body.outcomes[0]!.sequence).toBeLessThan(last);
			expect(body.nextCursor).toBe(last);
		} finally {
			h.sqlite.close();
		}
	});
	it("denies cross-enrollment/tenant polling, acknowledgment and revocation, and refuses arbitrary email destinations", async () => {
		const h = await setup();
		try {
			const r = await h.finding(1);
			await h.decide(r.workItemId);
			await reconcilePersonalAgentOutcomes(h.db, {});
			for (const url of [
				h.url.replace(org, crypto.randomUUID()),
				h.url.replace(user, "fictional-other"),
				h.url.replace(h.e.enrollment.id, crypto.randomUUID()),
			])
				expect(
					(
						await personalAgentInboundRoutes.request(
							url,
							{ headers: h.headers },
							h.env,
						)
					).status,
				).toBe(401);
			await expect(
				h.client.configureDelivery({
					id: h.e.enrollment.id,
					email: {
						memberId: crypto.randomUUID(),
						senderAddressId: senderAddress,
					},
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			const missing = await personalAgentInboundRoutes.request(
				`${h.url}/ack`,
				{
					method: "POST",
					headers: h.headers,
					body: JSON.stringify({ outcomeId: "foreign" }),
				},
				h.env,
			);
			expect(missing.status).toBe(404);
			await h.client.revoke({ id: h.e.enrollment.id });
			expect(
				(
					await personalAgentInboundRoutes.request(
						h.url,
						{ headers: h.headers },
						h.env,
					)
				).status,
			).toBe(401);
			expect(
				await getPersonalAgentValue(
					h.db,
					{ ...h.e.enrollment, orgId: crypto.randomUUID() },
					"2000-01-01T00:00:00.000Z",
					"2100-01-01T00:00:00.000Z",
				),
			).toMatchObject({ findings: 0 });
		} finally {
			h.sqlite.close();
		}
	});

	it("does not retry an ambiguous email error, and leaves the durable comment and poll record available", async () => {
		const h = await setup();
		try {
			await h.client.configureDelivery({
				id: h.e.enrollment.id,
				email: { memberId: agentMember, senderAddressId: senderAddress },
			});
			h.send.mockRejectedValue(
				new Error("fictional network failure after acceptance"),
			);
			const r = await h.finding(1);
			await h.decide(r.workItemId);
			await reconcilePersonalAgentOutcomes(h.db, h.env);
			await reconcilePersonalAgentOutcomes(h.db, h.env);
			expect(h.send).toHaveBeenCalledTimes(1);
			expect(
				h.sqlite
					.prepare(
						"SELECT json_extract(payload,'$.status') AS status FROM work_events WHERE event_type='personal_agent.outcome_email'",
					)
					.get(),
			).toEqual({ status: "sending_or_unknown" });
			moveWindowEndPastRecordedEvents();
			expect((await h.client.value({}))[0]).toMatchObject({
				outcomes: 1,
				emailsSent: 0,
				acknowledgedOutcomes: 0,
				remindersAvoided: null,
			});
		} finally {
			h.sqlite.close();
		}
	});
});
