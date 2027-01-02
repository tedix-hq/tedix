import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import type { GuestTurnScope } from "@tedix/api-contract/schemas/tedi-guest-turn";
import { withCoreStore } from "@tedix/db/core-store/scope";
import {
	listBrowserSignIns,
	removeBrowserSignIn,
} from "@tedix/db/queries/browser-sign-ins";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import { browserSignIns } from "@tedix/db/schema-pg/tables/sign-ins";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
} from "@tedix/db/schema-pg/tables/skills";
import { runtimeProfiles, tedis } from "@tedix/db/schema-pg/tables/tedis";
import { workEvents, workItems } from "@tedix/db/schema-pg/tables/work";
import { generateMasterKey } from "@tedix/db/utils/secrets-key-derivation";
import { runtimeCorePostgres } from "../test/core-postgres";
import { memoryStorage, tediDo } from "../test/tedi-do";
import { automationBrowserSignIn } from "./automation-browser-sign-in";
import { scheduledSkillSignInForInject } from "./mcp-authorization";
import { signInSite } from "./signed-in-site";
import { turnSignInUserId } from "./turn-trigger";

const TOKEN = "session-token-of-the-person";
const COOKIE = {
	name: "session",
	value: TOKEN,
	domain: "shop.example",
	path: "/",
	expires: -1,
	session: true,
	httpOnly: true,
	secure: true,
};

/** Browser Run with one tab per browser: enough CDP for these programs. */
function fakeBrowserRun() {
	const browsers = new Map<string, { url: string; cookies: unknown[] }>();
	const closed: string[] = [];
	const reply = (id: string, method: string, params: any) => {
		const browser = browsers.get(id)!;
		switch (method) {
			case "Target.getTargets":
				return {
					targetInfos: [{ type: "page", targetId: "tab", url: browser.url }],
				};
			case "Target.attachToTarget":
				return { sessionId: "attached" };
			case "Page.getFrameTree":
				return { frameTree: { frame: { id: "main" } } };
			case "Page.navigate":
				browser.url = params.url;
				return { frameId: "main" };
			case "Storage.getCookies":
				return { cookies: browser.cookies };
			case "Storage.setCookies":
				browser.cookies = params.cookies.map((cookie: object) => ({
					...COOKIE,
					...cookie,
				}));
				return {};
			case "DOMStorage.getDOMStorageItems":
				return { entries: [] };
			case "Runtime.evaluate":
				return {
					result: {
						value: params.expression.includes("summary()")
							? JSON.stringify({
									url: browser.url,
									text: `Signed in: ${browser.cookies.length === 1}. ${TOKEN}`,
								})
							: params.expression.includes("readyState")
								? "complete"
								: browser.url,
					},
				};
			default:
				return {};
		}
	};
	return {
		browsers,
		closed,
		binding: {
			acquire: async () => {
				const sessionId = `browser-${browsers.size + 1}`;
				browsers.set(sessionId, { url: "about:blank", cookies: [] });
				return { sessionId };
			},
			closeSession: async (id: string) => void closed.push(id),
			quickAction: async () => new Response(),
			devtools: {
				listTargets: async (id: string) => [
					{ type: "page", id: "tab", url: browsers.get(id)!.url },
				],
			},
			fetch: async (url: string) => {
				const id = /browser\/([\w-]+)/.exec(url)![1]!;
				if (url.endsWith("/json/list"))
					return Response.json([
						{ type: "page", id: "tab", url: browsers.get(id)!.url },
					]);
				const socket = new EventTarget() as any;
				socket.accept = () => {};
				socket.close = () => {};
				socket.send = (text: string) => {
					const { id: call, method, params } = JSON.parse(text);
					queueMicrotask(() =>
						socket.dispatchEvent(
							new MessageEvent("message", {
								data: JSON.stringify({
									id: call,
									result: reply(id, method, params),
								}),
							}),
						),
					);
				};
				return { webSocket: socket, status: 101 };
			},
		},
	};
}

