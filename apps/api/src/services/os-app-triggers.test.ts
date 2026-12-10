import { Hono } from "hono";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	osWorkspaces,
	osGadgets,
	osGadgetRevisions,
	osGadgetCode,
	osGadgetCodeBlobs,
	osGadgetExecutions,
	osWorkspaceResources,
	osConnectionDeliveries,
} from "@tedix/db/schema/os-workspaces";
import { organizations } from "@tedix/db/schema/organizations";
import { connectionInstances } from "@tedix/db/schema/connection-instances";
import { workEvents, workItems } from "@tedix/db/schema/work-items";
import { createConnectionSubscription } from "@tedix/db/queries/os-workspaces/connection-subscriptions";
import { dispatchConnectionEvents } from "./os-connection-events";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { skillRuns } from "@tedix/db/schema/cognitive";
import {
	mintWorkspaceAppSession,
	verifyWorkspaceAppSession,
} from "@tedix/auth/workspace-app-session";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi, onTestFinished } from "vite-plus/test";
import { userContext, apiKeyContext } from "../rpc/test-context";
import { createOsAppRuntimeRouter } from "../rpc/routers/os-app-runtime";
import {
	appTriggerExecutionId,
	appTriggerWebhookPath,
	appTriggerWebhookSecret,
	dispatchDueAppTriggers,
	handleAppTriggerWebhook,
	runInteractiveAppCall,
} from "./os-app-triggers";
import { loadAppRuntimeRevision } from "./os-app-runtime-code";
import {
	AppRuntimeTriggerSchema,
	appTriggerDefinition,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { splitOsGadgetCodeRow } from "@tedix/db/queries/os-workspaces/gadget-code";

/** Store an app revision's files the way the product does: a shared blob and a pointer row. */
async function insertGadgetCode(
	db: Pick<ReturnType<typeof createDbClient>, "insert">,
	row: typeof osGadgetCode.$inferInsert,
) {
	const { blob, code } = await splitOsGadgetCodeRow(row);
	await db.insert(osGadgetCodeBlobs).values(blob).onConflictDoNothing();
	await db.insert(osGadgetCode).values(code);
}

const workProgress = vi.hoisted(() => ({
	exceptions: [] as Array<Record<string, unknown>>,
	reads: 0,
}));
vi.mock("./os-app-work-progress", () => ({
	computeWorkProgress: async () => {
		workProgress.reads++;
		return {
			readAt: "2026-10-26T09:30:00.000Z",
			exceptions: workProgress.exceptions,
		};
	},
}));

const workspaceId = "11111111-1111-4111-8111-111111111111";
const gadgetId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const key = "fictional-trigger-key";
const nineUtc = Date.UTC(2026, 9, 26, 9, 0);

const triggers = [
	{
		id: "morning",
		kind: "schedule",
		cron: "0 9 * * *",
		method: "sweep",
		args: ["inbox"],
	},
	{ id: "inbound", kind: "webhook", method: "receive" },
	{ id: "scouted", kind: "skill", slot: "scout", method: "review" },
];

async function fixture(
	options: {
		author?: string;
		triggers?: unknown[];
		choices?: Record<string, boolean>;
		connectionGrant?: boolean;
		workGrant?: boolean;
	} = {},
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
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
			(options.triggers ?? triggers).flatMap((raw) => {
				const trigger = AppRuntimeTriggerSchema.parse(raw);
				const choices = options.choices ?? { morning: true };
				const enabled = choices[trigger.id];
				return !Object.hasOwn(choices, trigger.id) || enabled === undefined
					? []
					: [
							[
								trigger.id,
								{ enabled, definition: appTriggerDefinition(trigger) },
							],
						];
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
			config: { version: 1, triggers: options.triggers ?? triggers },
			resourceGrants: [
				{ slot: "sheet", operations: ["outputs.patch"] },
				...(options.connectionGrant
					? [{ slot: "feed", operations: ["connections.call"] }]
					: []),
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
		DB: facade,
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
	return { db, env, fetch, calls };
}

const interaction = {
	id: "saved",
	kind: "interaction",
	methods: ["save", "reset"],
	method: "sync",
};

async function interactiveInput(
	f: Awaited<ReturnType<typeof fixture>>,
	method = "save",
) {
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
		method,
		args: ["private user input"],
		createdBy: { kind: "user" as const, id: "reviewer" },
	};
}

describe("workspace app triggers", () => {
	it("starts an owner-authorized interaction immediately without delaying the saved response", async () => {
		const f = await fixture({ triggers: [interaction] });
		let release!: () => void;
		let started!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reached = new Promise<void>((resolve) => {
			started = resolve;
		});
		onTestFinished(() => release());
		f.fetch.mockImplementation(async (request) => {
			const body = (await request.clone().json()) as { method: string };
			if (body.method === "sync") {
				started();
				await blocked;
			}
			return Response.json({ ok: true });
		});
		const pending: Promise<unknown>[] = [];
		expect(
			await runInteractiveAppCall(f.env, f.db, await interactiveInput(f), (p) =>
				pending.push(p),
			),
		).toEqual({ ok: true });
		// One for settling the call's receipt, one for the follow-up.
		expect(pending).toHaveLength(2);
		await reached;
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
		release();
		await Promise.all(pending);
		const runs = await f.db.select().from(osGadgetExecutions);
		expect(runs).toHaveLength(2);
		expect(runs.every((r) => r.status === "completed")).toBe(true);
	});

	it("does not emit an interaction after a failed user call", async () => {
		const f = await fixture({ triggers: [interaction] });
		f.fetch.mockResolvedValue(new Response(null, { status: 500 }));
		const pending = vi.fn();
		await expect(
			runInteractiveAppCall(f.env, f.db, await interactiveInput(f), pending),
		).rejects.toThrow();
		expect(pending).not.toHaveBeenCalled();
		expect(f.fetch).toHaveBeenCalledTimes(1);
	});

	it("keeps a successful save successful when its follow-up fails", async () => {
		const f = await fixture({ triggers: [interaction] });
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => warning.mockRestore());
		f.fetch.mockImplementation(async (request) => {
			const body = (await request.clone().json()) as { method: string };
			return body.method === "sync"
				? new Response(null, { status: 500 })
				: Response.json({ ok: true });
		});
		expect(
			await runInteractiveAppCall(f.env, f.db, await interactiveInput(f)),
		).toEqual({ ok: true });
		const runs = await f.db.select().from(osGadgetExecutions);
		expect(runs.filter((r) => r.status === "completed")).toHaveLength(1);
		expect(runs.filter((r) => r.status === "failed")).toHaveLength(1);
		expect(warning).toHaveBeenCalledOnce();
	});

	it("does not run owner follow-ups for unnamed methods or a platform tick", async () => {
		const f = await fixture({ triggers: [interaction] });
		const pending = vi.fn();
		await runInteractiveAppCall(
			f.env,
			f.db,
			await interactiveInput(f, "ratings"),
			pending,
		);
		// Only the receipt settles in the background; no follow-up starts.
		expect(pending).toHaveBeenCalledOnce();
		expect(f.fetch).toHaveBeenCalledTimes(1);
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 0,
			failed: 0,
		});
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
			if (kind === "tenant") input.organizationId = "other-org";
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

	it("keeps new schedules off, lists every kind, and runs only after a builder switches it on", async () => {
		const f = await fixture({
			choices: {},
			triggers: [
				...triggers,
				interaction,
				{ ...triggers[0], id: "constructor" },
			],
		});
		const client = createRouterClient(createOsAppRuntimeRouter(), {
			context: userContext({
				env: f.env,
				permissions: ["os:read", "os:author"],
				sub: "user-1",
			}),
		});
		const scope = { workspaceId, gadgetId };
		expect(
			(await client.listTriggers(scope)).items.map((item) => [
				item.trigger.kind,
				item.enabled,
				item.lastRunAt,
			]),
		).toEqual([
			["schedule", false, null],
			["webhook", true, null],
			["skill", true, null],
			["interaction", true, null],
			["schedule", false, null],
		]);
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 0,
		});
		expect(f.fetch).not.toHaveBeenCalled();
		const clock = vi.spyOn(Date, "now").mockReturnValue(nineUtc - 60_000);
		onTestFinished(() => clock.mockRestore());
		await client.setTriggerEnabled({
			...scope,
			triggerId: "morning",
			enabled: true,
		});
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 1,
		});
		expect(
			(await client.listTriggers(scope)).items[0]!.lastRunAt,
		).not.toBeNull();
		await client.setTriggerEnabled({
			...scope,
			triggerId: "morning",
			enabled: false,
		});
		await client.setTriggerEnabled({
			...scope,
			triggerId: "saved",
			enabled: false,
		});
		f.fetch.mockClear();
		await runInteractiveAppCall(f.env, f.db, await interactiveInput(f));
		expect(f.fetch).toHaveBeenCalledTimes(1);
		expect(
			(await client.listTriggers(scope)).items
				.filter((item) => !item.enabled)
				.map((item) => item.trigger.id),
		).toEqual(["morning", "saved", "constructor"]);
		const machine = createRouterClient(createOsAppRuntimeRouter(), {
			context: apiKeyContext({ env: f.env, scopes: ["apps:write"] }),
		});
		await expect(
			machine.setTriggerEnabled({
				...scope,
				triggerId: "morning",
				enabled: true,
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: "Only a person can switch automatic runs on or off",
		});
		await expect(
			client.setTriggerEnabled({
				...scope,
				triggerId: "missing",
				enabled: true,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client.setTriggerEnabled({
				...scope,
				workspaceId: crypto.randomUUID(),
				triggerId: "morning",
				enabled: true,
			}),
		).rejects.toBeDefined();
	});

	it("runs a schedule once per fire time, as the revision author with the app's grants", async () => {
		const f = await fixture();
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 1,
			failed: 0,
		});
		const [call] = await f.calls();
		expect(call).toMatchObject({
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
				grants: [{ slot: "sheet", operations: ["outputs.patch"] }],
			},
		});
		expect(call!.session.actorPermissions).toContain("os:author");
		// The same tick again, and a tick with no fire time, run nothing.
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 0,
			duplicate: 0,
		});
		expect(
			await dispatchDueAppTriggers(f.env, nineUtc + 10 * 60_000),
		).toMatchObject({ ran: 0, duplicate: 0 });
		expect(f.fetch).toHaveBeenCalledTimes(1);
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

	it("runs an overdue schedule on the next scan after its window was missed", async () => {
		const f = await fixture({ triggers: [triggers[0]!] });
		expect(
			await dispatchDueAppTriggers(f.env, nineUtc - 120_000),
		).toMatchObject({
			ran: 0,
			failed: 0,
		});
		// Skip the 09:00 and 09:02 scans; the original occurrence is still due.
		const resumedAt = nineUtc + 240_000;
		expect(await dispatchDueAppTriggers(f.env, resumedAt)).toMatchObject({
			ran: 1,
			failed: 0,
		});
		await dispatchDueAppTriggers(f.env, resumedAt);
		expect(await f.calls()).toMatchObject([
			{
				method: "sweep",
				args: ["inbox", { firedAt: "2026-10-26T09:00:00.000Z" }],
			},
		]);
		expect(
			await dispatchDueAppTriggers(f.env, nineUtc + 86_400_000),
		).toMatchObject({
			ran: 1,
			failed: 0,
		});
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
						triggers: [{ ...triggers[0], args: ["everything"] }],
					},
				}),
			})
			.where(eq(osGadgetRevisions.id, revisionId));
		expect(await dispatchDueAppTriggers(f.env, nineUtc)).toMatchObject({
			ran: 0,
		});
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
			await dispatchDueAppTriggers(f.env, nineUtc);
			const [call] = await f.calls();
			expect(call!.session).toMatchObject({ role: "viewer", grants: [] });
			expect(call!.session.actorUserId).toBeUndefined();
		},
	);
	it("gives a trigger no grants once its author is no longer a member", async () => {
		const f = await fixture({ author: "user-gone" });
		await dispatchDueAppTriggers(f.env, nineUtc);
		const [call] = await f.calls();
		expect(call!.session).toMatchObject({ role: "viewer", grants: [] });
		expect(call!.session.actorUserId).toBeUndefined();
	});

	it("runs a skill trigger once for each finished run of the slotted skill", async () => {
		const f = await fixture({ triggers: [triggers[2]!] });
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
		expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
			ran: 0,
		});
		await run("run-1", "2026-10-26T09:20:00.000Z");
		expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
			ran: 1,
		});
		expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
			ran: 0,
			duplicate: 1,
		});
		const [call] = await f.calls();
		expect(call).toMatchObject({
			method: "review",
			args: [
				{
					trigger: "scouted",
					kind: "skill",
					run: { id: "run-1", status: "completed", cards: 3 },
				},
			],
		});
	});

	describe("work triggers", () => {
		const board = {
			id: "attention",
			kind: "work",
			slot: "board",
			when: ["stuck", "needs_you"],
			method: "triage",
		};
		const later = nineUtc + 30 * 60_000;
		const exception = (
			id: string,
			states: string[],
			interactionId?: string,
		) => ({
			id,
			title: `Item ${id}`,
			states,
			interactionId: interactionId ?? null,
		});
		async function workFixture(
			options: Parameters<typeof fixture>[0] = {},
			trigger: Record<string, unknown> = board,
		) {
			const f = await fixture({
				triggers: [trigger],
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
			workProgress.reads = 0;
			workProgress.exceptions = [];
			return f;
		}

		it("runs once per item and state, with the interaction in the event", async () => {
			const f = await workFixture();
			workProgress.exceptions = [
				exception("w1", ["stuck", "needs_you"], "i1"),
				exception("w2", ["landed_unchecked"]),
			];
			expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
				ran: 2,
				duplicate: 0,
			});
			expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
				ran: 0,
				duplicate: 2,
			});
			const calls = await f.calls();
			expect(calls.map((call) => call.args[0])).toMatchObject([
				{ kind: "work", itemId: "w1", state: "stuck", interactionId: "i1" },
				{ kind: "work", itemId: "w1", state: "needs_you", interactionId: "i1" },
			]);
			expect(calls[0]).toMatchObject({
				method: "triage",
				session: { role: "build", actorUserId: "user-1" },
			});
			// A new question on the same item is new; the state alone is not.
			workProgress.exceptions = [exception("w1", ["stuck", "needs_you"], "i2")];
			expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
				ran: 1,
				duplicate: 1,
			});
		});

		it("reads nothing and runs nothing while switched off, ungranted or after the saver left", async () => {
			workProgress.exceptions = [exception("w1", ["stuck"])];
			const off = await workFixture({ choices: { attention: false } });
			workProgress.exceptions = [exception("w1", ["stuck"])];
			expect(await dispatchDueAppTriggers(off.env, later)).toMatchObject({
				ran: 0,
			});
			expect(workProgress.reads).toBe(0);
			const ungranted = await workFixture({ workGrant: false });
			workProgress.exceptions = [exception("w1", ["stuck"])];
			await dispatchDueAppTriggers(ungranted.env, later);
			const gone = await workFixture({ author: "user-gone" });
			workProgress.exceptions = [exception("w1", ["stuck"])];
			await dispatchDueAppTriggers(gone.env, later);
			expect(workProgress.reads).toBe(0);
			for (const f of [off, ungranted, gone])
				expect(await f.calls()).toEqual([]);
		});

		it("starts at most ten runs per scan and finishes the rest on the next", async () => {
			const f = await workFixture();
			workProgress.exceptions = Array.from({ length: 25 }, (_, index) =>
				exception(`w${index}`, ["stuck"]),
			);
			const first = await dispatchDueAppTriggers(f.env, later);
			expect(first.ran).toBe(10);
			const second = await dispatchDueAppTriggers(f.env, later);
			expect(second).toMatchObject({ ran: 10, duplicate: 10 });
		});

		it("does not fire for states outside when", async () => {
			const f = await workFixture();
			workProgress.exceptions = [exception("w1", ["landed_unchecked"])];
			expect(await dispatchDueAppTriggers(f.env, later)).toMatchObject({
				ran: 0,
			});
		});
	});

	it("delivers a recovered skill execution once after its failed execution was reported", async () => {
		const f = await fixture({ triggers: [triggers[2]!] });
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
		await f.db.insert(skillRuns).values({
			id: "recovered-run",
			organizationId: "org-1",
			skillId: "skill-1",
			tediId: "tedi-1",
			workflowInstanceId: "wf-recovered-run",
			runtimeEnvironment: "development",
			status: "failed",
			executionEpoch: 0,
			startedAt: "2026-10-26T09:05:00.000Z",
			completedAt: "2026-10-26T09:10:00.000Z",
			error: "Database unavailable",
		});
		const tick = nineUtc + 30 * 60_000;
		expect(await dispatchDueAppTriggers(f.env, tick)).toMatchObject({ ran: 1 });
		const originalReceiptId = await appTriggerExecutionId([
			gadgetId,
			"scouted",
			"skill",
			"recovered-run",
		]);
		expect(
			await f.db
				.select()
				.from(osGadgetExecutions)
				.where(eq(osGadgetExecutions.id, originalReceiptId)),
		).toHaveLength(1);
		expect(await dispatchDueAppTriggers(f.env, tick)).toMatchObject({
			ran: 0,
			duplicate: 1,
		});
		await f.db
			.update(skillRuns)
			.set({
				status: "completed",
				executionEpoch: 1,
				completedAt: "2026-10-26T09:25:00.000Z",
				error: null,
				result: { cards: 1 },
			})
			.where(eq(skillRuns.id, "recovered-run"));
		expect(await dispatchDueAppTriggers(f.env, tick)).toMatchObject({ ran: 1 });
		expect(await dispatchDueAppTriggers(f.env, tick)).toMatchObject({
			ran: 0,
			duplicate: 1,
		});
		const calls = await f.calls();
		expect(calls).toHaveLength(2);
		expect(calls[1]).toMatchObject({
			args: [
				{
					run: {
						id: "recovered-run",
						executionEpoch: 1,
						status: "completed",
						cards: 1,
					},
				},
			],
		});
	});

	it("runs a webhook trigger only for a fresh, correctly signed delivery", async () => {
		const f = await fixture();
		const app = new Hono<{ Bindings: CloudflareEnv }>();
		app.post("/webhooks/app-triggers/:orgId/:gadgetId/:triggerId", (c) =>
			handleAppTriggerWebhook(c),
		);
		const path = appTriggerWebhookPath({
			organizationId: "org-1",
			gadgetId,
			triggerId: "inbound",
		});
		const secret = await appTriggerWebhookSecret(key, {
			organizationId: "org-1",
			gadgetId,
			triggerId: "inbound",
		});
		const sign = async (body: string, timestamp: number, withKey = secret) => {
			const imported = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode(withKey),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const mac = await crypto.subtle.sign(
				"HMAC",
				imported,
				new TextEncoder().encode(`${timestamp}.${body}`),
			);
			return `sha256=${Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
		};
		const deliver = async (
			body: string,
			timestamp: number,
			signature: string,
			target = path,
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
		const body = JSON.stringify({ subject: "New lead" });
		const signature = await sign(body, now);
		const first = await deliver(body, now, signature);
		expect(first.status).toBe(200);
		expect(await first.json()).toMatchObject({ status: "ran" });
		expect(await (await deliver(body, now, signature)).json()).toMatchObject({
			status: "duplicate",
		});
		expect(
			(await deliver(body, now, await sign(body, now, "wrong"))).status,
		).toBe(401);
		expect(
			(await deliver(body, now - 3600, await sign(body, now - 3600))).status,
		).toBe(401);
		expect(
			(
				await deliver(
					body,
					now,
					signature,
					path.replace("/inbound", "/morning"),
				)
			).status,
		).toBe(401);
		const [call] = await f.calls();
		expect(f.fetch).toHaveBeenCalledTimes(1);
		expect(call).toMatchObject({
			method: "receive",
			args: [
				{ trigger: "inbound", kind: "webhook", body: { subject: "New lead" } },
			],
		});
		await f.db.update(osGadgets).set({
			triggerEnabled: {
				inbound: {
					enabled: false,
					definition: appTriggerDefinition(
						AppRuntimeTriggerSchema.parse(triggers[1]),
					),
				},
			},
		});
		const off = await deliver(body, now + 1, await sign(body, now + 1));
		expect(off.status).toBe(409);
		expect(await off.text()).toBe("This trigger is switched off.");
		expect(f.fetch).toHaveBeenCalledTimes(1);
	});

	it("shows builders the webhook address and secret, and nobody an unknown trigger", async () => {
		const f = await fixture();
		const client = createRouterClient(createOsAppRuntimeRouter(), {
			context: userContext({
				env: f.env,
				permissions: ["os:read", "os:author"],
				sub: "user-1",
			}),
		});
		const scope = { workspaceId, gadgetId };
		expect(
			await client.triggerWebhook({ ...scope, triggerId: "inbound" }),
		).toEqual({
			url: `https://api.example.test/webhooks/app-triggers/org-1/${gadgetId}/inbound`,
			secret: await appTriggerWebhookSecret(key, {
				organizationId: "org-1",
				gadgetId,
				triggerId: "inbound",
			}),
		});
		await expect(
			client.triggerWebhook({ ...scope, triggerId: "morning" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await f.db
			.update(osGadgets)
			.set({ status: "archived" })
			.where(eq(osGadgets.id, gadgetId));
		await expect(
			client.triggerWebhook({ ...scope, triggerId: "inbound" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});

describe("connection events", () => {
	async function connectionFixture(connectionGrant = true) {
		const f = await fixture({ connectionGrant });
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
		await createConnectionSubscription(f.db, {
			id: "subscription-1",
			organizationId: "org-1",
			gadgetId,
			connectionInstanceId: "connection-1",
			connectionResourceId: "connection-resource-1",
			eventType: "comment.created",
			pollSkillId: "poll-skill",
			pollCursorAt: new Date(nineUtc - 60_000).toISOString(),
		});
		const event = {
			id: "reddit-comment-1",
			type: "comment.created",
			data: { body: "Test comment" },
		};
		await f.db.insert(skillRuns).values(
			[0, 1].map((offset) => ({
				id: `poll-${offset}`,
				organizationId: "org-1",
				skillId: "poll-skill",
				tediId: "sample-tedi",
				workflowInstanceId: `workflow-${offset}`,
				runtimeEnvironment: "development" as const,
				status: "completed" as const,
				completedAt: new Date(nineUtc + offset).toISOString(),
				result: {
					events: [event, { ...event, id: "ignored", type: "post.created" }],
				},
			})),
		);
		return { ...f, event };
	}

	it("deduplicates a provider event reported by two polls and records the app run", async () => {
		const f = await connectionFixture();
		await dispatchConnectionEvents(f.env, new Date(nineUtc + 10));
		await dispatchConnectionEvents(f.env, new Date(nineUtc + 120_000));
		expect(await f.calls()).toMatchObject([
			{
				method: "onEvent",
				args: [f.event],
				session: {
					organizationId: "org-1",
					gadgetId,
					principal: { kind: "connection_event" },
				},
			},
		]);
		expect(await f.db.select().from(osConnectionDeliveries)).toMatchObject([
			{
				providerEventId: f.event.id,
				attempts: 1,
				nextAttemptAt: null,
				payload: "null",
			},
		]);
		expect(await f.db.select().from(osGadgetExecutions)).toMatchObject([
			{ status: "completed" },
		]);
	});

	it("records a denied delivery without sending data to an app missing the connection grant", async () => {
		const f = await connectionFixture(false);
		await dispatchConnectionEvents(f.env, new Date(nineUtc + 10));
		expect(f.fetch).not.toHaveBeenCalled();
		expect(await f.db.select().from(osGadgetExecutions)).toMatchObject([
			{ status: "failed", grantedCapabilities: "[]" },
		]);
	});

	it("records three failures and files a single Work Item", async () => {
		const f = await connectionFixture();
		f.fetch.mockImplementation(async () => new Response(null, { status: 500 }));
		for (const offset of [10, 120_000, 240_000, 480_000, 600_000])
			await dispatchConnectionEvents(f.env, new Date(nineUtc + offset));
		expect(f.fetch).toHaveBeenCalledTimes(3);
		expect(await f.db.select().from(osGadgetExecutions)).toMatchObject(
			Array.from({ length: 3 }, () => ({ status: "failed" })),
		);
		expect(await f.db.select().from(workItems)).toMatchObject([
			{
				orgId: "org-1",
				title: "Connection event delivery failed",
				disposition: "proposed",
			},
		]);
		expect(await f.db.select().from(workEvents)).toMatchObject([
			{ orgId: "org-1", eventType: "work.created" },
		]);
		expect(await f.db.select().from(osConnectionDeliveries)).toMatchObject([
			{ attempts: 3, nextAttemptAt: null },
		]);
	});
});
