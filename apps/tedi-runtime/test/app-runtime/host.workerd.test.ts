import { env } from "cloudflare:workers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	SELF,
	runInDurableObject,
	runDurableObjectAlarm,
} from "cloudflare:test";
import { describe, expect, it, vi } from "vite-plus/test";
import { mintWorkspaceAppSession } from "@tedix/auth/workspace-app-session";
import type { WorkspaceAppHostDO } from "../../src/workspace-app-host-do";
import { appRuntimeCodeDigest } from "@tedix/api-contract/utils/app-runtime";
import {
	osGadgetCode,
	osGadgetCodeBlobs,
} from "@tedix/db/schema-pg/tables/os-apps";
import { workerCorePostgres } from "@tedix/db/test/worker-postgres";

const gadgetId = "22222222-2222-4222-8222-222222222222";
const revisionId = "33333333-3333-4333-8333-333333333333";
const namespace = (
	env as unknown as {
		WORKSPACE_APP_HOST: DurableObjectNamespace<WorkspaceAppHostDO>;
	}
).WORKSPACE_APP_HOST;
const hostWorkspaces = new WeakMap<object, string>();
function createHost() {
	const id = crypto.randomUUID();
	const stub = namespace.getByName(`fictional-org:${id}`);
	hostWorkspaces.set(stub, id);
	return stub;
}
const files = (version: string) => ({
	"client.js": "",
	"server.js": `
import { DurableObject } from 'cloudflare:workers';
let retained;
let retainedCaller;
const instances = new WeakMap();
export class App extends DurableObject {
  caller() { return this.env.CALLER; }
  freezeCaller() {
    const c = this.env.CALLER;
    let refused = 0;
    for (const change of [() => { c.role = 'owner'; }, () => { c.principal.id = 'forged'; }, () => { this.env.CALLER = {}; }, ...(c.guest ? [() => { c.guest.name = 'forged'; }] : [])]) {
      try { change(); } catch { refused++; }
    }
    return { caller: this.env.CALLER, refused };
  }
  rememberCaller() { retainedCaller = this.env.CALLER; return retainedCaller; }
  compareCaller() { return { previous: retainedCaller, current: this.env.CALLER, same: retainedCaller === this.env.CALLER }; }
  feedback(value) {
    if (!value || typeof value.text !== 'string' || Object.keys(value).some(k => k !== 'text')) throw new Error('Invalid feedback');
    this.ctx.storage.kv.put('feedback', { text: value.text, caller: this.env.CALLER });
    return this.ctx.storage.kv.get('feedback');
  }
  recover() { if (!['owner', 'build'].includes(this.env.CALLER.role)) throw new Error('Builder required'); this.ctx.storage.kv.delete('feedback'); return true; }
  async hold() { console.info('fixture_hold_trace', 'queue_hold_started'); await new Promise(resolve => setTimeout(resolve, 5000)); return true; }
  instance() { if (!instances.has(this.ctx)) instances.set(this.ctx, crypto.randomUUID()); return instances.get(this.ctx); }
  count() { const n = (this.ctx.storage.kv.get('n') || 0) + 1; this.ctx.storage.kv.put('n', n); return {n, version: '${version}'}; }
  log(value) { console.info('fixture_hold_trace', value); console.warn('warning', value); return value; }
  async logWhileRunning() { console.info('fixture_hold_trace', 'still running'); await new Promise(resolve => setTimeout(resolve, 5000)); return 'finished'; }
  onEvent(event) { this.count(); this.ctx.storage.kv.put('lastEvent', event); }
  lastEvent() { return this.ctx.storage.kv.get('lastEvent'); }
  readHost() { return this.ctx.storage.kv.get('hostSecret') ?? null; }
  async network() { try { await fetch('https://example.com'); return 'escaped'; } catch { return 'blocked'; } }
  async importEnv() { try { const { env } = await import('cloudflare:workers'); return env.SECRETS_MASTER_KEY || env.LOADER || env.API_SERVICE || env.TEDIX ? 'escaped' : 'blocked'; } catch { return 'blocked'; } }
  async build() { return await this.env.TEDIX.outputsWrite('sheet', {}); }
  remember() { retained = this.env.TEDIX.dup(); return true; }
  async reuse() { try { return await retained.outputsWrite('sheet', {}); } finally { retained[Symbol.dispose](); retained = null; } }
}`,
});
async function call(
	stub: DurableObjectStub<WorkspaceAppHostDO>,
	options: {
		gadget?: string;
		revision?: string;
		version?: string;
		method?: string;
		callId?: string;
		args?: unknown[];
		role?: "build" | "use" | "viewer";
		actorUserId?: string;
		guestName?: string;
		previewId?: string;
		principal?: string;
		principalKind?: string;
		token?: string;
	} = {},
) {
	const code = files(options.version ?? "v1");
	const token = options.token ?? (await mint(stub, code, options)).token;
	return stub.call({
		callId: options.callId,
		session: token,
		files: code,
		method: options.method ?? "count",
		args: options.args ?? [],
	});
}
async function mint(
	stub: DurableObjectStub<WorkspaceAppHostDO>,
	code: Record<string, string>,
	options: Parameters<typeof call>[1] = {},
) {
	return mintWorkspaceAppSession("fictional-app-test-key", {
		...scope(stub),
		gadgetId: options.gadget ?? gadgetId,
		revisionId: options.revision ?? revisionId,
		revision: options.revision ? 2 : 1,
		role: options.role ?? "use",
		principal: {
			kind: options.principalKind ?? "user",
			id: options.principal ?? "fictional-member",
		},
		grants: [{ slot: "sheet", operations: ["outputs.read", "outputs.write"] }],
		previewId: options.previewId,
		actorUserId: options.actorUserId,
		guestName: options.guestName,
		codeDigest: await appRuntimeCodeDigest(code),
	});
}
function scope(stub: DurableObjectStub<WorkspaceAppHostDO>) {
	return {
		organizationId: "fictional-org",
		workspaceId: hostWorkspaces.get(stub)!,
	};
}
type AppTail = {
	callId?: string;
	events: Array<{ logs: Array<{ level: string; message: string }> }>;
};
async function appTails(stub: DurableObjectStub<WorkspaceAppHostDO>) {
	return runInDurableObject(stub, async (_instance, state) => [
		...(await state.storage.list<AppTail>({ prefix: "app-tail:" })).values(),
	]);
}
describe("workspace app supervisor in workerd", () => {
	it("pauses the least recently used idle app to stay under the Dynamic Worker limit, keeping its storage", async () => {
		const stub = createHost();
		const [first, ...others] = Array.from({ length: 9 }, () =>
			crypto.randomUUID(),
		);
		expect(await call(stub, { gadget: first })).toEqual({
			n: 1,
			version: "v1",
		});
		const running = await call(stub, { gadget: first, method: "instance" });
		expect(await call(stub, { gadget: first, method: "instance" })).toBe(
			running,
		);
		for (const gadget of others) await call(stub, { gadget });
		expect(await call(stub, { gadget: first, method: "instance" })).not.toBe(
			running,
		);
		expect(await call(stub, { gadget: first })).toEqual({
			n: 2,
			version: "v1",
		});
	});
	it("counts saved billing answers in an app's storage without running the app, which goes on after", async () => {
		const stub = createHost();
		const [quoting, forgotten] = [crypto.randomUUID(), crypto.randomUUID()];
		await call(stub, {
			gadget: quoting,
			method: "feedback",
			args: [{ text: "get_org_usage returned 4177 credits." }],
		});
		await call(stub, { gadget: quoting });
		await call(stub, { gadget: forgotten });
		const count = async () => {
			const counts = [];
			let from: Parameters<typeof stub.billingReadCounts>[0];
			do {
				const slice = await stub.billingReadCounts(from);
				counts.push(...slice.counts);
				from = slice.next;
			} while (from);
			return counts;
		};
		const found = [
			{
				table: "app storage: key-value records",
				rows: 1,
				withFigure: 1,
				quoting: 1,
			},
		];
		expect(await count()).toEqual(found);
		expect(await call(stub, { gadget: quoting })).toMatchObject({ n: 2 });
		expect(await count()).toEqual(found);
	});
	it("applies a signed connection delivery only once across attempt IDs", async () => {
		const stub = createHost();
		const delivery = {
			principalKind: "connection_event",
			principal: "fixture-delivery",
			method: "onEvent",
			args: [{ id: "provider-post-1", data: { title: "Test post" } }],
		};
		await Promise.all([
			call(stub, { ...delivery, callId: crypto.randomUUID() }),
			call(stub, { ...delivery, callId: crypto.randomUUID() }),
		]);
		expect(await call(stub, { method: "lastEvent" })).toEqual(delivery.args[0]);
		await expect(
			call(stub, { method: "lastEvent", principalKind: "share_session" }),
		).rejects.toThrow("This app receives connection data");
		expect(await call(stub)).toEqual({ n: 2, version: "v1" });
	});

	it.each([
		{
			principalKind: "user",
			principal: "member",
			actorUserId: "member",
			role: "build" as const,
		},
		{
			principalKind: "external_agent",
			principal: "agent",
			actorUserId: "owner",
			role: "use" as const,
		},
		{
			principalKind: "app_trigger",
			principal: gadgetId + ":morning",
			actorUserId: "author",
			role: "build" as const,
		},
		{
			principalKind: "share_session",
			principal: "guest-session",
			guestName: "Maya",
			role: "use" as const,
		},
	])(
		"derives immutable caller context from the signed $principalKind session",
		async (options) => {
			const stub = createHost();
			const expected = {
				principal: { kind: options.principalKind, id: options.principal },
				...(options.actorUserId ? { actorUserId: options.actorUserId } : {}),
				organizationId: "fictional-org",
				workspaceId: hostWorkspaces.get(stub),
				gadgetId,
				role: options.role,
				preview: false,
				...(options.guestName
					? { guest: { name: options.guestName, selfReported: true } }
					: {}),
			};
			const token = (await mint(stub, files("v1"), options)).token;
			const forged = {
				principal: { kind: "user", id: "owner" },
				role: "owner",
				actorUserId: "owner",
				CALLER: { role: "owner" },
			};
			expect(
				await call(stub, {
					...options,
					token,
					method: "caller",
					args: [forged],
				}),
			).toEqual(expected);
			expect(
				await call(stub, { ...options, token, method: "freezeCaller" }),
			).toEqual({ caller: expected, refused: options.guestName ? 4 : 3 });
			expect(
				await call(stub, { ...options, method: "rememberCaller" }),
			).toEqual(expected);
			expect(
				await call(stub, { method: "compareCaller", principal: "next" }),
			).toMatchObject({
				previous: expected,
				current: { principal: { id: "next" }, role: "use" },
				same: false,
			});
		},
	);
	it("labels previews and sibling apps without sharing caller state", async () => {
		const stub = createHost();
		expect(
			await call(stub, { method: "caller", previewId: crypto.randomUUID() }),
		).toMatchObject({ preview: true, gadgetId });
		const other = crypto.randomUUID();
		expect(
			await call(stub, { method: "caller", gadget: other, principal: "other" }),
		).toMatchObject({
			preview: false,
			gadgetId: other,
			principal: { id: "other" },
		});
		expect(await call(stub, { method: "caller" })).toMatchObject({
			preview: false,
			gadgetId,
			principal: { id: "fictional-member" },
		});
	});
	it("validates feedback and separates ordinary writes from recovery using trusted context", async () => {
		const stub = createHost();
		await expect(
			call(stub, {
				method: "feedback",
				args: [{ text: "hello", actorUserId: "owner" }],
			}),
		).rejects.toThrow("Invalid feedback");
		expect(
			await call(stub, { method: "feedback", args: [{ text: "hello" }] }),
		).toMatchObject({
			text: "hello",
			caller: { role: "use", principal: { id: "fictional-member" } },
		});
		await expect(
			call(stub, { method: "recover", args: [{ role: "build" }] }),
		).rejects.toThrow("Builder required");
		expect(await call(stub, { method: "recover", role: "build" })).toBe(true);
	});
	it("rejects a queued revoked author before any app-local mutation", async () => {
		const stub = createHost();
		await call(stub);
		const token = (
			await mint(stub, files("v1"), {
				principalKind: "app_trigger",
				actorUserId: "author",
			})
		).token;
		const callId = crypto.randomUUID();
		const holding = call(stub, { method: "hold", callId }).catch(
			() => undefined,
		);
		await vi.waitFor(async () =>
			expect(
				(await appTails(stub)).some((trace) =>
					JSON.stringify(trace).includes("queue_hold_started"),
				),
			).toBe(true),
		);
		const queued = call(stub, { token }).then(
			() => "ran",
			() => "denied",
		);
		await stub.revokeSessions({
			...scope(stub),
			principalIds: ["author"],
			at: Math.floor(Date.now() / 1000),
		});
		await holding;
		expect(await queued).toBe("denied");
		expect(await call(stub)).toEqual({ n: 2, version: "v1" });
	});
	it("correlates actual console tails for queued and sibling app calls", async () => {
		const stub = createHost();
		const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
		await Promise.all(
			ids.map((callId, index) =>
				call(stub, {
					callId,
					method: "log",
					args: [String(index)],
					...(index === 2
						? { gadget: "44444444-4444-4444-8444-444444444444" }
						: {}),
				}),
			),
		);
		await vi.waitFor(async () => {
			const pending = await appTails(stub);
			expect(
				[
					...new Set(
						pending
							.filter((trace) => trace.callId)
							.map((trace) => trace.callId),
					),
				].sort(),
			).toEqual(ids.slice().sort());
			for (const [index, id] of ids.entries()) {
				const traces = pending.filter((item) => item.callId === id);
				expect(
					traces.flatMap((trace) =>
						trace.events.flatMap((event) => event.logs),
					),
				).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							level: "info",
							message: JSON.stringify(["fixture_hold_trace", String(index)]),
						}),
						expect.objectContaining({
							level: "warn",
							message: JSON.stringify(["warning", String(index)]),
						}),
					]),
				);
				expect(JSON.stringify(traces)).not.toContain("__tedix_app_trace__");
			}
		});
	});
	it("persists a console line before the app call completes", async () => {
		const stub = createHost();
		const callId = crypto.randomUUID();
		let finished = false;
		const running = call(stub, { callId, method: "logWhileRunning" }).then(
			(result) => {
				finished = true;
				return result;
			},
		);
		try {
			await vi.waitFor(
				async () => {
					const traces = await appTails(stub);
					expect(
						traces.some(
							(trace) =>
								trace.callId === callId &&
								JSON.stringify(trace.events).includes("still running"),
						),
					).toBe(true);
					expect(finished).toBe(false);
				},
				{ timeout: 4000 },
			);
		} finally {
			expect(await running).toBe("finished");
		}
	});
	it("tells a read of the app's own storage from a change, a used grant, a log line and a failure", async () => {
		const stub = createHost();
		const listFiles = {
			"client.js": "",
			"server.ts": `
import { applyImmutable, track } from "tedix:delta";
export class App {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  read() { return this.ctx.storage.kv.get('doc') ?? null; }
  add(item: string) {
    const doc = this.read() ?? { items: [] };
    const change = track(doc).beginChange();
    change.state.items.push(item);
    const { ops, value } = change.prepare();
    this.ctx.storage.kv.put('doc', value);
    return applyImmutable(doc, ops);
  }
  addThenFail() { this.add('kept'); throw new Error('row_changed'); }
  fail() { throw new Error('row_changed'); }
  async clear() { await this.ctx.storage.deleteAll(); }
  removeMissing() { return this.ctx.storage.kv.delete('missing'); }
  logged() { console.log('looked'); return this.read(); }
  async granted() { try { await this.env.TEDIX.outputsRead('sheet', {}); } catch {} return this.read(); }
}`,
		};
		const run = async (
			method: string,
			args: unknown[] = [],
			previewId?: string,
		) => {
			const { token } = await mint(stub, listFiles, { previewId });
			return stub.callTimed({
				callId: crypto.randomUUID(),
				declaredRead: true,
				session: token,
				files: listFiles,
				method,
				args,
			});
		};
		const read = { changed: false, readOnly: true };
		const changed = { changed: true, readOnly: false };
		const recorded = { changed: false, readOnly: false };
		expect(await run("read")).toMatchObject({ ...read, value: null });
		expect(await run("add", ["milk"])).toMatchObject({
			...changed,
			value: { items: ["milk"] },
		});
		expect(await run("read")).toMatchObject({
			...read,
			value: { items: ["milk"] },
		});
		expect(await run("removeMissing")).toMatchObject(read);
		expect(await run("addThenFail")).toMatchObject({
			...changed,
			failed: "row_changed",
		});
		await expect(run("fail")).rejects.toThrow("row_changed");
		expect(await run("logged")).toMatchObject(recorded);
		expect(await run("granted")).toMatchObject(recorded);
		expect(await run("clear")).toMatchObject(changed);
		expect(await run("read")).toMatchObject({ ...read, value: null });
		// A draft has its own storage; nobody else's screen shows it.
		expect(await run("add", ["draft"], crypto.randomUUID())).toMatchObject(
			recorded,
		);
		// Only the call that logged leaves a trace; a failure is in its run.
		await vi.waitFor(async () =>
			expect(
				(await appTails(stub)).map(({ events }) =>
					events[0]!.logs.map(({ message }) => message),
				),
			).toEqual([['["looked"]']]),
		);
	});
	it("isolates app SQLite from sibling apps and the supervisor", async () => {
		const stub = createHost();
		await runInDurableObject(stub, (_instance, state) => {
			state.storage.kv.put("hostSecret", "parent-only");
		});
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
		expect(await call(stub)).toEqual({ n: 2, version: "v1" });
		expect(
			await call(stub, { gadget: "44444444-4444-4444-8444-444444444444" }),
		).toEqual({ n: 1, version: "v1" });
		expect(await call(stub, { method: "readHost" })).toBe(null);
	});
	it("lists and deletes an app's own storage for a builder only, keeping host keys out", async () => {
		const stub = createHost();
		await runInDurableObject(stub, (_instance, state) => {
			state.storage.kv.put("hostSecret", "parent-only");
		});
		await call(stub, { method: "feedback", args: [{ text: "hello" }] });
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
		const code = files("v1");
		const builder = (await mint(stub, code, { role: "build" })).token;
		const first = await stub.storage({
			session: builder,
			operation: "list",
			limit: 1,
		});
		expect(first).toMatchObject({
			items: [{ key: "feedback", value: { text: "hello" } }],
			nextAfter: "feedback",
		});
		expect(
			await stub.storage({
				session: builder,
				operation: "list",
				after: "feedback",
				limit: 50,
			}),
		).toEqual({ items: [{ key: "n", value: 1, size: 1 }], nextAfter: null });
		for (const token of [
			(await mint(stub, code, { role: "use" })).token,
			(
				await mint(stub, code, {
					role: "build",
					previewId: "66666666-6666-4666-8666-666666666666",
				})
			).token,
		])
			await expect(
				(async () =>
					await stub.storage({
						session: token,
						operation: "delete",
						key: "n",
					}))(),
			).rejects.toThrow("App storage requires build access");
		expect(
			await stub.storage({ session: builder, operation: "delete", key: "n" }),
		).toEqual({ deleted: true });
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
	});
	it("aborts old code on revision changes and preserves app SQLite", async () => {
		const stub = createHost();
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
		expect(
			await call(stub, {
				revision: "55555555-5555-4555-8555-555555555555",
				version: "v2",
			}),
		).toEqual({ n: 2, version: "v2" });
	});
	it("runs a trigger's machine session like a caller with the same role", async () => {
		const stub = createHost();
		const trigger = {
			principalKind: "app_trigger",
			principal: `${gadgetId}:morning`,
		};
		expect(await call(stub, trigger)).toEqual({ n: 1, version: "v1" });
		// A departed author gets no app invocation, including local SQLite writes.
		await expect(
			call(stub, { ...trigger, role: "viewer", method: "count" }),
		).rejects.toThrow("App interaction requires use access");
		expect(await call(stub)).toEqual({ n: 2, version: "v1" });
	});
	it("blocks global fetch and refuses build operations for a use session", async () => {
		const stub = createHost();
		expect(await call(stub, { method: "network" })).toBe("blocked");
		expect(await call(stub, { method: "importEnv" })).toBe("blocked");
		await expect(call(stub, { method: "build" })).rejects.toThrow(
			/outputsWrite/,
		);
	});
	it("does not retain build authority when the next caller has use access", async () => {
		const stub = createHost();
		expect(await call(stub, { method: "build", role: "build" })).toEqual({
			recorded: true,
		});
		await expect(call(stub, { method: "build", role: "use" })).rejects.toThrow(
			/outputsWrite/,
		);
		expect(await call(stub, { method: "remember", role: "build" })).toBe(true);
		await expect(call(stub, { method: "reuse", role: "use" })).rejects.toThrow(
			"App capability expired",
		);
	});
	it("cuts a removed principal's live session and restarts apps without losing storage", async () => {
		const stub = createHost();
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
		const live = await mint(stub, files("v1"));
		const issuedAt = live.expiresAt - 300;
		expect(
			await stub.revokeSessions({
				...scope(stub),
				principalIds: ["fictional-member"],
				at: issuedAt,
			}),
		).toEqual({ restarted: 1 });
		await expect(call(stub, { token: live.token })).rejects.toThrow(
			"App access changed",
		);
		expect(await call(stub, { principal: "fictional-other" })).toEqual({
			n: 2,
			version: "v1",
		});
		const foreignScopeError = await stub
			.revokeSessions({
				organizationId: "another-org",
				workspaceId: hostWorkspaces.get(stub)!,
				principalIds: [],
				at: issuedAt,
			})
			.then(
				() => null,
				(error: unknown) => error,
			);
		expect(String(foreignScopeError)).toContain(
			"Workspace host scope mismatch",
		);
	});
	it("schedules trace-token expiry at its deadline and leaves no idle alarm", async () => {
		const stub = createHost();
		await call(stub, { callId: "fixture-quiet-call" });
		await runInDurableObject(stub, async (_instance, state) => {
			const links = [
				...state.storage.kv.list<{ expiresAt: number }>({
					prefix: "app-call:",
				}),
			];
			expect(links).toHaveLength(1);
			const [key, link] = links[0]!;
			expect(await state.storage.getAlarm()).toBe(link.expiresAt);
			state.storage.kv.put(key, { expiresAt: Date.now() - 1 });
		});
		await runDurableObjectAlarm(stub);
		await runInDurableObject(stub, async (_instance, state) => {
			expect([...state.storage.kv.list({ prefix: "app-call:" })]).toHaveLength(
				0,
			);
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});
	it("durably queues failed trace writes and redrives them through an alarm", async () => {
		const stub = createHost();
		await call(stub);
		const tailId = crypto.randomUUID();
		await stub.recordTail({
			tailId,
			...scope(stub),
			gadgetId,
			revisionId,
			events: [{ outcome: "fixture_unavailable" }],
		});
		await vi.waitFor(async () =>
			expect(
				await runInDurableObject(stub, async (_instance, state) => {
					const pending = await state.storage.get<{ failures?: number }>(
						`app-tail:${tailId}`,
					);
					return (
						pending?.failures === 1 && (await state.storage.getAlarm()) !== null
					);
				}),
			).toBe(true),
		);
		await runInDurableObject(stub, async (_instance, state) => {
			const key = `app-tail:${tailId}`;
			const trace = await state.storage.get<Record<string, unknown>>(key);
			await state.storage.put(key, { ...trace, events: [{ outcome: "ok" }] });
		});
		await runDurableObjectAlarm(stub);
		await vi.waitFor(async () =>
			expect(
				await runInDurableObject(stub, (_instance, state) =>
					state.storage.get(`app-tail:${tailId}`),
				),
			).toBeUndefined(),
		);
	});
	it("drops refused or exhausted traces and still delivers later ones", async () => {
		const stub = createHost();
		await call(stub);
		const trace = {
			...scope(stub),
			gadgetId,
			revisionId,
		};
		const rows = {
			"app-tail:0-refused": {
				...trace,
				tailId: "0-refused",
				events: [{ outcome: "fixture_rejected" }],
			},
			"app-tail:1-exhausted": {
				...trace,
				tailId: "1-exhausted",
				failures: 4,
				events: [{ outcome: "fixture_unavailable" }],
			},
			"app-tail:2-ok": {
				...trace,
				tailId: "2-ok",
				events: [{ outcome: "ok" }],
			},
		};
		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.delete([
				...(await state.storage.list({ prefix: "app-tail:" })).keys(),
			]);
			await state.storage.put(rows);
		});
		await runDurableObjectAlarm(stub);
		expect(
			await runInDurableObject(stub, async (_instance, state) => [
				...(await state.storage.list({ prefix: "app-tail:" })).keys(),
			]),
		).toEqual([]);
	});
});

