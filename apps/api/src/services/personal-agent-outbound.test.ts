import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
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
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
import { receivePersonalAgentFinding } from "./personal-agent-inbound";
import { reconcilePersonalAgentOutcomes } from "./personal-agent-outbound";

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const agentMember = "33333333-3333-4333-8333-333333333333";
const senderAddress = "44444444-4444-4444-8444-444444444444";
const user = "fictional-luz";

async function setup() {
	const { db, engine, url: databaseUrl } = await migratedCoreFixture();
	await seedCoreOrganizations(db, org);
	await seedCoreTedi(db, org, "fictional-tedi");
	const createdAt = new Date().toISOString();
	await engine.exec(
		`INSERT INTO tedi_objectives(id,org_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES('fictional-objective','${org}','Fictional objective','${createdAt}','user','${user}');
		 INSERT INTO projects(id,org_id,key,name,objective_id,created_at) VALUES('${project}','${org}','RESEARCH','Fictional research','fictional-objective','${createdAt}')`,
	);
	const send = vi.fn().mockResolvedValue({ messageId: "fictional-message" });
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: databaseUrl,
		SECRETS_MASTER_KEY: btoa("a".repeat(32)),
		EMAIL: { send },
	} as unknown as CloudflareEnv;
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
	const { enrollment, token } = await client.enroll({
		sourceAgentName: "Cedar Scout",
		projectId: project,
	});
	const url = `https://intake.example/${org}/${user}/${enrollment.id}/outcomes`;
	function request(target = url, init: RequestInit = {}) {
		return withCoreStore(env, () =>
			personalAgentInboundRoutes.request(
				target,
				{
					...init,
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
				},
				env,
			),
		);
	}
	function configureEmail(memberId = agentMember) {
		return client.configureDelivery({
			id: enrollment.id,
			email: { memberId, senderAddressId: senderAddress },
		});
	}
	async function decideFinding(
		n: number,
		metadata: Record<string, string> = {},
	) {
		const { workItemId } = await receivePersonalAgentFinding(
			db,
			env.SECRETS_MASTER_KEY,
			{
				orgId: org,
				userId: user,
				enrollmentId: enrollment.id,
				token,
				channel: "webhook",
				finding: {
					externalFindingId: `cedar-${n}`,
					title: `Finding ${n}`,
					body: "Review this fictional finding.",
					evidenceUrl: "https://cedar.example/findings",
					kind: "proposal",
				},
			},
		);
		await db.insert(workInteractionResponses).values({
			id: crypto.randomUUID(),
			orgId: org,
			interactionId: workItemId,
			resolvedRequestVersion: 2,
			resolutionFence: crypto.randomUUID(),
			responderType: "user",
			responderId: user,
			body: "Explore",
			responseKind: "answer",
			resolvesRequest: true,
			metadata: {
				cardAction: "explore",
				decisionChoice: "approve",
				...metadata,
			},
			respondedAt: new Date().toISOString(),
		});
	}
	// Its own core scope per run, so two reconcilers race on separate connections.
	const reconcile = () =>
		withCoreStore(env, () => reconcilePersonalAgentOutcomes(coreDb(env), env));
	const comments = async () =>
		(await engine.query("SELECT 1 FROM work_item_comments")).rows.length;
	return {
		engine,
		comments,
		db,
		send,
		client,
		enrollment,
		url,
		request,
		configureEmail,
		decideFinding,
		reconcile,
	};
}

describe("personal-agent outbound", () => {
	it("does not treat automated acknowledgments in the person's name as their decision", async () => {
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
		onTestFinished(() => vi.useRealTimers());
		const h = await setup();
		await h.decideFinding(1, { source: "triage-fyi" });
		await h.decideFinding(2, { draftOutcome: "auto" });
		await h.reconcile();
		// The value window excludes events at its end.
		vi.setSystemTime(Date.now() + 1);
		expect((await h.client.value({}))[0]).toMatchObject({
			findings: 2,
			decisionCards: 2,
			decidedFromCard: 0,
			outcomes: 0,
		});
	});
	it("fences concurrent reconciliation and revocation after source reads", async () => {
		const h = await setup();
		const enrollment = await h.configureEmail();
		await h.decideFinding(1);
		await Promise.all([h.reconcile(), h.reconcile()]);
		expect(h.send).toHaveBeenCalledTimes(1);
		const [row] = await listPersonalAgentOutcomes(h.db, {
			orgId: org,
			userId: user,
			enrollmentId: enrollment.id,
		});
		const outcome = PersonalAgentOutcomeSchema.parse(row!.payload);
		await h.client.revoke({ id: enrollment.id });
		const late = { ...outcome, id: `${outcome.id}:late` };
		await recordPersonalAgentOutcome(h.db, org, late);
		expect(await claimPersonalAgentEmail(h.db, enrollment, late)).toBe(false);
		expect(await h.comments()).toBe(1);
	});
	it("skips a stored outcome that fails the schema and still advances the cursor past it", async () => {
		const h = await setup();
		for (const n of [1, 2]) await h.decideFinding(n);
		await h.reconcile();
		const last = (
			await h.engine.query<{ sequence: number }>(
				"SELECT max(sequence)::int AS sequence FROM work_events WHERE event_type='personal_agent.outcome_recorded'",
			)
		).rows[0]!.sequence;
		await h.engine.query(
			`UPDATE work_events SET payload=jsonb_set(payload,'{decidedAt}','"not a date"') WHERE sequence=$1`,
			[last],
		);
		const res = await h.request();
		const body = (await res.json()) as {
			outcomes: { sequence: number }[];
			nextCursor: number;
		};
		expect(body.outcomes).toHaveLength(1);
		expect(body.outcomes[0]!.sequence).toBeLessThan(last);
		expect(body.nextCursor).toBe(last);
	});
	it("scopes polling, acknowledgments, email and value to the enrollment and rejects revoked tokens", async () => {
		const h = await setup();
		await h.decideFinding(1);
		await h.reconcile();
		for (const url of [
			h.url.replace(org, crypto.randomUUID()),
			h.url.replace(user, "fictional-other"),
			h.url.replace(h.enrollment.id, crypto.randomUUID()),
		]) {
			expect((await h.request(url)).status).toBe(401);
		}
		await expect(h.configureEmail(crypto.randomUUID())).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		const missing = await h.request(`${h.url}/ack`, {
			method: "POST",
			body: JSON.stringify({ outcomeId: "foreign" }),
		});
		expect(missing.status).toBe(404);
		await h.client.revoke({ id: h.enrollment.id });
		expect((await h.request()).status).toBe(401);
		expect(
			await getPersonalAgentValue(
				h.db,
				{ ...h.enrollment, orgId: crypto.randomUUID() },
				"2000-01-01T00:00:00.000Z",
				"2100-01-01T00:00:00.000Z",
			),
		).toMatchObject({ findings: 0 });
	});

	it("does not retry an ambiguous email error, and leaves the durable comment and poll record available", async () => {
		const h = await setup();
		await h.configureEmail();
		h.send.mockRejectedValue(
			new Error("fictional network failure after acceptance"),
		);
		await h.decideFinding(1);
		await h.reconcile();
		await h.reconcile();
		expect(h.send).toHaveBeenCalledTimes(1);
		expect(await (await h.request()).json()).toMatchObject({
			outcomes: [
				{
					outcome: { externalFindingId: "cedar-1" },
					delivery: { email: "sending_or_unknown" },
				},
			],
		});
		expect(await h.comments()).toBe(1);
	});
});
