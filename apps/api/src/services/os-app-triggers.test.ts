import { createHmac } from "node:crypto";
import { Hono } from "hono";
import { createRouterClient } from "@orpc/server";
import type { DbClient } from "@tedix/db/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
import { workspaceTestRequest } from "../../test/workspace-test-core";
import {
	osWorkspaces,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import {
	osGadgets,
	osGadgetRevisions,
	osGadgetCode,
	osGadgetCodeBlobs,
	osConnectionSubscriptions,
	osConnectionDeliveries,
} from "@tedix/db/schema/os-gadgets";
import { osGadgetExecutions } from "@tedix/db/schema/os-gadget-executions";
import { organizations } from "@tedix/db/schema/organizations";
import { auditDeliveryOutbox } from "@tedix/db/schema/audit-events";
import { connectionInstances } from "@tedix/db/schema/connection-instances";
import { dispatchConnectionEvents } from "./os-connection-events";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { skillEntries, skillRuns } from "@tedix/db/schema/cognitive";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import { userContext, apiKeyContext } from "../rpc/test-context";
import { createOsAppRuntimeRouter } from "../rpc/routers/os-app-runtime";
import { dispatchDueAppTriggers } from "./os-app-trigger-dispatch";
import { registerWebhookRoutes } from "../http/webhook-routes";
import { runInteractiveAppCall } from "./os-app-triggers";
import { loadAppRuntimeRevision } from "./os-app-runtime-code";
import {
	AppRuntimeTriggerSchema,
	appTriggerDefinition,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { splitOsGadgetCodeRow } from "@tedix/db/queries/os-workspaces/gadget-code";

/** Store an app revision's files the way the product does: a shared blob and a pointer row. */
async function insertGadgetCode(
	db: Pick<DbClient, "insert">,
	row: typeof osGadgetCode.$inferInsert,
) {
	const { blob, code } = await splitOsGadgetCodeRow(row);
	await db.insert(osGadgetCodeBlobs).values(blob).onConflictDoNothing();
	await db.insert(osGadgetCode).values(code);
}

const { computeWorkProgress } = vi.hoisted(() => ({
	computeWorkProgress: vi.fn(async () => ({
		readAt: "2026-10-26T09:30:00.000Z",
		exceptions: [{ id: "w1", title: "Item w1", states: ["stuck"] }],
	})),
}));
vi.mock("./os-app-work-progress", () => ({ computeWorkProgress }));

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const scope = { workspaceId, gadgetId };
const key = "fictional-trigger-key";
const nineUtc = Date.UTC(2026, 9, 26, 9, 0);

const schedule = {
	id: "morning",
	kind: "schedule",
	cron: "0 9 * * *",
	method: "sweep",
	args: ["inbox"],
};
const webhookTrigger = { id: "inbound", kind: "webhook", method: "receive" };
const skillTrigger = {
	id: "scouted",
	kind: "skill",
	slot: "scout",
	method: "review",
};

async function fixture(
	options: {
		author?: string;
		triggers?: unknown[];
		choices?: Record<string, boolean>;
		workGrant?: boolean;
	} = {},
) {
	const { db, url } = await migratedCoreFixture();
	const triggers = options.triggers ?? [schedule];
	const choices = options.choices ?? { morning: true };
	await db
		.insert(organizations)
		.values({ id: "org-1", name: "Fictional Org", slug: "fictional" });
	await db.insert(organizationMembers).values({
		id: "member-1",
		organizationId: "org-1",
		descopeUserId: "user-1",
		email: "one@example.test",
		name: "One",
		role: "member",
		status: "active",
	});
	await db.insert(osWorkspaces).values({
		id: workspaceId,
		organizationId: "org-1",
		name: "Fictional apps",
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osGadgets).values({
		id: gadgetId,
		organizationId: "org-1",
		workspaceId,
		name: "Inbox",
		triggerEnabled: Object.fromEntries(
			triggers.flatMap((raw) => {
				const trigger = AppRuntimeTriggerSchema.parse(raw);
				return Object.hasOwn(choices, trigger.id)
					? [
							[
								trigger.id,
								{
									enabled: choices[trigger.id],
									definition: appTriggerDefinition(trigger),
								},
							],
						]
					: [];
			}),
		),
		currentRevisionId: revisionId,
		hasRuntimeTriggers: true,
		createdByKind: "user",
		createdById: "user-1",
	});
	await db.insert(osGadgetRevisions).values({
		id: revisionId,
		organizationId: "org-1",
		gadgetId,
		revision: 1,
		manifest: JSON.stringify({
			entry: "tedix:runtime/v1",
			capabilities: [],
			config: { version: 1, triggers },
			resourceGrants: [
				{ slot: "sheet", operations: ["outputs.patch"] },
				...(options.workGrant
					? [{ slot: "board", operations: ["work.read"] }]
					: []),
			],
		}),
		createdByKind: "user",
		createdById: options.author ?? "user-1",
		createdAt: "2026-10-01 00:00:00",
	});
	const files = { "server.js": "export class App {}", "client.js": "" };
	await insertGadgetCode(db, {
		revisionId,
		organizationId: "org-1",
		gadgetId,
		files: JSON.stringify(files),
		codeLength: files["server.js"].length,
	});
	const fetch = vi.fn(async (_request: Request) => Response.json({ ok: true }));
	const env = {
		ENVIRONMENT: "development",
		API_URL: "https://api.example.test",
		OS_URL: "https://os.example.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		SECRETS_MASTER_KEY: key,
		TEDI_SERVICE: { fetch: (request: Request) => fetch(request) },
	} as unknown as CloudflareEnv;
	const calls = async () =>
		Promise.all(
			fetch.mock.calls.map(async ([request]) => {
				const body = (await request.clone().json()) as {
					session: string;
					method: string;
					args: unknown[];
				};
				return {
					...body,
					session: await verifyWorkspaceAppSession(key, body.session),
				};
			}),
		);
	const builder = createRouterClient(createOsAppRuntimeRouter(), {
		interceptors: [workspaceTestRequest],
		context: userContext({
			env,
			db,
			permissions: ["os:read", "os:author"],
			sub: "user-1",
		}),
	});
	const dispatchDue = (now: number) =>
		withCoreStore(env, () => dispatchDueAppTriggers(env, now));
	const dispatchConnections = (now: Date) =>
		withCoreStore(env, () => dispatchConnectionEvents(env, now));
	return { db, env, fetch, calls, builder, dispatchDue, dispatchConnections };
}

const interaction = {
	id: "saved",
	kind: "interaction",
	methods: ["save", "reset"],
	method: "sync",
};

async function interactiveInput(f: Awaited<ReturnType<typeof fixture>>) {
	const code = await loadAppRuntimeRevision(
		f.db,
		{ organizationId: "org-1", gadgetId },
		revisionId,
	);
	const session = await mintWorkspaceAppSession(key, {
		organizationId: "org-1",
		workspaceId,
		gadgetId,
		revisionId,
		revision: 1,
		principal: { kind: "user", id: "reviewer" },
		role: "use",
		grants: code.grants,
		config: code.config,
		codeDigest: code.digest,
	});
	return {
		organizationId: "org-1",
		workspaceId,
		gadgetId,
		revisionId,
		code,
		role: "use" as const,
		session: session.token,
		method: "save",
		args: ["private user input"],
		createdBy: { kind: "user" as const, id: "reviewer" },
	};
}

describe("workspace app triggers", () => {
	it("starts an owner-authorized interaction immediately without delaying the saved response", async () => {
		const f = await fixture({ triggers: [interaction] });
		const blocked = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		onTestFinished(() => blocked.resolve());
		f.fetch.mockImplementation(async (request) => {
			const body = (await request.clone().json()) as { method: string };
			if (body.method === "sync") {
				started.resolve();
				await blocked.promise;
			}
			return Response.json({ ok: true });
		});
		const pending: Promise<unknown>[] = [];
		expect(
			await runInteractiveAppCall(f.env, f.db, await interactiveInput(f), (p) =>
				pending.push(p),
			),
		).toEqual({ ok: true });
		await started.promise;
		const calls = await f.calls();
		expect(calls[0]!.session.role).toBe("use");
		expect(calls[1]).toMatchObject({
			method: "sync",
			args: [
				{ kind: "interaction", method: "save", callId: expect.any(String) },
			],
			session: {
				role: "build",
				actorUserId: "user-1",
				principal: { kind: "app_trigger" },
				grants: [{ slot: "sheet", operations: ["outputs.patch"] }],
			},
		});
		expect(JSON.stringify(calls[1]!.args)).not.toContain("private user input");
		blocked.resolve();
		await Promise.all(pending);
		const runs = await f.db.select().from(osGadgetExecutions);
		expect(runs).toHaveLength(2);
		expect(runs.every((r) => r.status === "completed")).toBe(true);
	});

	it.each(["revision", "workspace", "tenant"])(
		"refuses a changed or mismatched %s before owner follow-up",
		async (kind) => {
			const f = await fixture({ triggers: [interaction] });
			const input = await interactiveInput(f);
			if (kind === "revision")
				await f.db
					.update(osGadgets)
					.set({ currentRevisionId: null })
					.where(eq(osGadgets.id, gadgetId));
			if (kind === "workspace")
				input.workspaceId = "44444444-4444-4444-8444-444444444444";
			if (kind === "tenant") {
				await seedCoreOrganizations(f.db, "other-org");
				input.organizationId = "other-org";
			}
			await runInteractiveAppCall(f.env, f.db, input);
			expect(f.fetch).toHaveBeenCalledTimes(1);
		},
	);

	it("cannot borrow grants from a departed author after an interaction", async () => {
		const f = await fixture({ author: "user-gone", triggers: [interaction] });
		await runInteractiveAppCall(f.env, f.db, await interactiveInput(f));
		const calls = await f.calls();
		expect(calls[1]!.session).toMatchObject({ role: "viewer", grants: [] });
		expect(calls[1]!.session.actorUserId).toBeUndefined();
	});

	it("runs a schedule once per fire time after a builder switches it on", async () => {
		const f = await fixture({
			choices: {},
			triggers: [schedule, { ...schedule, id: "constructor" }],
		});
		await f.dispatchDue(nineUtc);
		expect(f.fetch).not.toHaveBeenCalled();
		const clock = vi.spyOn(Date, "now").mockReturnValue(nineUtc - 60_000);
		try {
			await f.builder.setTriggerEnabled({
				...scope,
				triggerId: "morning",
				enabled: true,
			});
		} finally {
			clock.mockRestore();
		}
		expect(await f.dispatchDue(nineUtc)).toMatchObject({
			ran: 1,
			failed: 0,
		});
		await f.dispatchDue(nineUtc);
		await f.dispatchDue(nineUtc + 10 * 60_000);
		expect(await f.calls()).toMatchObject([
			{
				method: "sweep",
				args: [
					"inbox",
					{
						trigger: "morning",
						kind: "schedule",
						firedAt: "2026-10-26T09:00:00.000Z",
					},
				],
				session: {
					principal: { kind: "app_trigger", id: `${gadgetId}:morning` },
					role: "build",
					actorUserId: "user-1",
					actorPermissions: expect.arrayContaining(["os:author"]),
					grants: [{ slot: "sheet", operations: ["outputs.patch"] }],
				},
			},
		]);
		expect((await f.builder.listTriggers(scope)).items).toMatchObject([
			{
				trigger: { id: "morning" },
				enabled: true,
				lastRunAt: expect.any(String),
			},
			{ trigger: { id: "constructor" }, enabled: false, lastRunAt: null },
		]);
		const runs = await f.db.select().from(osGadgetExecutions);
		expect(runs).toMatchObject([
			{
				gadgetId,
				status: "completed",
				createdByKind: "service",
				createdById: "app-trigger:morning",
			},
		]);
		expect(JSON.parse(runs[0]!.policyDecision)).toMatchObject({
			trigger: { id: "morning", kind: "schedule" },
		});
	});

	it("audits a builder switching off a follow-up and refuses machine or mismatched targets", async () => {
		const f = await fixture({ triggers: [interaction] });
		const toggle = { ...scope, triggerId: "saved", enabled: false };
		const machine = createRouterClient(createOsAppRuntimeRouter(), {
			context: apiKeyContext({ db: f.db, env: f.env, scopes: ["apps:write"] }),
			interceptors: [workspaceTestRequest],
		});
		await expect(machine.setTriggerEnabled(toggle)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			f.builder.setTriggerEnabled({ ...toggle, triggerId: "missing" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			f.builder.setTriggerEnabled({
				...toggle,
				workspaceId: crypto.randomUUID(),
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await f.builder.setTriggerEnabled(toggle);
		await runInteractiveAppCall(f.env, f.db, await interactiveInput(f));
		expect(await f.calls()).toMatchObject([{ method: "save" }]);
		expect(await f.db.select().from(auditDeliveryOutbox)).toMatchObject([
			{
				organizationId: "org-1",
				actorId: "user-1",
				actorType: "user",
				action: "os_app.trigger_enabled_changed",
				resourceType: "os_gadget",
				resourceId: gadgetId,
				metadata: { gadgetId, triggerId: "saved", enabled: false },
			},
		]);
	});

	it("turns a switched-on schedule off when a revision changes what it does", async () => {
		const f = await fixture();
		await f.db
			.update(osGadgetRevisions)
			.set({
				manifest: JSON.stringify({
					entry: "tedix:runtime/v1",
					capabilities: [],
					config: {
						version: 1,
						triggers: [{ ...schedule, args: ["everything"] }],
					},
				}),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		await f.dispatchDue(nineUtc);
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it.each(["role", "workspace"])(
		"denies app-local trigger authority after the author's %s access changes",
		async (change) => {
			const f = await fixture();
			if (change === "role")
				await f.db.update(organizationMembers).set({ role: "viewer" });
			else
				await f.db
					.update(osWorkspaces)
					.set({ visibility: "private", ownerUserId: "other-owner" });
			await f.dispatchDue(nineUtc);
			const [call] = await f.calls();
			expect(call!.session).toMatchObject({ role: "viewer", grants: [] });
			expect(call!.session.actorUserId).toBeUndefined();
		},
	);
	it("runs a skill trigger once for each finished run of the slotted skill", async () => {
		const f = await fixture({ triggers: [skillTrigger] });
		await seedSkill(f.db, "skill-1", "tedi-1");
		await f.db.insert(osWorkspaceResources).values({
			id: crypto.randomUUID(),
			organizationId: "org-1",
			workspaceId,
			slot: "scout",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "skill",
			providerResourceId: "skill-1",
			name: "Scout",
			createdByKind: "user",
			createdById: "user-1",
		});
		const run = (id: string, completedAt: string) =>
			f.db.insert(skillRuns).values({
				id,
				organizationId: "org-1",
				skillId: "skill-1",
				tediId: "tedi-1",
				workflowInstanceId: `wf-${id}`,
				runtimeEnvironment: "development",
				status: "completed",
				result: { summary: "3 new threads", cards: 3 },
				startedAt: completedAt,
				completedAt,
			});
		await run("run-old", "2026-09-01T00:00:00.000Z");
		const later = nineUtc + 30 * 60_000;
		// A run finished before the trigger was saved never fires it.
		await f.dispatchDue(later);
		await run("run-1", "2026-10-26T09:20:00.000Z");
		await f.dispatchDue(later);
		await f.dispatchDue(later);
		expect(await f.calls()).toMatchObject([
			{
				method: "review",
				args: [
					{
						trigger: "scouted",
						kind: "skill",
						run: { id: "run-1", status: "completed", cards: 3 },
					},
				],
			},
		]);
	});

	it.each([
		{ reason: "switched off", options: { choices: { attention: false } } },
		{ reason: "missing its grant", options: { workGrant: false } },
		{ reason: "saved by a departed author", options: { author: "user-gone" } },
	])(
		"does not read or dispatch Work when the trigger is $reason",
		async ({ options }) => {
			computeWorkProgress.mockClear();
			const f = await fixture({
				triggers: [
					{
						id: "attention",
						kind: "work",
						slot: "board",
						when: ["stuck"],
						method: "triage",
					},
				],
				choices: {},
				workGrant: true,
				...options,
			});
			await f.db.insert(osWorkspaceResources).values({
				id: crypto.randomUUID(),
				organizationId: "org-1",
				workspaceId,
				slot: "board",
				providerId: "tedix",
				connectionScope: "tenant",
				resourceType: "project",
				providerResourceId: "project-1",
				name: "Board",
				createdByKind: "user",
				createdById: "user-1",
			});
			await f.dispatchDue(nineUtc + 30 * 60_000);
			expect(computeWorkProgress).not.toHaveBeenCalled();
			expect(f.fetch).not.toHaveBeenCalled();
		},
	);

	it("issues an audited webhook secret and runs only fresh, correctly signed deliveries", async () => {
		const f = await fixture({
			triggers: [schedule, webhookTrigger, { ...webhookTrigger, id: "other" }],
		});
		const webhook = await f.builder.triggerWebhook({
			...scope,
			triggerId: "inbound",
		});
		expect(new URL(webhook.url).origin).toBe(f.env.API_URL);
		const app = new Hono<{ Bindings: CloudflareEnv }>();
		app.use("*", (_context, next) => withCoreStore(f.env, next));
		registerWebhookRoutes(app);
		const body = JSON.stringify({ subject: "New lead" });
		const sign = (timestamp: number, secret = webhook.secret) =>
			`sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
		const deliver = (
			timestamp: number,
			signature = sign(timestamp),
			target = webhook.url,
		) =>
			app.request(
				target,
				{
					method: "POST",
					body,
					headers: {
						"X-Tedix-Timestamp": String(timestamp),
						"X-Tedix-Signature": signature,
					},
				},
				f.env,
			);
		const now = Math.floor(Date.now() / 1000);
		const first = await deliver(now);
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({ status: "ran" });
		expect(await (await deliver(now)).json()).toMatchObject({
			status: "duplicate",
		});
		expect((await deliver(now, sign(now, "wrong"))).status).toBe(401);
		expect((await deliver(now - 3600)).status).toBe(401);
		expect((await deliver(now + 3600)).status).toBe(401);
		expect(
			(await deliver(now, sign(now), new URL("other", webhook.url).href))
				.status,
		).toBe(401);
		await f.builder.setTriggerEnabled({
			...scope,
			triggerId: "inbound",
			enabled: false,
		});
		expect((await deliver(now + 1)).status).toBe(409);
		expect(await f.calls()).toMatchObject([
			{
				method: "receive",
				args: [
					{
						trigger: "inbound",
						kind: "webhook",
						body: { subject: "New lead" },
					},
				],
			},
		]);
		await expect(
			f.builder.triggerWebhook({ ...scope, triggerId: "morning" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await f.db
			.update(osGadgets)
			.set({ status: "archived" })
			.where(eq(osGadgets.id, gadgetId));
		await expect(
			f.builder.triggerWebhook({ ...scope, triggerId: "inbound" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const events = await f.db.select().from(auditDeliveryOutbox);
		expect(
			events.filter(
				(event) => event.action === "os_app.trigger_webhook_secret_issued",
			),
		).toMatchObject([
			{
				organizationId: "org-1",
				actorId: "user-1",
				actorType: "user",
				action: "os_app.trigger_webhook_secret_issued",
				resourceType: "os_gadget",
				resourceId: gadgetId,
				metadata: { gadgetId, triggerId: "inbound" },
			},
		]);
		expect(JSON.stringify(events)).not.toContain(webhook.secret);
	});
});

/** Seed a tenant connection whose completed poll run produced one event for the app. */
async function seedSkill(db: DbClient, id: string, tediId: string) {
	await seedCoreTedi(db, "org-1", tediId);
	await db.insert(skillEntries).values({
		id,
		organizationId: "org-1",
		tediId,
		title: id,
		content: "Fictional example",
	});
}

async function seedConnectionEvent(f: Awaited<ReturnType<typeof fixture>>) {
	await seedSkill(f.db, "poll-skill", "sample-tedi");
	await f.db.insert(connectionInstances).values({
		id: "connection-1",
		organizationId: "org-1",
		ownerUserId: "user-1",
		providerId: "reddit",
		label: "Example poller",
		tokenIds: [],
		createdAt: new Date(nineUtc).toISOString(),
		updatedAt: new Date(nineUtc).toISOString(),
	});
	await f.db.insert(osWorkspaceResources).values({
		id: "connection-resource-1",
		organizationId: "org-1",
		workspaceId,
		name: "Example poll feed",
		slot: "feed",
		providerId: "reddit",
		connectionScope: "tenant",
		connectionInstanceId: "connection-1",
		resourceType: "feed",
		providerResourceId: "sample-feed",
		createdByKind: "user",
		createdById: "user-1",
	});
	await f.db.insert(osConnectionSubscriptions).values({
		id: "subscription-1",
		organizationId: "org-1",
		gadgetId,
		connectionInstanceId: "connection-1",
		connectionResourceId: "connection-resource-1",
		eventType: "comment.created",
		pollSkillId: "poll-skill",
		pollCursorAt: new Date(nineUtc - 60_000).toISOString(),
	});
	await f.db.insert(skillRuns).values({
		id: "poll-1",
		organizationId: "org-1",
		skillId: "poll-skill",
		tediId: "sample-tedi",
		workflowInstanceId: "workflow-1",
		runtimeEnvironment: "development",
		status: "completed",
		completedAt: new Date(nineUtc).toISOString(),
		result: {
			events: [
				{
					id: "reddit-comment-1",
					type: "comment.created",
					data: { body: "Test comment" },
				},
			],
		},
	});
}

it("records a denied delivery without sending data to an app missing the connection grant", async () => {
	const f = await fixture();
	await seedConnectionEvent(f);
	await f.dispatchConnections(new Date(nineUtc + 10));
	expect(f.fetch).not.toHaveBeenCalled();
	expect(await f.db.select().from(osGadgetExecutions)).toMatchObject([
		{ status: "failed", grantedCapabilities: "[]" },
	]);
});

it("settles a delivery whose app's current revision is missing instead of retrying it every tick", async () => {
	const f = await fixture();
	await seedConnectionEvent(f);
	await f.db
		.update(osGadgets)
		.set({ currentRevisionId: "missing-revision" })
		.where(eq(osGadgets.id, gadgetId));
	await f.dispatchConnections(new Date(nineUtc + 10));
	expect(f.fetch).not.toHaveBeenCalled();
	expect(await f.db.select().from(osConnectionDeliveries)).toMatchObject([
		{ attempts: 0, nextAttemptAt: null },
	]);
});
