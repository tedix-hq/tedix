import { workInteractions } from "@tedix/db/schema/work-interactions";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { createRouterClient } from "@orpc/server";
import { PersonalAgentReceiptSchema } from "@tedix/api-contract/schemas/personal-agent-inbound";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { listWorkActivity } from "@tedix/db/queries/work-items/activity";
import { capturePersonalAgentFinding } from "@tedix/db/queries/personal-agent-inbound";
import { describe, expect, it } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../test/core-postgres";
import { personalAgentInboundRoutes } from "./personal-agent-inbound-routes";
import { personalAgentInboundContractRouter } from "./rpc/routers/personal-agent-inbound";
import type { BaseContext } from "./rpc/orpc";
import { authenticatePersonalAgent } from "./services/personal-agent-inbound";

const org = "11111111-1111-4111-8111-111111111111";
const project = "22222222-2222-4222-8222-222222222222";
const foreignOrg = "33333333-3333-4333-8333-333333333333";
const user = "fictional-luz";
const otherUser = "fictional-river";
const enrollmentInput = { sourceAgentName: "Cedar Scout", projectId: project };
const masterKey = btoa("a".repeat(32));
const finding = {
	externalFindingId: "cedar-001",
	title: "A useful library update",
	body: "Cedar found a release worth reviewing.",
	evidenceUrl: "https://cedar.example/findings/1",
	kind: "fyi" as const,
};