// A person keeps a sign-in; a later run opens it; nobody else's does; Remove ends it.
{
	await using postgres = await runtimeCorePostgres();
	const { db } = postgres;
	const now = new Date().toISOString();
	const [organizationId, tediId] = ["org-example", "tedi-example"];
	await db
		.insert(organizations)
		.values({ id: organizationId, name: "Example", slug: "example" });
	await db.insert(organizationMembers).values(
		["person", "colleague"].map((id) => ({
			id: `member-${id}`,
			organizationId,
			userId: id,
			email: `${id}@example.com`,
			role: "member" as const,
			status: "active" as const,
			createdAt: now,
			updatedAt: now,
		})),
	);
	await db.insert(runtimeProfiles).values({
		id: "profile",
		name: "Example",
		slug: "example",
		publishedAt: now,
		config: {},
	});
	await db.insert(tedis).values({
		id: tediId,
		organizationId,
		name: "Example",
		slug: "example",
		runtimeProfileId: "profile",
		createdAt: now,
		updatedAt: now,
	});
	const run = fakeBrowserRun();
	const events: Array<{ kind: string; payload: unknown }> = [];
	const agent = tediDo({
		state: {
			orgId: organizationId,
			tediId,
			toolPolicy: {
				browserSession: {
					mode: "persistent",
					name: "own",
					keepAliveMs: 60_000,
				},
			},
		},
		ensureIdentity: async () => {},
		computerWorkspace: () => ({ workspace: {} }),
		getBrowserSession: () => ({ tools: {} }),
		enforceBrowserTakeoverGate: async () => {},
		resolveTurnTelemetry: async () => ({
			tediId,
			runId: "run",
			conversationId: "conversation",
		}),
		eventOutbox: { publish: async (event: any) => void events.push(event) },
		getBrowserBudgetStore: () => ({
			status: () => ({ limit: 50 }),
			consume: () => {},
			observePersistentWindow: () => {},
			endPersistentWindow: () => {},
		}),
		ctx: { storage: memoryStorage(), waitUntil: () => {} },
		env: {
			...postgres.env,
			SECRETS_MASTER_KEY: generateMasterKey(),
			BROWSER: run.binding,
			LOADER: {
				load: () => ({
					getEntrypoint: () => ({
						evaluate: async () => {
							// The page the person opened, after they signed in there.
							const [, opened] = [...run.browsers].at(-1)!;
							opened.url = "https://www.shop.example/account";
							if (!opened.cookies.length)
								opened.cookies = [
									COOKIE,
									{ ...COOKIE, name: "other", domain: "elsewhere.example" },
								];
							return { logs: [], result: { tabId: "tab", page: "{}" } };
						},
					}),
				}),
			},
		},
	});
	const scope = (
		senderUserId: string,
		conversationId: string,
	): GuestTurnScope => ({
		tediId,
		organizationId,
		trust: "trusted",
		senderUserId,
		tediOwnerUserId: null,
		workspaceId: "workspace",
		conversationId,
		othersCanOpen: false,
	});
	const mine = scope("person", "first-chat");
	const panel = (type: string, params = {}) =>
		agent.workspaceCloudBrowser(mine, { type, ...params });
	const use = (where: GuestTurnScope, args: Record<string, unknown>) =>
		agent.guestToolRun({ ...where, tool: "use_signed_in_site", args });
	const open = { action: "open", url: "https://shop.example/account" };

	const opened = await panel("open", { url: "https://shop.example/" });
	assert.equal(opened.state, "person");
	const { revision } = opened;
	const offer = await panel("sign_in", { revision });
	assert.deepEqual(offer.signIn, {
		site: "shop.example",
		saved: false,
		tediAllowed: false,
	});
	// Another page than the one the person confirmed.
	assert.equal(
		(await panel("keep", { revision, site: "bank.example", allowTedi: true }))
			.state,
		"error",
	);
	const kept = await panel("keep", {
		revision,
		site: "shop.example",
		allowTedi: true,
	});
	assert.equal(kept.signedInSite, "shop.example");
	const [row] = await db.select().from(browserSignIns);
	assert.doesNotMatch(JSON.stringify(row), new RegExp(TOKEN));
	// A tedi's free browser tools could read the cookies in this browser.
	assert.equal((await panel("give", { revision })).state, "error");

	// A colleague of the same tedi, and a chat others can open, get nothing.
	const later = scope("person", "later-chat");
	const team = { ...scope("person", "team-chat"), othersCanOpen: true };
	assert.equal(
		(await use(scope("colleague", "later-chat"), open)).status,
		"refused",
	);
	assert.equal(run.browsers.size, 1);

	const used = await use(later, open);
	assert.equal(used.status, "ok", JSON.stringify(used));
	assert.match(used.result.page, /Signed in: true\. \[hidden\]/);
	assert.doesNotMatch(JSON.stringify(used), new RegExp(TOKEN));
	assert.equal(run.browsers.size, 2);

	// In a chat others can open too, but only for the person's own messages.
	const teamPanel = (type: string, params = {}) =>
		agent.workspaceCloudBrowser(team, { type, ...params });
	const own = await teamPanel("open", { url: "https://shop.example/" });
	assert.equal(own.signedInSite, "shop.example");
	assert.equal((await use(team, open)).status, "ok");
	assert.notEqual(
		(await use({ ...team, senderUserId: "colleague" }, open)).status,
		"ok",
	);
	await use(team, { action: "close", site: "shop.example" });
	await teamPanel("close", { revision: own.revision });
	run.closed.length = 0;

	// The tedi's own runs: only one a person's request or schedule started.
	const binding = { conversationId: "c", runId: "run", platform: {} };
	const tools = (signInUserId?: string) =>
		agent.browserAiTools(null, { ...binding, signInUserId });
	assert.equal(tools().use_signed_in_site, undefined);
	const runTool = (signInUserId: string) =>
		withCoreStore(postgres.env as never, () =>
			tools(signInUserId).use_signed_in_site.execute(open, {
				toolCallId: "t",
				messages: [],
			}),
		);
	assert.match((await runTool("person")).page, /Signed in: true/);
	assert.deepEqual(
		events.map(({ kind, payload }) => [kind, payload]),
		[["browser.sign_in.used", { site: "shop.example" }]],
	);
	await assert.rejects(runTool("colleague"), /no saved sign-in/);

	// Walk the factory boundary: an authenticated timer run on its own tedi
	// gets only the author's sign-in. An in-flight edit invalidates it.
	const skillId = "daily-scan";
	const workflowSource = "export default { async run() {} };";
	const cron = "45 7 * * *";
	const skillDoc = "Daily scan";
	await db.insert(skillEntries).values({
		id: skillId,
		organizationId,
		tediId,
		title: skillDoc,
		content: skillDoc,
		lifecycleState: "active",
		files: { "scripts/workflow.ts": workflowSource },
		scheduleSignInAuthor: { userId: "person", tediId, revision: 1 },
	});
	await db.insert(skillSchedules).values({
		id: "scan-timer",
		organizationId,
		tediId,
		skillId,
		cron,
		params: {},
		nextFireAt: now,
	});
	await db.insert(skillRuns).values({
		id: "factory-run",
		organizationId,
		tediId,
		skillId,
		skillDoc,
		workflowInstanceId: "factory-run",
		skillRevision: 1,
		runtimeEnvironment: "development",
		status: "running",
		createdBy: "schedule",
		params: {},
		workflowSource,
		capabilityManifest: { schedule: { cron } },
	});
	const headers = {
		"X-Tedix-Skill-Run-Id": "factory-run",
		"X-Tedix-Workflow-Execution-Epoch": "0",
	};
	assert.equal(
		scheduledSkillSignInForInject(
			new Request("https://runtime.test", { headers }),
		),
		undefined,
	);
	const origin = scheduledSkillSignInForInject(
		new Request("https://runtime.test", {
			headers: { ...headers, "X-Service-Binding": "true" },
		}),
	);
	assert.deepEqual(origin, { runId: "factory-run", executionEpoch: 0 });
	const automation = (override = {}) =>
		withCoreStore(postgres.env as never, () =>
			automationBrowserSignIn(
				postgres.env as never,
				{ orgId: organizationId, tediId },
				{
					...binding,
					sessionKey: later.conversationId,
					userMessage: "Read the site",
					scheduledSkillSignIn: origin,
					...override,
				},
			),
		);
	const actInFactory = (
		automationSignIn: Awaited<ReturnType<typeof automation>>,
		args: object,
	) =>
		withCoreStore(postgres.env as never, () =>
			agent
				.browserAiTools(null, { ...binding, automationSignIn })
				.use_signed_in_site.execute(args, {
					toolCallId: "scan",
					messages: [],
				}),
		);
	assert.equal(await automation({ trust: "untrusted" }), undefined);
	assert.equal(
		await automation({
			executionRestriction: { tools: "none", learning: "disabled" },
		}),
		undefined,
	);
	const factory = await automation();
	assert.equal(factory?.userId, "person");
	assert.match((await actInFactory(factory, open)).page, /Signed in: true/);
	assert.deepEqual(events.at(-1)?.payload, {
		site: "shop.example",
		action: "open",
		skillRunId: "factory-run",
	});
	const read = { action: "read", site: "shop.example" };
	await actInFactory(factory, read);
	assert.deepEqual(events.at(-1)?.payload, {
		site: "shop.example",
		action: "read",
		skillRunId: "factory-run",
	});
	await db
		.update(skillEntries)
		.set({ revision: 2 })
		.where(eq(skillEntries.id, skillId));
	await assert.rejects(actInFactory(factory, read), /no longer allowed/);
	assert.equal(await automation(), undefined);
	await db
		.update(skillEntries)
		.set({
			revision: 1,
			scheduleSignInAuthor: { userId: "colleague", tediId, revision: 1 },
		})
		.where(eq(skillEntries.id, skillId));
	const colleagueFactory = await automation();
	assert.equal(colleagueFactory?.userId, "colleague");
	await assert.rejects(
		actInFactory(colleagueFactory, open),
		/no saved sign-in/,
	);

	const workItemId = "read-site";
	await db.insert(workItems).values({
		id: workItemId,
		orgId: organizationId,
		title: "Read the site",
		admissionSpecRevision: "read-site-revision-1",
		disposition: "accepted",
		executorType: "tedi",
		executorId: tediId,
		createdAt: now,
	});
	const workEvent = {
		orgId: organizationId,
		workItemId,
		actorType: "user" as const,
		occurredAt: now,
	};
	await db.insert(workEvents).values({
		...workEvent,
		id: "work-created",
		actorId: "person",
		eventType: "work.created",
		payload: { executor: { type: "tedi", id: tediId } },
	});
	const home = (actingUserId: string) =>
		automation({
			scheduledSkillSignIn: undefined,
			workItemId,
			homeRunId: "home-run",
			actingUserId,
			callerTrust: "member",
		});
	const work = await home("person");
	assert.equal(work?.userId, "person");
	assert.equal(await home("colleague"), undefined);
	await db.insert(workEvents).values({
		...workEvent,
		id: "work-edited",
		actorId: "colleague",
		eventType: "work.specification_updated",
	});
	await assert.rejects(actInFactory(work, open), /no longer allowed/);
	run.closed.length = 0;

	// Removing it stops a browser that is already open.
	const person = { organizationId, userId: "person" };
	const [listed] = await listBrowserSignIns(db, { ...person, now });
	assert.equal(
		await removeBrowserSignIn(db, { ...person, id: listed!.id }),
		true,
	);
	assert.deepEqual(run.closed, []);
	assert.equal((await use(later, read)).status, "refused");
	assert.deepEqual(run.closed, ["browser-2"]);
	assert.equal((await use(later, open)).status, "refused");

	// A sign-in is never kept from a browser a tedi has controlled.
	await panel("close", { revision });
	const shared = await panel("open", { url: "https://shop.example/" });
	const given = await panel("give", { revision: shared.revision });
	const taken = await panel("take", { revision: given.revision });
	assert.equal(taken.state, "person");
	assert.equal(
		(
			await panel("keep", {
				revision: taken.revision,
				site: "shop.example",
				allowTedi: true,
			})
		).state,
		"error",
	);
}

// Tedix's own pages, plain HTTP and addresses that are not a site are refused.
for (const url of [
	"https://os.tedix.dev/home",
	"http://shop.example/",
	"https://127.0.0.1/",
	"https://localhost/",
	"https://shop.example:8443/",
])
	assert.equal(signInSite(url, {}), null, url);

// Whose sign-ins a tedi's own turn may use.
const turn = { sessionKey: "agent:main:main", scheduledBy: "scheduler" };
const cron = { ...turn, trustedInstructionOrigin: "cron" as const };
assert.equal(turnSignInUserId({ ...turn, actingUserId: "person" }), "person");
assert.equal(turnSignInUserId(cron), "scheduler");
for (const input of [
	turn,
	{ ...turn, actingUserId: "person", trust: "untrusted" as const },
	{ ...turn, actingUserId: "person", workItemId: "w", homeRunId: "h" },
	{ ...cron, workItemId: "w" },
	{ ...turn, trustedInstructionOrigin: "computer_execution" as const },
])
	assert.equal(turnSignInUserId(input), undefined, JSON.stringify(input));
