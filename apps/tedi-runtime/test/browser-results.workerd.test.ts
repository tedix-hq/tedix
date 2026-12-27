import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { browserTool } from "agents/browser/ai-sdk";
import { Lifecycle } from "agents/lifecycle";
import { expect, it } from "vite-plus/test";
import {
	browserResultTools,
	retainBrowserResult,
} from "../src/browser-results";
import {
	createTediBrowser,
	createTediBrowserSession,
	type BrowserSessionWindowEvent,
} from "../src/browser-session";
import type { TediComputerWorkspaceDO } from "../src/computer-workspace-do";
import {
	ScopedComputerWorkspace,
	computerWorkspaceScope,
} from "../src/computer-workspace-scope";

const bindings = env as unknown as {
	TEDI_COMPUTER_WORKSPACE: DurableObjectNamespace<TediComputerWorkspaceDO>;
	LOADER: WorkerLoader;
};

it("recovers the full browser result after a Computer restart only in its original scope", async () => {
	const workspace = (sessionKey: string) =>
		new ScopedComputerWorkspace(
			bindings.TEDI_COMPUTER_WORKSPACE,
			env,
			computerWorkspaceScope({ sessionKey }),
			"browser-test",
			async () => "test-tedi",
		).workspace;
	const sessionKey = crypto.randomUUID();
	const tail = "Last paragraph from the original page.";
	const source = "Article body. ".repeat(6_000) + tail;
	const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName(
		"browser-quick-action",
	);
	const result = await runInDurableObject(stub, async (_instance, state) => {
		const session = createTediBrowserSession({
			ctx: state,
			browser: {
				quickAction: async () =>
					Response.json({ success: true, result: source }),
			} as never,
			loader: bindings.LOADER,
			policy: undefined,
		});
		const raw = await session.tools.browser_markdown!.execute!(
			{ url: "https://example.com/article" } as never,
			{} as never,
		);
		return retainBrowserResult(raw, workspace(sessionKey));
	});
	if (!("resultId" in result) || result.nextOffset == null)
		throw new Error("Missing retained result or continuation");

	await abortAllDurableObjects();
	const read = (key: string) =>
		browserResultTools(workspace(key)).browser_read_result!.execute!(
			{
				resultId: result.resultId,
				mode: "text",
				offset: result.nextOffset,
			} as never,
			{} as never,
		);
	expect(await read(sessionKey)).toMatchObject({
		content: expect.stringContaining(tail),
	});
	await expect(read(crypto.randomUUID())).rejects.toThrow(/unavailable/);
});

it("reattaches to a named browser across turns and tells the model when expiry loses its tabs", async () => {
	const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName("tedi-browser-test");
	const alive = new Map<string, string[]>();
	const binding = {
		async fetch(input: RequestInfo | URL, init?: RequestInit) {
			const url = new URL(String(input));
			if (init?.method === "POST" && url.pathname === "/v1/devtools/browser") {
				const sessionId = `provider-session-${crypto.randomUUID()}`;
				alive.set(sessionId, []);
				return Response.json({ sessionId });
			}
			const tabs = alive.get(url.pathname.split("/")[4] ?? "");
			if (!tabs) return new Response("gone", { status: 410 });
			if (new Headers(init?.headers).get("Upgrade") !== "websocket")
				return Response.json([]);

			const pair = new WebSocketPair();
			pair[1].accept();
			pair[1].addEventListener("message", (event) => {
				const { id, method } = JSON.parse(String(event.data));
				let result: unknown;
				switch (method) {
					case "Target.createTarget": {
						const targetId = crypto.randomUUID();
						tabs.push(targetId);
						result = { targetId };
						break;
					}
					case "Target.getTargets":
						result = { targetInfos: tabs.map((targetId) => ({ targetId })) };
						break;
					default:
						throw new Error(`Unexpected CDP command: ${method}`);
				}
				pair[1].send(JSON.stringify({ id, result }));
			});
			return new Response(null, { status: 101, webSocket: pair[0] });
		},
	};
	await runInDurableObject(stub, async (instance, state) => {
		const policy = {
			mode: "persistent" as const,
			name: "research",
			keepAliveMs: 300_000,
		};
		const windows: BrowserSessionWindowEvent[] = [];
		const turn = () => {
			const namedBrowser = createTediBrowser({
				binding: binding as never,
				keepAliveMs: () => policy.keepAliveMs,
				guardrails: () => undefined,
			});
			new Lifecycle(instance).use(namedBrowser);
			return createTediBrowserSession({
				ctx: state,
				browser: binding as never,
				loader: bindings.LOADER,
				policy,
				namedBrowser,
				onWindow: (event) => void windows.push(event),
				// A fresh conversation scope cannot infer the restart from a prior SDK call.
				persistentTool: (options) =>
					browserTool({ ...options, scope: crypto.randomUUID() }),
			}).tools.browser_execute!;
		};
		const readTabs = `async () => {
			const { targetInfos } = await browser.cdp({ method: "Target.getTargets" });
			return targetInfos.map(({ targetId }) => targetId);
		}`;
		const opened = (await turn().execute!(
			{
				code: `async () => {
				const { targetId } = await browser.cdp({
					method: "Target.createTarget",
					params: { url: "about:blank" }
				});
				return targetId;
			}`,
			} as never,
			{} as never,
		)) as { result: string };
		const reused = await turn().execute!(
			{ code: readTabs } as never,
			{} as never,
		);
		expect(reused).toMatchObject({
			status: "completed",
			result: [opened.result],
		});
		expect(reused).not.toHaveProperty("notice");

		const expired = [...alive.keys()][0];
		alive.clear();
		const tool = turn();
		const restarted = await tool.execute!(
			{ code: readTabs } as never,
			{} as never,
		);
		expect(restarted).toMatchObject({ status: "completed", result: [] });
		expect(windows).toContainEqual(
			expect.objectContaining({ kind: "closed", sessionId: expired }),
		);
		const model = await tool.toModelOutput!({ output: restarted } as never);
		const modelText = JSON.stringify(model);
		expect(modelText).toMatch(/re-login/i);
		expect(modelText).not.toContain("provider-session-");
	});
});