describe("proposal facet lifecycle", () => {
	it("runs different draft code in fresh storage and deletes only the rejected facet", async () => {
		const stub = createHost();
		const previewId = crypto.randomUUID();
		expect(await call(stub)).toEqual({ n: 1, version: "v1" });
		expect(await call(stub, { previewId, version: "draft" })).toEqual({
			n: 1,
			version: "draft",
		});
		expect(await call(stub, { previewId, version: "draft" })).toEqual({
			n: 2,
			version: "draft",
		});
		const token = (await mint(stub, files("draft"), { previewId })).token;
		await stub.closeDraft({
			...scope(stub),
			gadgetId,
			proposalId: previewId,
			baseRevisionId: revisionId,
			merged: false,
		});
		await expect(
			call(stub, { previewId, version: "draft", token }),
		).rejects.toThrow("App draft closed");
		expect(await call(stub)).toEqual({ n: 2, version: "v1" });
		expect(
			await call(stub, { previewId: crypto.randomUUID(), version: "other" }),
		).toEqual({ n: 1, version: "other" });
		expect(
			await runInDurableObject(stub, (_instance, state) =>
				state.storage.kv.get(`code:app:${gadgetId}:draft:${previewId}`),
			),
		).toBeUndefined();
	});
	it("closes a merged preview and loads the new code while preserving live storage", async () => {
		const stub = createHost();
		const previewId = crypto.randomUUID();
		await call(stub);
		await call(stub, { previewId, version: "v2" });
		await stub.closeDraft({
			...scope(stub),
			gadgetId,
			proposalId: previewId,
			baseRevisionId: revisionId,
			merged: true,
		});
		await expect(call(stub)).rejects.toThrow("App revision changed");
		expect(
			await call(stub, { revision: crypto.randomUUID(), version: "v2" }),
		).toEqual({ n: 2, version: "v2" });
		await expect(call(stub, { previewId, version: "v2" })).rejects.toThrow(
			"App draft closed",
		);
	});
	it("reads a published revision's stored code when a warm call carries none", async () => {
		const coreSql = workerCorePostgres(
			(env as unknown as { CORE_DATABASE_URL: string }).CORE_DATABASE_URL,
		);
		// Files are stored once per organization and content; the code row
		// points at them by SHA-256, as revisions are written.
		const store = async (revision: string, code: Record<string, string>) => {
			const files = JSON.stringify(code);
			const sha256 = await sha256Hex(files);
			const createdAt = "2026-01-01T00:00:00Z";
			await coreSql.seed.insert(osGadgetCodeBlobs).values({
				organizationId: "fictional-org",
				sha256,
				files,
				codeLength: files.length,
				createdAt,
			});
			await coreSql.seed.insert(osGadgetCode).values({
				revisionId: revision,
				organizationId: "fictional-org",
				gadgetId,
				files: "",
				codeLength: files.length,
				createdAt,
				filesSha256: sha256,
			});
		};
		const stub = createHost();
		const revision = crypto.randomUUID();
		await store(revision, files("stored"));
		const { token } = await mint(stub, files("stored"), { revision });
		const bare = (method = "count") =>
			stub.call({ session: token, method, args: [] });
		expect(await bare()).toEqual({ n: 1, version: "stored" });
		expect(await bare()).toEqual({ n: 2, version: "stored" });

		// Stored code that does not hash to the signed digest never runs.
		const tampered = createHost();
		const other = crypto.randomUUID();
		await store(other, files("tampered"));
		const signed = await mint(tampered, files("signed"), { revision: other });
		// Through an async function, as call() does: matchers that inspect a raw
		// RPC promise start pipelined calls nobody awaits.
		await expect(
			(async () =>
				tampered.call({ session: signed.token, method: "count", args: [] }))(),
		).rejects.toThrow();

		// A draft always arrives with its files.
		const draft = await mint(stub, files("draft"), {
			previewId: crypto.randomUUID(),
		});
		await expect(
			(async () =>
				stub.call({ session: draft.token, method: "count", args: [] }))(),
		).rejects.toThrow("App code does not match the signed revision");
	});

	it("returns structured conflict and validation errors from the app call route", async () => {
		const stub = createHost();
		const reviewFiles = {
			"client.js": "",
			"server.js": `
export class App {
  async save(mode) {
    if (mode === "stale") throw new Error("row_changed");
    if (mode === "invalid") throw new Error("details_required");
    return { saved: true };
  }
}`,
		};
		const { token } = await mint(stub, reviewFiles);
		const post = (mode: string) =>
			SELF.fetch("https://tedi-runtime/__internal/workspace-app/call", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
				},
				body: JSON.stringify({
					session: token,
					files: reviewFiles,
					method: "save",
					args: [mode],
				}),
			});

		const ok = await post("ok");
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ saved: true });

		const stale = await post("stale");
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({
			error: { code: "CONFLICT", message: "row_changed" },
		});

		const invalid = await post("invalid");
		expect(invalid.status).toBe(422);
		expect(await invalid.json()).toEqual({
			error: { code: "UNPROCESSABLE_CONTENT", message: "details_required" },
		});
	});
});
