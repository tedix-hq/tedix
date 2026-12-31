import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { workspaceOutputFixture } from "../../../test/workspace-output-fixture";
import {
	createWorkspaceTestCore,
	workspaceTestRequest,
} from "../../../test/workspace-test-core";
/**
 * Workspace collaborators end to end over Postgres: direct adds, share links, the
 * live permission graph, lazy revocation, and the role-scoped capability.
 * People in two fictional organizations; the workspace is private to Robin.
 */
import { createRouterClient } from "@orpc/server";
import * as coreStore from "@tedix/db/core-store/client";
import {
	kernelConversationGrants,
	kernelConversations,
	kernelRuntimeRuns,
} from "@tedix/db/schema-pg/tables/kernel";
import {
	osGadgetRevisions,
	osGadgets,
} from "@tedix/db/schema-pg/tables/os-apps";
import {
	osCollaborationProposals,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { installCoreChangeSink } from "@tedix/db/core-store/work-change";
import { announceCoreChanges } from "../../services/work-change-signal";
import { kernelRuntimeContractRouter } from "./kernel-runtime";
import { workspaceSessionAccess } from "../../services/os-workspace-session-access";
import { recordOsWorkspaceEvent } from "@tedix/db/queries/os-workspace-events";
import { savePushConfig } from "@tedix/db/queries/web-push";
import * as clock from "@tedix/worker-kit/sleep";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { ensureWorkspaceSkillDependencyLinks } from "./os-workspaces-shared";
import { assertOsWorkspaceVisible } from "../../services/os-workspace-visibility";
import { osCollaboratorsContractRouter } from "./os-collaborators";
import { osWorkspacesContractRouter } from "./os-workspaces";

vi.mock("@block65/webcrypto-web-push", () => ({
	buildPushPayload: vi.fn(async (message: { data: string }) => ({
		method: "POST",
		body: message.data,
	})),
}));

const ROBIN = "member-robin"; // owner, org-1
const KAI = "member-kai"; // org-1
const ZOE = "member-zoe"; // org-2
const LEE = "member-lee"; // org-2
const STRANGER = "member-sam"; // org-2, never added
const TEDI = "12345678-1234-4234-8234-123456789abc";

async function createEnv() {
	const { db, engine, url, queries } = await createWorkspaceTestCore(
		"org-1",
		"org-2",
	);
	await engine.exec(`
		INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status)
		VALUES ('m-robin','org-1','member-robin','robin@example.test','Robin','member','active'),
		       ('m-kai','org-1','member-kai','kai@example.test','Kai','member','active'),
		       ('m-zoe','org-2','member-zoe','zoe@example.test','Zoe','member','active'),
		       ('m-lee','org-2','member-lee','lee@example.test','Lee','member','active'),
		       ('m-sam','org-2','member-sam','sam@example.test','Sam','member','active');
	`);
	workspaceOutputFixture(db);
	const env = {
		testDb: db,
		ENVIRONMENT: "test",
		API_URL: "https://api.tedix.test",
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: url,
		SKILL_ARTIFACTS: { list: async () => ({ objects: [], truncated: false }) },
	} as CloudflareEnv & { testDb: typeof db };
	return { env, engine, queries };
}
type TestEnv = Awaited<ReturnType<typeof createEnv>>["env"];

function context(env: TestEnv, sub: string): BaseContext {
	const organizationId = [ROBIN, KAI].includes(sub) ? "org-1" : "org-2";
	return {
		authType: "user",
		db: env.testDb,
		env,
		headers: new Headers(),
		organizationId,
		url: new URL("https://api.tedix.test/rpc/os-collaborators"),
		user: {
			aud: "test",
			dct: organizationId,
			exp: 2,
			iat: 1,
			iss: "https://auth.tedix.test",
			permissions: ["os:read", "os:author", "os:admin"],
			roles: [],
			sub,
		},
	} as BaseContext;
}

function as(env: TestEnv, sub: string) {
	return createRouterClient(osCollaboratorsContractRouter, {
		context: context(env, sub),
		interceptors: [workspaceTestRequest],
	});
}

function invite(
	env: TestEnv,
	workspaceId: string,
	by: string,
	email: string,
	role: "use" | "build",
) {
	return as(env, by).add({ workspaceId, email, role });
}

function workspacesAs(env: TestEnv, sub: string) {
	return createRouterClient(osWorkspacesContractRouter, {
		context: context(env, sub),
		interceptors: [workspaceTestRequest],
	});
}

async function seed(visibility: "private" | "org" = "private") {
	const fixture = await createEnv();
	const { workspace } = await workspacesAs(
		fixture.env,
		ROBIN,
	).workspaces.create({
		name: "Reddit research",
		visibility,
	});
	return { ...fixture, workspaceId: workspace.id };
}

/** Deliver committed changes to open waiters, as the change Durable Object does. */
function signalInMemory(env: TestEnv) {
	const sockets = new Map<string, Set<EventTarget>>();
	const getByName = (name: string) => ({
		fetch: async () => {
			const socket = Object.assign(new EventTarget(), {
				accept() {},
				close() {
					sockets.get(name)?.delete(socket);
				},
			});
			sockets.set(name, (sockets.get(name) ?? new Set()).add(socket));
			return { status: 101, webSocket: socket };
		},
		announceWorkChange: async () => {
			for (const socket of sockets.get(name) ?? [])
				socket.dispatchEvent(new Event("message"));
		},
	});
	Object.assign(env, { MACHINE_CONNECTIONS: { getByName } });
	installCoreChangeSink((changes) =>
		announceCoreChanges(env, changes, () => {}),
	);
	return sockets;
}

function seedTedi(engine: PostgresTestEngine, organizationId = "org-1") {
	return engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug, status, scope) VALUES ($1, $2, 'Research helper', 'research', 'active', 'organization')",
		[TEDI, organizationId],
	);
}