async function setup() {
	const { db, engine, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, org, foreignOrg);
	const createdAt = new Date().toISOString();
	await engine.exec(
		`INSERT INTO tedi_objectives(id,org_id,title,created_at,accountable_owner_type,accountable_owner_id) VALUES('fictional-objective','${org}','Fictional objective','${createdAt}','user','${user}');
		 INSERT INTO projects(id,org_id,key,name,objective_id,created_at) VALUES('${project}','${org}','RESEARCH','Fictional research','fictional-objective','${createdAt}')`,
	);
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		SECRETS_MASTER_KEY: masterKey,
	} as unknown as CloudflareEnv;
	// Each request opens its own core scope, so concurrent deliveries race on
	// separate connections.
	const request = (target: string, init: RequestInit = {}) =>
		withCoreStore(env, () =>
			personalAgentInboundRoutes.request(target, init, env),
		);
	const count = async (table: string) =>
		(await engine.query(`SELECT 1 FROM ${table}`)).rows.length;
	function client(
		userId = user,
		organizationId = org,
		authType = "user",
		permissions = ["os:author"],
	) {
		return createRouterClient(personalAgentInboundContractRouter, {
			context: {
				authType,
				userId,
				organizationId,
				db,
				env,
				headers: new Headers(),
				user: {
					sub: `descope-${userId}`,
					permissions,
					roles: [],
					dct: organizationId,
				},
			} as BaseContext,
		});
	}
	const enroll = () => client().enroll(enrollmentInput);
	const intakeUrl = (id: string, orgId = org, userId = user) =>
		`https://intake.example/${orgId}/${userId}/${id}`;
	function send(
		e: Awaited<ReturnType<typeof enroll>>,
		data: Record<string, string> = finding,
		{ form = false, orgId = org, userId = user, token = e.token } = {},
	) {
		return request(intakeUrl(e.enrollment.id, orgId, userId), {
			method: "POST",
			headers: form
				? { "Content-Type": "application/x-www-form-urlencoded" }
				: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${token}`,
					},
			body: form
				? new URLSearchParams({ ...data, token })
				: JSON.stringify(data),
		});
	}
	return { engine, db, client, enroll, intakeUrl, send, request, count };
}

describe("personal-agent intake", () => {
	it("captures form and webhook findings once and shows them only to the owner", async () => {
		const h = await setup();
		await h.db.insert(organizationMembers).values({
			id: "member",
			organizationId: org,
			userId: user,
			descopeUserId: `descope-${user}`,
			email: "luz@example.test",
			role: "owner",
			status: "active",
		});
		const e = await h.enroll();
		const page = await h.request(h.intakeUrl(e.enrollment.id));
		expect(page.status).toBe(200);
		expect(page.headers.get("Content-Security-Policy")).toContain(
			"form-action 'self'",
		);
		expect((await h.send(e, finding, { form: true })).status).toBe(200);
		const replay = await h.send(e, { ...finding, kind: "proposal" });
		expect(replay.status).toBe(200);
		expect(PersonalAgentReceiptSchema.parse(await replay.json())).toMatchObject(
			{
				externalFindingId: finding.externalFindingId,
				duplicate: true,
			},
		);

		const proposal = {
			...finding,
			kind: "proposal",
			externalFindingId: "proposal-1",
		};
		const deliveries = await Promise.all([
			h.send(e, proposal),
			h.send(e, proposal),
		]);
		expect(deliveries.map((response) => response.status).sort()).toEqual([
			200, 201,
		]);
		const [first, second] = await Promise.all(
			deliveries.map(async (response) =>
				PersonalAgentReceiptSchema.parse(await response.json()),
			),
		);
		expect(first.workItemId).toBe(second.workItemId);
		expect(await h.db.select().from(workInteractions)).toMatchObject([
			{
				workItemId: first.workItemId,
				targetId: user,
				metadata: {
					decisionDeck: { kind: "proposal", classId: "personal.proposal" },
				},
			},
		]);

		const { events } = await listWorkActivity(h.db, {
			orgId: org,
			viewerUserId: user,
		});
		expect(events).toHaveLength(2);
		for (const event of events) {
			expect(event).toMatchObject({
				authorType: "system",
				personalAgentContribution: {
					sourceAgentId: e.enrollment.id,
					sourceAgentName: enrollmentInput.sourceAgentName,
					representedUserId: user,
				},
			});
		}
		for (const viewer of [
			{ orgId: org, viewerUserId: otherUser },
			{ orgId: foreignOrg, viewerUserId: user },
		]) {
			expect((await listWorkActivity(h.db, viewer)).events).toEqual([]);
		}
		expect(
			(await h.engine.query("SELECT disposition FROM work_items")).rows,
		).toEqual([{ disposition: "proposed" }, { disposition: "proposed" }]);
		expect(await h.count("work_attempts")).toBe(0);
	});

	it("rejects unauthorized enrollment, revocation, and finding submissions", async () => {
		const h = await setup();
		const e = await h.enroll();
		for (const options of [
			{ token: "x".repeat(64) },
			{ orgId: foreignOrg },
			{ userId: otherUser },
		]) {
			expect((await h.send(e, finding, options)).status).toBe(401);
		}
		await expect(
			h.client(otherUser).revoke({ id: e.enrollment.id }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			h.client(user, foreignOrg).enroll(enrollmentInput),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		for (const client of [
			h.client(user, org, "tedi"),
			h.client(user, org, "user", []),
		]) {
			await expect(client.enroll(enrollmentInput)).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		expect(JSON.stringify(await h.client().list({}))).not.toContain(e.token);
		const [secret] = (
			await h.engine.query<{ encrypted_value: string }>(
				"SELECT encrypted_value FROM organization_secrets",
			)
		).rows;
		expect(secret?.encrypted_value).toEqual(expect.any(String));
		expect(secret?.encrypted_value).not.toContain(e.token);

		await h.client().revoke({ id: e.enrollment.id });
		expect((await h.send(e)).status).toBe(401);
		expect(await h.count("work_items")).toBe(0);
	});

	it("blocks capture if the enrollment is revoked after credential verification", async () => {
		const h = await setup();
		const e = await h.enroll();
		const verified = await authenticatePersonalAgent(h.db, masterKey, {
			orgId: org,
			userId: user,
			enrollmentId: e.enrollment.id,
			token: e.token,
		});
		await h.client().revoke({ id: e.enrollment.id });
		expect(
			await capturePersonalAgentFinding(h.db, {
				...verified,
				finding,
				sourceIntentId: "new-after-revoke",
				contribution: {
					sourceAgentId: e.enrollment.id,
					sourceAgentName: enrollmentInput.sourceAgentName,
					representedUserId: user,
					sourceChannel: "webhook",
					capturedAt: new Date().toISOString(),
					evidenceUrl: finding.evidenceUrl,
					externalFindingId: finding.externalFindingId,
					kind: finding.kind,
				},
			}),
		).toBeNull();
		expect(await h.count("work_events")).toBe(0);
	});

	it("bounds untrusted submissions and rejects identity or action fields without writing", async () => {
		const h = await setup();
		const e = await h.enroll();
		expect(
			(await h.send(e, { ...finding, representedUserId: otherUser })).status,
		).toBe(400);
		expect((await h.send(e, { ...finding, action: "send_email" })).status).toBe(
			400,
		);
		expect(
			(await h.send(e, { ...finding, body: "x".repeat(17000) })).status,
		).toBe(413);
		const insecure = await h.request(
			h.intakeUrl(e.enrollment.id).replace("https:", "http:"),
		);
		expect(insecure.status).toBe(400);
		expect(await h.count("work_items")).toBe(0);
	});
});
