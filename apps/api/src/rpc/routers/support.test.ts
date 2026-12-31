import { clearExpiredSupportDiagnostics } from "@tedix/db/queries/support/tickets";
import { organizationMembers } from "@tedix/db/schema-pg/tables/access";
import { tedis } from "@tedix/db/schema-pg/tables/tedis";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import {
	SupportConfigurationSchema,
	SupportReportSchema,
} from "@tedix/api-contract/schemas/support";
import {
	redactSupportReport,
	supportPayloadDigest,
} from "@tedix/api-contract/utils/support-report";
import { putSupportConfiguration } from "@tedix/db/queries/support/configuration";
import { supportContractRouter } from "./support";
import {
	supportReplyPublishVersion,
	syncSupportDraftFromCard,
} from "../../services/support-draft-decision";
import type { BaseContext } from "../orpc";
const tenant = "11111111-1111-4111-8111-111111111111",
	platform = "22222222-2222-4222-8222-222222222222",
	worker = "33333333-3333-4333-8333-333333333333";
const asWorker = {
	authType: "tedi",
	user: undefined,
	userId: undefined,
	serviceAccount: { clientId: "support-test" },
	organizationId: platform,
	tediId: worker,
	tediScopes: ["mcp:work.read", "mcp:work.write"],
} satisfies Partial<BaseContext>;
const asAdmin = {
	organizationId: platform,
	userId: "admin",
	user: { sub: "admin" },
} satisfies Partial<BaseContext>;
const answer = {
	body: "Follow the connection guide",
	evidence: ["https://docs.example.invalid/connect"],
	nextStep: "Try the first read",
};
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Tenant', 'tenant'), ($2, 'Platform', 'platform')",
		[tenant, platform],
	);
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: worker,
		organizationId: platform,
		name: "Support",
		slug: "support",
	});
	await db.insert(organizationMembers).values({
		id: "admin-membership",
		organizationId: platform,
		userId: "admin",
		email: "admin@acme.test",
		role: "owner",
		status: "active",
	});
	await putSupportConfiguration(
		db,
		SupportConfigurationSchema.parse({
			platformOrgId: platform,
			supportTediId: worker,
			adminUserId: "admin",
		}),
		new Date().toISOString(),
	);
	const context = (overrides: Partial<BaseContext> = {}) =>
		({
			db,
			env: {},
			headers: new Headers(),
			authType: "user",
			organizationId: tenant,
			userId: "reporter",
			user: { sub: "reporter" },
			...overrides,
		}) as BaseContext;
	const client = (overrides: Partial<BaseContext> = {}) =>
		createRouterClient(supportContractRouter, { context: context(overrides) });
	return { engine, client, context };
}
async function request() {
	const report = redactSupportReport(
		SupportReportSchema.parse({
			title: "How do I connect?",
			expected: "Connect",
			actual: "A safe error",
			observedAt: "2026-10-17T10:00:00Z",
			origin: "agent",
		}),
	);
	return {
		idempotencyKey: "request-1",
		report,
		consent: {
			approved: true as const,
			reference: "explicit user instruction",
			payloadDigest: await supportPayloadDigest(report),
		},
	};
}
describe("Support intake authorization and human publication", () => {
	it("limits diagnostics to consented, unexpired staff reads and keeps both Work copies clean", async () => {
		const { client, engine, context } = await fixture();
		const input = await request();
		const diagnostics = {
			expiresAt: new Date(Date.now() + 73 * 3600000).toISOString(),
			online: true,
			cookiesEnabled: false,
			layout: "compact" as const,
			failedRequests: 3,
		};
		input.report.diagnostics = diagnostics;
		input.consent.payloadDigest = await supportPayloadDigest(input.report);
		await expect(client().file(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		diagnostics.expiresAt = new Date(Date.now() + 3600000).toISOString();
		input.consent.payloadDigest = await supportPayloadDigest(input.report);
		const { ticketId } = await client().file(input);
		const staff = client(asWorker);
		expect(await clearExpiredSupportDiagnostics(context().db, platform)).toBe(
			0,
		);
		expect((await staff.get({ ticketId })).report.diagnostics).toEqual(
			diagnostics,
		);
		expect((await staff.queue({}))[0]?.report.diagnostics).toBeUndefined();
		await expect(client().get({ ticketId })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		const copies = (await engine.query("SELECT description FROM work_items"))
			.rows;
		expect(copies).toHaveLength(2);
		expect(JSON.stringify(copies)).not.toContain("cookiesEnabled");
		await engine.query(
			"UPDATE support_tickets SET report=jsonb_set(report,'{diagnostics,expiresAt}',to_jsonb('2000-01-01T00:00:00Z'::text))",
		);
		expect((await staff.get({ ticketId })).report.diagnostics).toBeUndefined();
		expect(await clearExpiredSupportDiagnostics(context().db, tenant)).toBe(0);
		expect(await clearExpiredSupportDiagnostics(context().db, platform)).toBe(
			1,
		);
		const { diagnostics: _expired, ...permanent } = input.report;
		expect(
			(await engine.query("SELECT report FROM support_tickets")).rows[0],
		).toEqual({ report: permanent });
	});

	it("returns a safe client error when redaction expands a report past its limits", async () => {
		const { client, engine } = await fixture();
		const input = await request();
		await expect(
			client().file({
				...input,
				report: {
					...input.report,
					title: ["a", "b.test "].join("@").repeat(22),
				},
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message:
				"Redacted support report is invalid: title. Preview and approve a valid redacted report.",
		});
		expect(
			(await engine.query("SELECT count(*)::int AS n FROM support_tickets"))
				.rows,
		).toEqual([{ n: 0 }]);
	});
	it("returns a conflict for an inactive Support project", async () => {
		const { client, engine } = await fixture();
		await engine.query(
			`INSERT INTO projects (id,org_id,key,name,status,created_at)
			 VALUES ('paused-project',$1,'SUPPORT','Support','paused','2026-10-17T10:00:00Z')`,
			[tenant],
		);
		await expect(client().file(await request())).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Support project is unavailable"),
		});
	});
	it("returns a conflict for malformed saved configuration", async () => {
		const { client, engine } = await fixture();
		await engine.query("UPDATE support_configuration SET configuration = $1", [
			{ enabled: true },
		]);
		await expect(client().file(await request())).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Support configuration is invalid"),
		});
	});
	it("rejects changed/unapproved payloads and cross-tenant or other-reporter status reads", async () => {
		const { client } = await fixture(),
			input = await request();
		await expect(
			client().file({
				...input,
				report: { ...input.report, actual: "new data" },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		const receipt = await client().file(input);
		expect(receipt.mirrorDelivery).toBe("delivered");
		expect(await client().file(input)).toEqual(receipt);
		for (const override of [
			{ organizationId: platform },
			{ userId: "another-user", user: { sub: "another-user" } },
		])
			await expect(
				client(override).status({ ticketId: receipt.ticketId }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(client().queue({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
	it("makes the reporter the accountable owner, uses the Support project's owner when it has one, and leaves an ownerless report in triage", async () => {
		const { client, engine } = await fixture(),
			input = await request();
		const source = async (workItemId: string) =>
			(
				await engine.query(
					`SELECT disposition, accountable_owner_type AS "ownerType", accountable_owner_id AS "ownerId",
					        project_id IS NOT NULL AS "hasProject" FROM work_items WHERE id = $1`,
					[workItemId],
				)
			).rows[0];
		const byPerson = await client().file(input);
		expect(await source(byPerson.workItemId)).toEqual({
			disposition: "accepted",
			ownerType: "user",
			ownerId: "reporter",
			hasProject: true,
		});
		// A key with nobody behind it names no owner: the ticket is recorded and
		// its Work Item waits in triage.
		const key = {
			authType: "apikey" as const,
			userId: undefined,
			user: undefined,
			apiKey: { id: "key-1", scopes: ["mcp:work.write"] },
		} as unknown as Partial<BaseContext>;
		const byKey = await client(key).file({
			...input,
			idempotencyKey: "request-2",
		});
		expect(await source(byKey.workItemId)).toEqual({
			disposition: "proposed",
			ownerType: null,
			ownerId: null,
			hasProject: true,
		});
		await engine.query(
			"UPDATE projects SET owner_user_id = $1 WHERE org_id = $2",
			["support-owner", tenant],
		);
		const withProjectOwner = await client(key).file({
			...input,
			idempotencyKey: "request-3",
		});
		expect(await source(withProjectOwner.workItemId)).toEqual({
			disposition: "accepted",
			ownerType: "user",
			ownerId: "support-owner",
			hasProject: true,
		});
	});
	it("carries a German report through private drafting, human publication and reporter status", async () => {
		const { client, engine } = await fixture();
		const input = await request();
		input.report.language = "de";
		input.report.title = "Die Verbindung klappt nicht";
		await expect(client().file(input)).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message:
				"Öffne die Vorschau erneut und bestätige genau den Bericht, der dort angezeigt wird.",
		});
		input.consent.payloadDigest = await supportPayloadDigest(input.report);
		const receipt = await client().file(input);
		expect(receipt.language).toBe("de");
		await expect(
			client(asAdmin).publish({
				ticketId: receipt.ticketId,
				expectedVersion: 1,
				idempotencyKey: "publish",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "No reviewed draft exists",
		});
		const edit = {
			ticketId: receipt.ticketId,
			expectedVersion: 1,
			idempotencyKey: "answer-1",
			answer: {
				...answer,
				body: "Folge der Anleitung zur Verbindung.",
				nextStep: "Versuche den ersten Lesezugriff.",
			},
		};
		await expect(
			client({
				...asWorker,
				tediId: "44444444-4444-4444-8444-444444444444",
			}).draft(edit),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const drafted = await client(asWorker).draft(edit);
		expect(drafted.report.language).toBe("de");
		expect(drafted.draft?.body).toBe(edit.answer.body);
		const [card] = (
			await engine.query<{
				target_id: string;
				metadata: { decisionDeck: { options: { effect: unknown }[] } };
			}>("SELECT target_id, metadata FROM work_interactions")
		).rows;
		expect(card?.target_id).toBe("admin");
		expect(card?.metadata.decisionDeck.options[0]?.effect).toEqual({
			kind: "publish_support",
			ticketId: receipt.ticketId,
			expectedVersion: 2,
		});
		await client(asWorker).draft(edit);
		expect(
			(await engine.query("SELECT count(*)::int AS n FROM work_interactions"))
				.rows[0]?.n,
		).toBe(1);
		const privateStatus = await client().status({ ticketId: receipt.ticketId });
		expect(privateStatus.publicUpdates).toEqual([]);
		expect(privateStatus.status).toBe("in-progress");
		expect(privateStatus).not.toHaveProperty("draft");
		await expect(
			client(asWorker).publish({
				ticketId: receipt.ticketId,
				expectedVersion: 2,
				idempotencyKey: "publish",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			client({ ...asAdmin, externalAgentPrincipalId: "local-agent" }).publish({
				ticketId: receipt.ticketId,
				expectedVersion: 2,
				idempotencyKey: "publish",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const published = await client(asAdmin).publish({
			ticketId: receipt.ticketId,
			expectedVersion: 2,
			idempotencyKey: "publish",
		});
		expect(published.status).toBe("answered");
		const status = await client().status({ ticketId: receipt.ticketId });
		expect(status.language).toBe("de");
		expect(status.publicUpdates[0]).toMatchObject(edit.answer);
		await expect(
			client(asWorker).draft({ ...edit, idempotencyKey: "stale" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const retest = await client().file({
			...input,
			ticketId: receipt.ticketId,
			expectedVersion: 3,
			idempotencyKey: "retest",
			retest: "unblocked",
		});
		expect(retest.status).toBe("resolved");
		expect(retest.language).toBe("de");
		expect(retest.reporterVerification).toBe("unblocked");
	});

	it("carries a rewritten reply card into the ticket draft so Publish sends what the card shows", async () => {
		const { client, engine, context } = await fixture(),
			receipt = await client().file(await request());
		await client(asWorker).draft({
			ticketId: receipt.ticketId,
			expectedVersion: 1,
			idempotencyKey: "answer-1",
			answer,
		});
		const [row] = (
			await engine.query<{
				org_id: string;
				metadata: {
					decisionDeck: {
						options: {
							effect: {
								kind: "publish_support";
								ticketId: string;
								expectedVersion: number;
							};
						}[];
					};
				};
			}>("SELECT org_id, metadata FROM work_interactions")
		).rows;
		if (!row) throw new Error("Support draft card was not stored");
		const card = (cardContent?: string) => ({
			orgId: row.org_id,
			metadata: {
				...row.metadata,
				...(cardContent ? { cardContent } : {}),
			},
		});
		const effect = card().metadata.decisionDeck.options[0]!.effect;
		const rewrite = (from: string | undefined, body: string, key: string) =>
			syncSupportDraftFromCard(context(asWorker), card(from), body, {
				key,
				actorType: "tedi",
				actorId: worker,
			});
		await rewrite(undefined, "Short new answer", "card-revision:2");
		await rewrite("Short new answer", "Shorter", "card-revision:3");
		const version = await supportReplyPublishVersion(
			context(asWorker),
			card("Shorter"),
			effect,
		);
		expect(version).toBe(4);
		// A ticket draft changed by someone else keeps the card's own, stale version.
		expect(
			await supportReplyPublishVersion(
				context(asWorker),
				card("Something else"),
				effect,
			),
		).toBe(2);
		await client(asAdmin).publish({
			ticketId: receipt.ticketId,
			expectedVersion: version,
			idempotencyKey: "publish",
		});
		expect(
			(await client().status({ ticketId: receipt.ticketId })).publicUpdates[0]
				?.body,
		).toBe("Shorter");
	});
});