async function readSessionAccess(
	env: CloudflareEnv,
	input: {
		workspaceId: string;
		userIds: string[];
		appDraft?: {
			gadgetId: string;
			proposalId: string;
			baseRevisionId: string;
		};
	},
) {
	const response = await withCoreStore(env, () =>
		workspaceSessionAccess(
			new Request("https://api/__internal/workspace-session-access", {
				method: "POST",
				body: JSON.stringify(input),
			}),
			env,
		),
	);
	return response.json();
}

const DENIED = {
	code: "FORBIDDEN",
	message: "You don't have access to this workspace",
};

describe("workspace collaborators", () => {
	it("gives a linked skill's tedi a durable build edge and preserves an existing use grant", async () => {
		const { env, engine, workspaceId } = await seed();
		await seedTedi(engine);
		const ctx = context(env, ROBIN);
		const input = {
			organizationId: "org-1",
			workspaceId,
			skill: { tediId: TEDI, content: "", files: null },
		};
		const linkDependencies = () =>
			withCoreStore(env, () => ensureWorkspaceSkillDependencyLinks(ctx, input));
		await linkDependencies();
		const role = () =>
			readWorkspaceRuntimeRole(
				ctx.db,
				{ organizationId: "org-1", workspaceId },
				{ actorId: TEDI, actorKind: "tedi" },
			);
		expect(await role()).toBe("build");
		await as(env, ROBIN).setRole({ workspaceId, userId: TEDI, role: "use" });
		await linkDependencies();
		expect(await role()).toBe("use");
	});

	it.each(["private", "org"] as const)(
		"invites and removes a tedi principal in a %s workspace",
		async (visibility) => {
			const { env, engine, workspaceId } = await seed(visibility);
			await seedTedi(engine);
			const tediContext = {
				...context(env, ROBIN),
				authType: "tedi",
				user: undefined,
				tediId: TEDI,
			} as BaseContext;
			const workspace = (await env.testDb.select().from(osWorkspaces))[0]!;
			const visible = () =>
				withCoreStore(env, () =>
					assertOsWorkspaceVisible(tediContext, workspace),
				);
			const tediWorkspaces = createRouterClient(osWorkspacesContractRouter, {
				interceptors: [workspaceTestRequest],
				context: {
					...tediContext,
					authType: "service-binding",
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Tedi-Id": TEDI,
						"X-Tedix-Tedi-Scopes": "apps:read",
					}),
				},
			});
			const list = async () =>
				(await tediWorkspaces.workspaces.list({ limit: 1 })).items.map(
					(row) => row.id,
				);
			expect(await list()).toEqual([]);
			if (visibility === "private")
				await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
			const builder = as(env, KAI);
			await builder.add({
				workspaceId,
				tediId: TEDI,
				role: "use",
			});
			expect(
				await readWorkspaceRuntimeRole(
					tediContext.db,
					{ organizationId: "org-1", workspaceId },
					{ actorId: TEDI, actorKind: "tedi" },
				),
			).toBe("use");
			await expect(visible()).rejects.toMatchObject({ code: "NOT_FOUND" });
			await builder.setRole({ workspaceId, userId: TEDI, role: "build" });
			expect(await list()).toEqual([workspaceId]);
			await expect(
				withCoreStore(env, () =>
					assertOsWorkspaceVisible(
						tediContext,
						workspace,
						"OS workspace not found",
						{ ownerOnly: true },
					),
				),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await as(env, ROBIN).remove({
				workspaceId,
				target: { kind: "user", userId: TEDI },
			});
			await expect(visible()).rejects.toMatchObject({ code: "NOT_FOUND" });
		},
	);
	it("refuses inviting a tedi from another organization", async () => {
		const { env, engine, workspaceId } = await seed();
		await seedTedi(engine, "org-2");
		await expect(
			as(env, ROBIN).add({ workspaceId, tediId: TEDI, role: "build" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it.each([
		"open",
		"accepted",
		"merged",
		"stale",
		"foreign",
		"wrong-app",
		"archived",
	])(
		"revalidates a %s app code scope against the stored proposal",
		async (condition) => {
			const { env, workspaceId } = await seed();
			const db = context(env, ROBIN).db;
			const gadgetId = "44444444-4444-4444-8444-444444444444";
			const proposalId = "55555555-5555-4555-8555-555555555555";
			const baseRevisionId = "66666666-6666-4666-8666-666666666666";
			await db.insert(osGadgets).values({
				id: gadgetId,
				organizationId: "org-1",
				workspaceId,
				name: "Draft app",
				status: condition === "archived" ? "archived" : "active",
				createdByKind: "user",
				createdById: ROBIN,
			});
			await db.insert(osCollaborationProposals).values({
				id: proposalId,
				organizationId: condition === "foreign" ? "org-2" : "org-1",
				workspaceId,
				documentType: "gadget",
				documentId: condition === "wrong-app" ? "another-app" : gadgetId,
				baseRevisionId: condition === "stale" ? "another-base" : baseRevisionId,
				baseRevision: 1,
				status:
					condition === "accepted"
						? "accepted"
						: condition === "merged"
							? "merged"
							: "open",
				sourceKind: "user",
				sourceId: ROBIN,
				content: "{}",
				createdByKind: "user",
				createdById: ROBIN,
			});
			const result = await readSessionAccess(env, {
				workspaceId,
				userIds: [ROBIN, STRANGER],
				appDraft: { gadgetId, proposalId, baseRevisionId },
			});
			expect(result).toEqual(
				condition === "open"
					? { roles: { [ROBIN]: "build", [STRANGER]: null } }
					: { roles: {} },
			);
		},
	);
	it.each(["conversation", "run"] as const)(
		"finishes an open %s poll and rejects the next request after removal",
		async (stream) => {
			const { env, workspaceId, engine } = await seed();
			await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
			const ctx = context(env, KAI);
			ctx.user!.permissions = [...ctx.user!.permissions, "tedis:read"];
			await ctx.db.insert(kernelConversations).values({
				id: "chat-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				workspaceId,
				lastMessageAt: new Date().toISOString(),
			});
			await ctx.db.insert(kernelConversationGrants).values({
				id: "grant-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				granteeDescopeUserId: KAI,
				access: "owner",
			});
			await ctx.db.insert(kernelRuntimeRuns).values({
				id: "chat-run-1",
				organizationId: "org-1",
				conversationId: "chat-1",
				status: "running",
			});
			const client = createRouterClient(kernelRuntimeContractRouter, {
				context: ctx,
				interceptors: [workspaceTestRequest],
			});
			const read = (waitMs = 2_000) =>
				stream === "conversation"
					? client.readConversationEvents({
							conversationId: "chat-1",
							waitMs,
						})
					: client.readRunEvents({ runId: "chat-run-1", waitMs });
			// The first call loads the route; the poll must be open before removal.
			await read(0);
			const poll = read();
			await new Promise((resolve) => setTimeout(resolve, 50));
			await as(env, ROBIN).remove({
				workspaceId,
				target: { kind: "user", userId: KAI },
			});
			await expect(poll).resolves.toMatchObject({
				events: [],
				stream: { closed: false },
			});
			await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(
				(
					await engine.query(
						"SELECT access FROM kernel_conversation_grants WHERE id = 'grant-1'",
					)
				).rows[0],
			).toMatchObject({ access: "owner" });
		},
	);
	it("cuts a suspended browser seat even when its explicit workspace share remains", async () => {
		const { env, workspaceId, engine } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		await engine.query(
			"UPDATE organization_members SET kind = 'browser_agent', represented_user_id = $1 WHERE user_id = $2",
			[ROBIN, KAI],
		);
		const read = () =>
			readSessionAccess(env, { workspaceId, userIds: [ROBIN, KAI] });
		expect(await read()).toEqual({
			roles: { [ROBIN]: "build", [KAI]: "build" },
		});
		await engine.query(
			"UPDATE organization_members SET status = 'deactivated' WHERE user_id = $1",
			[KAI],
		);
		expect(await read()).toEqual({ roles: { [ROBIN]: "build", [KAI]: null } });
	});

	it("rechecks live session roles and cuts app sessions only for people whose role fell", async () => {
		const { env, workspaceId } = await seed();
		const cuts: unknown[] = [];
		env.TEDI_SERVICE = {
			fetch: async (request: Request) => {
				expect(new URL(request.url).pathname).toBe(
					"/__internal/workspace-app/revoke",
				);
				cuts.push(await request.json());
				return Response.json({ restarted: 1 });
			},
		} as unknown as CloudflareEnv["TEDI_SERVICE"];
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		await invite(env, workspaceId, KAI, "zoe@example.test", "use");
		await invite(env, workspaceId, KAI, "lee@example.test", "use");
		const kai = as(env, KAI);
		const zoeGrant = {
			workspaceId,
			target: { kind: "user", userId: ZOE },
		} as const;
		// Kai can remove his own grant without touching Robin's or cutting a session.
		expect((await kai.remove(zoeGrant)).affected).toEqual([]);
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");
		expect(cuts).toEqual([]);
		await invite(env, workspaceId, KAI, "zoe@example.test", "build");
		const read = () =>
			readSessionAccess(env, {
				workspaceId,
				userIds: [ROBIN, KAI, ZOE, LEE, STRANGER],
			});
		expect(await read()).toEqual({
			roles: {
				[ROBIN]: "build",
				[KAI]: "build",
				[ZOE]: "build",
				[LEE]: "use",
				[STRANGER]: null,
			},
		});
		// Kai leaves: Lee loses access, and Zoe falls back to her independent grant.
		await kai.remove({
			workspaceId,
			target: { kind: "user", userId: KAI },
		});
		expect(await read()).toEqual({
			roles: {
				[ROBIN]: "build",
				[KAI]: null,
				[ZOE]: "use",
				[LEE]: null,
				[STRANGER]: null,
			},
		});
		expect(cuts).toEqual([
			expect.objectContaining({ workspaceId, principalIds: [KAI, LEE, ZOE] }),
		]);
	});
	it("limits an invited guest to the workspace until access is removed", async () => {
		const { env, workspaceId } = await seed();
		const { workspace: other } = await workspacesAs(
			env,
			ROBIN,
		).workspaces.create({
			name: "Organization workspace",
			visibility: "org",
		});
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		await invite(env, workspaceId, KAI, "ZOE@example.test", "use");

		const opened = await as(env, ZOE).open({ workspaceId });
		expect(opened.role).toBe("use");
		expect(opened.capability.operations).toEqual([
			"app.connect",
			"app.render",
			"metadata.read",
			"presence.read",
		]);
		expect(opened.capability.actingUserId).toBe(ZOE);
		expect((await as(env, ZOE).presence({ workspaceId })).role).toBe("use");
		await expect(
			as(env, ZOE).open({ workspaceId: other.id }),
		).rejects.toMatchObject(DENIED);

		await expect(as(env, ZOE).list({ workspaceId })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			as(env, ZOE).add({ workspaceId, email: "lee@example.test", role: "use" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const kai = await as(env, KAI).open({ workspaceId });
		expect(kai.capability.operations).toContain("sharing.write");
		await as(env, KAI).remove({
			workspaceId,
			target: { kind: "user", userId: ZOE },
		});
		await expect(as(env, ZOE).open({ workspaceId })).rejects.toMatchObject(
			DENIED,
		);
	});

	it("loads an opened workspace's app revisions in one query", async () => {
		const { env, queries, workspaceId } = await seed();
		const db = context(env, ROBIN).db;
		const entries = ["tedix:app/one", "tedix:app/two", "tedix:app/three"];
		for (const [index, entry] of entries.entries()) {
			const gadgetId = crypto.randomUUID();
			const revisionId = crypto.randomUUID();
			await db.insert(osGadgets).values({
				id: gadgetId,
				organizationId: "org-1",
				workspaceId,
				name: `App ${index + 1}`,
				status: "active",
				currentRevisionId: revisionId,
				createdByKind: "user",
				createdById: ROBIN,
			});
			await db.insert(osGadgetRevisions).values({
				id: revisionId,
				organizationId: "org-1",
				gadgetId,
				revision: 1,
				manifest: JSON.stringify({ entry }),
				createdByKind: "user",
				createdById: ROBIN,
			});
		}
		const open = vi.spyOn(coreStore, "createCoreStore").mockResolvedValue({
			db,
			close: async () => {},
		});
		onTestFinished(() => open.mockRestore());
		queries.length = 0;

		const opened = await as(env, ROBIN).open({ workspaceId });
		expect(
			queries.filter((query) => /from "?os_gadget_revisions"?/i.test(query)),
		).toHaveLength(1);
		expect(opened.apps.map((app) => app.entry).sort()).toEqual(entries.sort());
	});

	it("denies strangers without revealing the workspace", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		const error = await as(env, STRANGER)
			.open({ workspaceId })
			.catch((caught: Error & { data?: unknown }) => caught);
		expect(error).toMatchObject(DENIED);
		const serialized = JSON.stringify([error.message, error.data ?? null]);
		for (const leak of ["Reddit research", "Robin", "Kai", ROBIN, KAI])
			expect(serialized).not.toContain(leak);
		await expect(
			as(env, STRANGER).presence({ workspaceId }),
		).rejects.toMatchObject(DENIED);
		// A wrong share key changes nothing.
		await expect(
			as(env, STRANGER).open({
				workspaceId,
				shareKey: "AAAAAAAAAAAAAAAAAAAAAA",
			}),
		).rejects.toMatchObject(DENIED);
		await expect(
			as(env, STRANGER).open({ workspaceId: crypto.randomUUID() }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			as(env, ROBIN).add({
				workspaceId,
				email: "nobody@example.test",
				role: "use",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("wakes on committed workspace events and rechecks access before returning hints", async () => {
		const { env, workspaceId } = await seed();
		onTestFinished(() => installCoreChangeSink());
		const sockets = signalInMemory(env);

		const owner = as(env, ROBIN);
		const { cursor } = await owner.events({ workspaceId });
		const subscribed = () =>
			vi.waitFor(() =>
				expect([...sockets.values()].some((group) => group.size > 0)).toBe(
					true,
				),
			);
		const pending = owner.events({ workspaceId, after: cursor });
		await subscribed();
		await owner.add({ workspaceId, email: "zoe@example.test", role: "use" });
		await expect(pending).resolves.toEqual({
			cursor: expect.any(Number),
			kinds: ["access"],
		});

		const guest = as(env, ZOE);
		const baseline = await guest.events({ workspaceId });
		const guestWait = expect(
			guest.events({ workspaceId, after: baseline.cursor }),
		).rejects.toMatchObject(DENIED);
		await subscribed();
		await owner.remove({ workspaceId, target: { kind: "user", userId: ZOE } });
		await guestWait;
		expect([...sockets.values()].every((group) => group.size === 0)).toBe(true);
		await expect(
			as(env, STRANGER).events({ workspaceId }),
		).rejects.toMatchObject(DENIED);
	});

	it("pushes workspace hints over one stream, resumes from its cursor and ends when access is removed", async () => {
		const { env, workspaceId } = await seed();
		onTestFinished(() => installCoreChangeSink());
		signalInMemory(env);
		const owner = as(env, ROBIN);
		await owner.add({ workspaceId, email: "zoe@example.test", role: "use" });

		// A stream also ends with its reader's sign-in, so this one is current.
		const watch = (sub: string, after?: number) => {
			const signedIn = context(env, sub);
			signedIn.user!.exp = 4_000_000_000;
			return createRouterClient(osCollaboratorsContractRouter, {
				context: signedIn,
				interceptors: [workspaceTestRequest],
			}).watchEvents({ workspaceId, after });
		};
		const guest = await watch(ZOE);
		const live = await guest.next();
		expect(live.value).toEqual({ cursor: expect.any(Number), kinds: [] });
		const resumeAt = live.value!.cursor;

		// A file saved elsewhere arrives on the open stream.
		await recordOsWorkspaceEvent(env.testDb, {
			workspaceId,
			kind: "files",
		});
		expect((await guest.next()).value).toEqual({
			cursor: expect.any(Number),
			kinds: ["files"],
		});
		// A stream opened later still delivers what its reader missed.
		const resumed = await watch(ZOE, resumeAt);
		expect((await resumed.next()).value?.kinds).toEqual([]);
		expect((await resumed.next()).value?.kinds).toEqual(["files"]);

		const removed = [guest.next(), resumed.next()].map((next) =>
			expect(next).rejects.toMatchObject(DENIED),
		);
		await owner.remove({ workspaceId, target: { kind: "user", userId: ZOE } });
		await Promise.all(removed);
		const refused = await watch(STRANGER)
			.then((events) => events.next())
			.catch((error: unknown) => error);
		expect(refused).toMatchObject(DENIED);
	});

	it("finds a missed workspace signal on the bounded fallback read", async () => {
		const { env, workspaceId } = await seed();
		// Hold the ten-second fallback wait until the change is written.
		let elapse = () => {};
		const sleep = vi.spyOn(clock, "sleep").mockImplementation(
			() =>
				new Promise((resolve) => {
					elapse = resolve;
				}),
		);
		onTestFinished(() => sleep.mockRestore());
		const owner = as(env, ROBIN);
		const { cursor } = await owner.events({ workspaceId });
		const pending = owner.events({ workspaceId, after: cursor });
		await vi.waitFor(() =>
			expect(sleep.mock.calls.some(([ms]) => ms === 10_000)).toBe(true),
		);
		await owner.add({ workspaceId, email: "kai@example.test", role: "use" });
		elapse();
		await expect(pending).resolves.toEqual({
			cursor: expect.any(Number),
			kinds: ["access"],
		});
	});

	it("deletes collaborators, edges, links and keys with the workspace", async () => {
		const { env, engine, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		const { key } = await as(env, ROBIN).createLink({
			workspaceId,
			role: "use",
		});
		await as(env, ZOE).open({ workspaceId, shareKey: key });
		const { workspace: other } = await workspacesAs(
			env,
			ROBIN,
		).workspaces.create({ name: "Kept", visibility: "private" });
		await invite(env, other.id, ROBIN, "kai@example.test", "use");
		const count = async (table: string) =>
			Number(
				(await engine.query(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n,
			);
		const tables = [
			"os_workspace_collaborators",
			"os_workspace_access_edges",
			"os_workspace_share_links",
			"os_workspace_share_keys",
		];
		const robin = workspacesAs(env, ROBIN);
		await robin.workspaces.archive({ workspaceId });
		await robin.workspaces.delete({ workspaceId });
		// Only the other workspace's grant to Kai remains.
		expect(await Promise.all(tables.map(count))).toEqual([1, 1, 0, 0]);
		await expect(as(env, KAI).open({ workspaceId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect((await as(env, KAI).open({ workspaceId: other.id })).role).toBe(
			"use",
		);
	});

	it("rejects a share key from a tedi in another organization without writing a grant", async () => {
		const { env, engine, workspaceId } = await seed();
		await seedTedi(engine, "org-2");
		const { key } = await as(env, ROBIN).createLink({
			workspaceId,
			role: "use",
		});
		const tedi = createRouterClient(osCollaboratorsContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				...context(env, ZOE),
				user: undefined,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Id": TEDI,
					"X-Tedix-Tedi-Scopes": "apps:read",
				}),
			},
		});

		await expect(
			tedi.open({ workspaceId, shareKey: key }),
		).rejects.toMatchObject(DENIED);
		expect(
			(
				await engine.query(
					"SELECT id FROM os_workspace_access_edges WHERE workspace_id = $1 AND target_user_id = $2",
					[workspaceId, TEDI],
				)
			).rows,
		).toEqual([]);
	});

	it("gives each person one default link per role and re-uses it on every copy", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		const robin = as(env, ROBIN);
		// Sequential and concurrent copies reuse the link but mint distinct keys.
		const first = await robin.createLink({ workspaceId, role: "use" });
		const [second, third] = await Promise.all([
			robin.createLink({ workspaceId, role: "use" }),
			robin.createLink({ workspaceId, role: "use" }),
		]);
		expect([second.link.id, third.link.id]).toEqual([
			first.link.id,
			first.link.id,
		]);
		expect(new Set([first.key, second.key, third.key]).size).toBe(3);
		const { key } = second;
		expect((await as(env, LEE).open({ workspaceId, shareKey: key })).role).toBe(
			"use",
		);

		// Another role and another person each get their own link.
		const build = await robin.createLink({ workspaceId, role: "build" });
		const kai = await as(env, KAI).createLink({ workspaceId, role: "use" });
		expect(new Set([first, build, kai].map((made) => made.link.id)).size).toBe(
			3,
		);

		// Turning the default link off ends its keys; the next copy is a new link.
		await robin.remove({
			workspaceId,
			target: { kind: "link", linkId: first.link.id },
		});
		await expect(
			as(env, STRANGER).open({ workspaceId, shareKey: key }),
		).rejects.toMatchObject(DENIED);
		const fresh = await robin.createLink({ workspaceId, role: "use" });
		expect(fresh.link.id).not.toBe(first.link.id);

		// Someone who can only use the workspace cannot make a build link.
		await robin.add({ workspaceId, email: "kai@example.test", role: "use" });
		await expect(
			as(env, KAI).createLink({ workspaceId, role: "build" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	it("caps link joiners at the link creator's role", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		const { key } = await as(env, KAI).createLink({
			workspaceId,
			role: "build",
		});
		expect((await as(env, ZOE).open({ workspaceId, shareKey: key })).role).toBe(
			"build",
		);
		// Kai drops to use: Zoe drops with him, live, with no rewrite of her edge.
		await invite(env, workspaceId, ROBIN, "kai@example.test", "use");
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");
	});

	it("previews and applies transitive removal, with keepUsers re-rooting", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		await invite(env, workspaceId, KAI, "zoe@example.test", "build");
		await invite(env, workspaceId, ZOE, "lee@example.test", "use");

		await expect(
			as(env, KAI).remove({
				workspaceId,
				target: { kind: "user", userId: LEE },
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const target = { kind: "user" as const, userId: KAI };
		const preview = await as(env, ROBIN).previewRemove({ workspaceId, target });
		expect(preview.affected.map((a) => [a.userId, a.newRole])).toEqual([
			[KAI, null],
			[LEE, null],
			[ZOE, null],
		]);

		await as(env, ROBIN).remove({
			workspaceId,
			target,
			keepUserIds: [ZOE],
		});
		await expect(as(env, KAI).open({ workspaceId })).rejects.toMatchObject(
			DENIED,
		);
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("build");
		// Lee was added by Zoe, so keeping Zoe keeps Lee.
		expect((await as(env, LEE).open({ workspaceId })).role).toBe("use");
	});

	it("lists a shared workspace as new once the person is added, until dismissed", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		const listed = {
			workspaceId,
			title: "Reddit research",
			ownerName: "Robin",
		};
		expect((await as(env, ZOE).listShared({})).items).toMatchObject([
			{ ...listed, isNew: true },
		]);
		// It is on nobody else's list: not the sharer's, not a stranger's.
		expect((await as(env, ROBIN).listShared({})).items).toEqual([]);
		expect((await as(env, STRANGER).listShared({})).items).toEqual([]);
		await as(env, ZOE).open({ workspaceId });
		expect((await as(env, ZOE).listShared({})).items).toMatchObject([
			{ ...listed, isNew: false },
		]);
		await invite(env, workspaceId, ROBIN, "lee@example.test", "use");
		await as(env, ROBIN).remove({
			workspaceId,
			target: { kind: "user", userId: LEE },
		});
		expect((await as(env, LEE).listShared({})).items).toEqual([]);
		await as(env, ZOE).dismissShared({ workspaceId });
		expect((await as(env, ZOE).listShared({})).items).toEqual([]);
		// Dismissing hides it; it does not revoke access.
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");
	});

	it("hides an opened shared workspace once access is removed, and lists it again on re-grant", async () => {
		const { env, workspaceId } = await seed();
		const listed = {
			workspaceId,
			title: "Reddit research",
			ownerName: "Robin",
		};
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		await as(env, ZOE).open({ workspaceId });
		expect((await as(env, ZOE).listShared({})).items).toMatchObject([
			{ ...listed, isNew: false },
		]);
		await as(env, ROBIN).remove({
			workspaceId,
			target: { kind: "user", userId: ZOE },
		});
		await expect(as(env, ZOE).open({ workspaceId })).rejects.toMatchObject(
			DENIED,
		);
		expect((await as(env, ZOE).listShared({})).items).toEqual([]);
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		expect((await as(env, ZOE).listShared({})).items).toMatchObject([
			{ ...listed, isNew: false },
		]);
	});

	it("lets a member ask for access that only the owner can give, once", async () => {
		const { env, workspaceId } = await seed();
		await expect(
			as(env, STRANGER).askAccess({ workspaceId, role: "use" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			await as(env, KAI).askAccess({ workspaceId, role: "use" }),
		).toMatchObject({ isNew: true });
		expect(
			await as(env, KAI).askAccess({ workspaceId, role: "use" }),
		).toMatchObject({ isNew: false });
		// Asking gives nothing, and the person who asked cannot answer.
		await expect(as(env, KAI).open({ workspaceId })).rejects.toMatchObject(
			DENIED,
		);
		expect((await as(env, KAI).accessRequests({})).items).toEqual([]);
		const { items } = await as(env, ROBIN).accessRequests({});
		expect(items).toMatchObject([
			{ from: { email: "kai@example.test" }, title: "Reddit research" },
		]);
		const answer = { requestId: items[0]!.id, give: true };
		await expect(as(env, KAI).answerAccess(answer)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await as(env, ROBIN).answerAccess(answer);
		expect(await as(env, KAI).open({ workspaceId })).toMatchObject({
			role: "use",
			mayAskForMore: true,
		});
		await expect(
			as(env, ROBIN).answerAccess({ ...answer, give: false }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// More access on top of what they have, and a request turned down.
		await as(env, KAI).askAccess({ workspaceId, role: "build" });
		const [more] = (await as(env, ROBIN).accessRequests({})).items;
		await as(env, ROBIN).answerAccess({ requestId: more!.id, give: false });
		expect((await as(env, KAI).open({ workspaceId })).role).toBe("use");
		await expect(
			as(env, KAI).askAccess({ workspaceId, role: "use" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("lets same-organization build collaborators in, but only the owner archives", async () => {
		const { env, workspaceId } = await seed();
		const kai = workspacesAs(env, KAI);
		await invite(env, workspaceId, ROBIN, "kai@example.test", "use");
		// A use collaborator never reaches the full workspace routes.
		await expect(kai.workspaces.get({ workspaceId })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		expect((await kai.workspaces.get({ workspaceId })).workspace.id).toBe(
			workspaceId,
		);
		await expect(kai.workspaces.archive({ workspaceId })).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
	});

	it("limits builders to their direct grants while owners can change effective access", async () => {
		const { env, workspaceId } = await seed();
		const { key } = await as(env, ROBIN).createLink({
			workspaceId,
			role: "build",
		});
		await as(env, KAI).open({ workspaceId, shareKey: key });
		await invite(env, workspaceId, KAI, "zoe@example.test", "build");
		await expect(
			as(env, KAI).setRole({ workspaceId, userId: KAI, role: "use" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		await as(env, KAI).setRole({ workspaceId, userId: ZOE, role: "use" });
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");
		await as(env, KAI).setRole({ workspaceId, userId: ZOE, role: "build" });
		await expect(
			as(env, ROBIN).setRole({ workspaceId, userId: ROBIN, role: "use" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			as(env, ROBIN).setRole({ workspaceId, userId: STRANGER, role: "use" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			as(env, STRANGER).setRole({ workspaceId, userId: KAI, role: "use" }),
		).rejects.toMatchObject(DENIED);

		// Kai joined through the build link; his role is set without it.
		const changed = await as(env, ROBIN).setRole({
			workspaceId,
			userId: KAI,
			role: "use",
		});
		expect(changed.affected.map((a) => [a.userId, a.newRole])).toEqual([
			[KAI, "use"],
			[ZOE, "use"],
		]);
		expect((await as(env, KAI).open({ workspaceId })).role).toBe("use");
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");

		await as(env, ROBIN).setRole({ workspaceId, userId: KAI, role: "build" });
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("build");
	});

	it("redeems, changes and revokes a share link without storing its key in plaintext", async () => {
		const { env, engine, workspaceId } = await seed();
		const owner = as(env, ROBIN);
		const lee = as(env, LEE);
		const { link, key } = await owner.createLink({
			workspaceId,
			role: "use",
			label: "Reviewers",
		});
		const { rows: stored } = await engine.query(
			"SELECT key_hash FROM os_workspace_share_keys",
		);
		expect(stored).toEqual([{ key_hash: expect.not.stringContaining(key) }]);
		expect((await lee.open({ workspaceId, shareKey: key })).role).toBe("use");
		await invite(env, workspaceId, ROBIN, "kai@example.test", "build");
		await expect(
			as(env, KAI).updateLink({ workspaceId, linkId: link.id, role: "build" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });

		const linkInput = { workspaceId, linkId: link.id };
		await owner.updateLink({ ...linkInput, role: "build" });
		expect((await lee.open({ workspaceId })).role).toBe("build");
		expect((await as(env, ZOE).open({ workspaceId, shareKey: key })).role).toBe(
			"build",
		);

		const lowered = await owner.updateLink({ ...linkInput, role: "use" });
		expect(lowered.affected.map((a) => [a.userId, a.newRole])).toEqual([
			[LEE, "use"],
			[ZOE, "use"],
		]);

		const removal = {
			workspaceId,
			target: { kind: "link" as const, linkId: link.id },
		};
		const preview = await owner.previewRemove(removal);
		expect(preview.affected.map((a) => [a.userId, a.newRole])).toEqual([
			[LEE, null],
			[ZOE, null],
		]);
		await owner.remove(removal);
		await expect(lee.open({ workspaceId })).rejects.toMatchObject(DENIED);
		await expect(
			owner.updateLink({ ...linkInput, role: "use" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("lets an organization admin, not any member, change roles in an organization workspace", async () => {
		const { env, engine, workspaceId } = await seed("org");
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "build");
		await expect(
			as(env, KAI).setRole({ workspaceId, userId: ZOE, role: "use" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await engine.exec(
			"UPDATE organization_members SET role = 'admin' WHERE id = 'm-kai'",
		);
		await as(env, KAI).setRole({ workspaceId, userId: ZOE, role: "use" });
		expect((await as(env, ZOE).access({ workspaceId })).role).toBe("use");
	});
});

describe("telling a person that a workspace was shared with them", () => {
	/** Turn push on, give everyone a device, and collect what is sent. */
	async function seedWithDevices() {
		const seeded = await seed();
		const env = {
			...seeded.env,
			VAPID_PUBLIC_KEY: "public",
			VAPID_PRIVATE_KEY: "private",
			VAPID_SUBJECT: "mailto:push@example.test",
		} as TestEnv;
		const db = context(env, ROBIN).db;
		for (const [sub, organizationId] of [
			[ROBIN, "org-1"],
			[KAI, "org-1"],
			[ZOE, "org-2"],
			[LEE, "org-2"],
			[STRANGER, "org-2"],
		] as const) {
			const userId = `user-${sub}`;
			await seeded.engine.query(
				"UPDATE organization_members SET user_id = $1 WHERE user_id = $2",
				[userId, sub],
			);
			await seeded.engine.exec(signInIdentities({ [userId]: sub }));
			await savePushConfig(
				db,
				{ organizationId, userId },
				"subscription:device",
				{
					endpoint: `https://fcm.googleapis.com/${sub}`,
					expirationTime: null,
					keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
				},
			);
		}
		const sent: Array<{ endpoint: string; payload: Record<string, string> }> =
			[];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (endpoint: string, init: { body: string }) => {
				sent.push({ endpoint, payload: JSON.parse(init.body) });
				return new Response(null, { status: 201 });
			}),
		);
		onTestFinished(() => vi.unstubAllGlobals());
		return { ...seeded, env, sent };
	}

	it("sends one push to a newly added person and to nobody else", async () => {
		const { env, workspaceId, sent } = await seedWithDevices();
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		expect(sent).toEqual([
			{
				endpoint: `https://fcm.googleapis.com/${ZOE}`,
				payload: expect.objectContaining({
					url: `/shared/workspace/${workspaceId}`,
				}),
			},
		]);
		// Changing the role of someone who already has access is not news.
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "build");
		// A stranger cannot hand out access, so Lee never hears the name.
		await expect(
			as(env, STRANGER).add({
				workspaceId,
				email: "lee@example.test",
				role: "use",
			}),
		).rejects.toMatchObject(DENIED);
		// The owner adding themselves is refused too.
		await expect(
			as(env, ROBIN).add({
				workspaceId,
				email: "robin@example.test",
				role: "use",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(sent).toHaveLength(1);
	});

	it("keeps the access when the push cannot be delivered", async () => {
		const { env, workspaceId } = await seedWithDevices();
		vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		onTestFinished(() => warn.mockRestore());
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect((await as(env, ZOE).open({ workspaceId })).role).toBe("use");
	});
});

describe("leaving a workspace", () => {
	it("lets a use collaborator leave but prevents them from removing someone else", async () => {
		const { env, workspaceId } = await seed();
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		await invite(env, workspaceId, ROBIN, "lee@example.test", "use");
		const guest = as(env, ZOE);
		const otherGrant = {
			workspaceId,
			target: { kind: "user" as const, userId: LEE },
		};
		await expect(guest.previewRemove(otherGrant)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(guest.remove(otherGrant)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await guest.leave({ workspaceId });
		await expect(guest.open({ workspaceId })).rejects.toMatchObject(DENIED);
		expect((await guest.listShared({})).items).toEqual([]);
		await expect(guest.leave({ workspaceId })).rejects.toMatchObject(DENIED);
		expect((await as(env, LEE).open({ workspaceId })).role).toBe("use");
	});

	it("refuses the owner", async () => {
		const { env, workspaceId } = await seed();
		expect((await as(env, ROBIN).access({ workspaceId })).leave).toBe("owner");
		await expect(as(env, ROBIN).leave({ workspaceId })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(
			as(env, ROBIN).remove({
				workspaceId,
				target: { kind: "user", userId: ROBIN },
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await as(env, ROBIN).open({ workspaceId })).isOwner).toBe(true);
	});

	it("refuses someone whose access comes from the whole organization", async () => {
		const { env, workspaceId } = await seed("org");
		expect((await as(env, KAI).access({ workspaceId })).leave).toBe(
			"organization",
		);
		await expect(as(env, KAI).leave({ workspaceId })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect((await as(env, KAI).open({ workspaceId })).role).toBe("build");
	});

	it("refuses someone who joined through a share link until the link is off", async () => {
		const { env, workspaceId } = await seed();
		const { link, key } = await as(env, ROBIN).createLink({
			workspaceId,
			role: "use",
		});
		await as(env, ZOE).open({ workspaceId, shareKey: key });
		// Invited by name as well: the link would still let her straight back in.
		await invite(env, workspaceId, ROBIN, "zoe@example.test", "use");
		expect((await as(env, ZOE).access({ workspaceId })).leave).toBe("link");
		await expect(as(env, ZOE).leave({ workspaceId })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});

		await as(env, ROBIN).remove({
			workspaceId,
			target: { kind: "link", linkId: link.id },
		});
		expect((await as(env, ZOE).access({ workspaceId })).leave).toBe("allowed");
		await as(env, ZOE).leave({ workspaceId });
		await expect(as(env, ZOE).open({ workspaceId })).rejects.toMatchObject(
			DENIED,
		);
	});
});

describe("people suggestions for invites", () => {
	function teamReader(env: TestEnv, sub: string, permissions: string[]) {
		const base = context(env, sub);
		return createRouterClient(osCollaboratorsContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				...base,
				user: { ...base.user, permissions },
			} as BaseContext,
		});
	}

	it("finds people by part of a name or email, in the caller's organization only", async () => {
		const { env, engine } = await createEnv();
		await engine.exec(`
			INSERT INTO organization_members (id, organization_id, user_id, email, name, role, status, kind)
			VALUES ('m-kira','org-1','member-kira','kira@example.test','Kira Fictional','member','active','human'),
			       ('m-kit','org-1','member-kit','kit@example.test','Kai Invited','member','invited','human'),
			       ('m-kbot','org-1','member-kbot','kbot@example.test','Kai Helper','member','active','external_agent'),
			       ('m-kay','org-2','member-kay','kay@example.test','Kai Elsewhere','member','active','human');
		`);
		const robin = teamReader(env, ROBIN, ["team:read"]);
		// A name match, case-insensitive: only active people, never agents, never org-2.
		expect((await robin.suggestPeople({ query: "KAI" })).people).toEqual([
			{
				userId: KAI,
				email: "kai@example.test",
				name: "Kai",
				principalKind: "user",
			},
		]);
		// An email match.
		expect(
			(await robin.suggestPeople({ query: "kira@" })).people.map(
				(person) => person.userId,
			),
		).toEqual(["member-kira"]);
		// The caller is never suggested to themselves.
		expect((await robin.suggestPeople({ query: "robin" })).people).toEqual([]);
	});

	it("matches the typed text as written, not as wildcards", async () => {
		const { env } = await createEnv();
		const zoe = teamReader(env, ZOE, ["team:read"]);
		// % and _ are not wildcards.
		expect((await zoe.suggestPeople({ query: "%" })).people).toEqual([]);
		expect((await zoe.suggestPeople({ query: "l_e" })).people).toEqual([]);
	});

	it("requires team read permission and an active organization context", async () => {
		const { env } = await createEnv();
		await expect(
			teamReader(env, ROBIN, ["os:read"]).suggestPeople({ query: "kai" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const base = context(env, ROBIN);
		const noOrganization = createRouterClient(osCollaboratorsContractRouter, {
			interceptors: [workspaceTestRequest],
			context: {
				...base,
				organizationId: undefined,
				user: { ...base.user, permissions: ["team:read"] },
			} as BaseContext,
		});
		await expect(
			noOrganization.suggestPeople({ query: "kai" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	});
});