it.each([undefined, "persistent" as const])(
	"refuses live view commands from a chat script and keeps the operator link (%s mode)",
	async (mode) => {
		const token = "fixture-operator-token";
		const received: string[] = [];
		const targetId = crypto.randomUUID();
		const binding = {
			async fetch(input: RequestInfo | URL, init?: RequestInit) {
				const url = new URL(String(input));
				if (init?.method === "POST")
					return Response.json({ sessionId: "chat-session" });
				if (new Headers(init?.headers).get("Upgrade") !== "websocket")
					return Response.json(
						url.pathname.endsWith("/json/list")
							? [
									{
										id: targetId,
										type: "page",
										url: "https://example.com/",
										title: "Example",
										devtoolsFrontendUrl: `https://live.browser.run/ui/view?jwt=${token}`,
									},
								]
							: { domains: [] },
					);
				const pair = new WebSocketPair();
				pair[1].accept();
				pair[1].addEventListener("message", (event) => {
					const { id, method } = JSON.parse(String(event.data));
					received.push(method);
					const result =
						method === "Cloudflare.getLiveView"
							? {
									devtoolsFrontendUrl: `https://live.browser.run/ui/view?jwt=${token}`,
								}
							: { targetInfos: [{ targetId, type: "page" }] };
					pair[1].send(JSON.stringify({ id, result }));
				});
				return new Response(null, { status: 101, webSocket: pair[0] });
			},
			quickAction: async () => Response.json({ success: true, result: "" }),
		};
		const refused = [
			"Cloudflare.getLiveView",
			"Cloudflare.handoff",
			"Target.sendMessageToTarget",
			"Target.exposeDevToolsProtocol",
		];
		const stub = bindings.TEDI_COMPUTER_WORKSPACE.getByName(
			`browser-chat-control-${mode}`,
		);
		await runInDurableObject(stub, async (_instance, state) => {
			const session = createTediBrowserSession({
				ctx: state,
				browser: binding as never,
				loader: bindings.LOADER,
				policy: mode && { mode, name: "research", keepAliveMs: 300_000 },
				chat: { key: "chat-control", control: binding as never },
			});
			const send = mode ? "browser.cdp" : "cdp.send";
			const output = await session.tools.browser_execute!.execute!(
				{
					code: `async () => {
						const errors = [];
						for (const method of ${JSON.stringify(refused)})
							await ${send}({ method, params: {} }).then(
								(result) => errors.push(JSON.stringify(result)),
								(error) => errors.push(String(error)),
							);
						await ${send}({ method: "Target.getTargets" });
						${mode ? "" : "await cdp.startSession();"}
						return errors;
					}`,
				} as never,
				{} as never,
			);
			expect(output).toMatchObject({
				status: "completed",
				result: refused.map((method) =>
					expect.stringContaining(`${method} is not available`),
				),
			});
			expect(JSON.stringify(output)).not.toContain(token);
			expect(received).toContain("Target.getTargets");
			expect(received.filter((method) => refused.includes(method))).toEqual([]);
			expect((await session.liveView())?.targets[0]?.url).toContain(token);
		});
	},
);
