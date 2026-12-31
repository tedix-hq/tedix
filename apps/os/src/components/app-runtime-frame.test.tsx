import {
	GadgetTiming,
	useGadgetTiming,
	GadgetDrawn,
} from "./use-gadget-timing";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { markdownDocument } from "@tedix/api-contract/utils/os-document";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { publishOutputLive } from "@/lib/output-live-channel";
import { AppRuntimeFrame } from "./app-runtime-frame";
import { SavedFileOpening } from "./saved-file-opening";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());

describe("runtime app frame", () => {
	it("sends one anonymous result per enabled open, even after a second draw", async () => {
		const node = document.createElement("div");
		const root = createRoot(node);
		const meta = document.createElement("meta");
		meta.name = "gadget-timing";
		meta.content = "enabled";
		const send = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(null, { status: 204 }));
		function Panel({ id }: { id: string }) {
			const finish = useGadgetTiming(id, "sheet", false);
			return (
				<GadgetTiming.Provider value={finish}>
					<GadgetDrawn />
					<GadgetDrawn />
				</GadgetTiming.Provider>
			);
		}
		vi.useFakeTimers();
		try {
			await act(async () => root.render(<Panel id="disabled" />));
			await act(async () => {
				vi.advanceTimersByTime(60);
			});
			expect(send).not.toHaveBeenCalled();
			document.head.append(meta);
			await act(async () => root.render(<Panel id="private" />));
			await act(async () => {
				vi.advanceTimersByTime(60);
			});
			await act(async () => root.unmount());
			expect(send).toHaveBeenCalledTimes(1);
			expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
				gadgetOpen: {
					category: "sheet",
					failure: "none",
					usableMs: expect.any(Number),
				},
			});
		} finally {
			meta.remove();
			vi.useRealTimers();
		}
	});
	it("lets the app copy and translate and nothing more", async () => {
		let src = "";
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			(value: string) => {
				src = value;
			},
		);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		await act(async () => {
			root.render(
				<AppRuntimeFrame
					html="<p>app</p>"
					title="Fictional app"
					onCall={async () => ({ ok: true, value: null }) as never}
				/>,
			);
		});
		const frame = node.querySelector("iframe")!;
		expect(frame.getAttribute("allow")).toBe(
			"clipboard-write; translator; language-detector",
		);
		expect(
			JSON.parse(new URL(src).searchParams.get("permissions") ?? "{}"),
		).toEqual({ clipboardWrite: {}, translator: {}, languageDetector: {} });
		const proxy = frame.contentWindow!;
		const postMessage = vi
			.spyOn(proxy, "postMessage")
			.mockImplementation(() => {});
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: proxy,
					origin: window.location.origin,
					data: {
						jsonrpc: "2.0",
						method: "ui/notifications/sandbox-proxy-ready",
					},
				}),
			);
		});
		expect(postMessage).toHaveBeenCalledWith(
			{
				jsonrpc: "2.0",
				method: "ui/notifications/sandbox-resource-ready",
				params: {
					html: "<p>app</p>",
					csp: {
						connectDomains: [],
						resourceDomains: ["data:"],
						frameDomains: [],
						baseUriDomains: [],
					},
				},
			},
			window.location.origin,
		);
		await act(async () => root.unmount());
		node.remove();
	});
	it("keeps presenting slides when the private speaker window cannot open", async () => {
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		try {
			await act(async () =>
				root.render(
					<AppRuntimeFrame
						html="<p>slides</p>"
						title="Slides"
						speaker={{ slot: "slides" }}
						onCall={vi.fn()}
					/>,
				),
			);
			const proxy = node.querySelector("iframe")!.contentWindow!;
			await act(async () => {
				window.dispatchEvent(
					new MessageEvent("message", {
						source: proxy,
						origin: window.location.origin,
						data: {
							jsonrpc: "2.0",
							method: "tedix/present",
							params: { active: true, speaker: "open" },
						},
					}),
				);
			});
			expect(open).toHaveBeenCalledOnce();
			expect(node.querySelector("[data-presenting=true]")).not.toBeNull();
		} finally {
			await act(async () => root.unmount());
			node.remove();
		}
	});
	it("passes on the errors its own app reports and nobody else's", async () => {
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		const onError = vi.fn();
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		await act(async () => {
			root.render(
				<AppRuntimeFrame
					html="<p>app</p>"
					title="Fictional app"
					onCall={async () => ({ ok: true, value: null }) as never}
					onError={onError}
				/>,
			);
		});
		const frame = node.querySelector("iframe")!;
		const send = (
			params: unknown,
			source: MessageEventSource | null = frame.contentWindow,
			origin = window.location.origin,
		) =>
			act(async () => {
				window.dispatchEvent(
					new MessageEvent("message", {
						source,
						origin,
						data: { jsonrpc: "2.0", method: "tedix/error", params },
					}),
				);
			});
		await send({ kind: "error", message: "TypeError: x", line: 3 });
		expect(onError).toHaveBeenCalledExactlyOnceWith({
			kind: "error",
			message: "TypeError: x",
			line: 3,
		});
		// Another window, another origin or a made-up shape reaches nobody.
		await send({ kind: "error", message: "Forged" }, window);
		await send(
			{ kind: "error", message: "Forged" },
			frame.contentWindow,
			"https://untrusted.example",
		);
		await send({ kind: "notice", message: "Not an error" });
		await send({ kind: "error" });
		expect(onError).toHaveBeenCalledTimes(1);
		await act(async () => root.unmount());
		node.remove();
	});
	it("saves an app the person left with unsaved changes before it is closed", async () => {
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		// The test browser has no way to move a running frame.
		const move = vi.fn(function (this: HTMLElement, frame: Node) {
			this.append(frame);
		});
		Object.assign(Element.prototype, { moveBefore: move });
		vi.useFakeTimers();
		const onCall = vi.fn(async () => ({ ok: true, value: "saved" }) as never);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		try {
			await act(async () =>
				root.render(
					<AppRuntimeFrame html="<p>app</p>" title="Doc" onCall={onCall} />,
				),
			);
			const frame = node.querySelector("iframe")!;
			const proxy = { postMessage: vi.fn() } as unknown as Window;
			vi.spyOn(frame, "contentWindow", "get").mockReturnValue(proxy);
			const send = (data: object) =>
				act(async () => {
					window.dispatchEvent(
						new MessageEvent("message", {
							source: proxy,
							origin: window.location.origin,
							data: { jsonrpc: "2.0", ...data },
						}),
					);
				});
			await send({ method: "ui/notifications/sandbox-proxy-ready" });
			await send({ method: "tedix/unsaved", params: { unsaved: true } });
			const closing = new Event("beforeunload", { cancelable: true });
			window.dispatchEvent(closing);
			expect(closing.defaultPrevented).toBe(true);

			await act(async () => root.unmount());
			await vi.advanceTimersByTimeAsync(2000);
			expect(proxy.postMessage).toHaveBeenCalledWith(
				{ jsonrpc: "2.0", method: "tedix/leaving" },
				window.location.origin,
			);
			expect(frame.isConnected).toBe(true);
			await send({
				id: 7,
				method: "tedix/call",
				params: { method: "outputs.patch", args: {} },
			});
			expect(onCall).toHaveBeenCalledWith("outputs.patch", {});
			expect(proxy.postMessage).toHaveBeenCalledWith(
				{ jsonrpc: "2.0", id: 7, result: "saved" },
				window.location.origin,
			);
			await send({ method: "tedix/unsaved", params: { unsaved: false } });
			await vi.advanceTimersByTimeAsync(100);
			expect(frame.isConnected).toBe(false);
		} finally {
			vi.useRealTimers();
			Reflect.deleteProperty(Element.prototype, "moveBefore");
			node.remove();
		}
	});
	it("shows a load failure for an empty Updates app until Tedix or the app draws the view", async () => {
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		const render = (hostDrawsView: boolean) =>
			act(async () =>
				root.render(
					<AppRuntimeFrame
						html="<p>app</p>"
						title="Fictional app"
						hostDrawsView={hostDrawsView}
						emptyError="Updates couldn’t load, so try again."
						onCall={async () => ({ ok: true, value: null }) as never}
					/>,
				),
			);
		await render(false);
		const proxy = node.querySelector("iframe")!.contentWindow!;
		vi.spyOn(proxy, "postMessage").mockImplementation(() => {});
		const send = (method: string, params: object) =>
			act(async () => {
				window.dispatchEvent(
					new MessageEvent("message", {
						source: proxy,
						origin: window.location.origin,
						data: { jsonrpc: "2.0", method, params },
					}),
				);
			});
		const hidden = () =>
			node.querySelector<HTMLElement>("[data-app-runtime-frame]")!.hidden;
		await send("ui/notifications/sandbox-proxy-ready", {});
		await send("tedix/resize", { height: 240, empty: true });
		expect(hidden()).toBe(false);
		expect(node.querySelector('[role="alert"]')?.textContent).toContain(
			"Updates couldn’t load",
		);
		await render(true);
		expect(hidden()).toBe(true);
		await send("tedix/resize", { height: 0, empty: false });
		expect(hidden()).toBe(false);
		expect(node.querySelector('[role="alert"]')).toBeNull();
		await act(async () => root.unmount());
		node.remove();
	});
	it.each(["empty panel", "silent editor"])(
		"offers retry for a %s and recovers when content arrives",
		async (kind) => {
			vi.useFakeTimers();
			vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
				() => {},
			);
			const node = document.createElement("div");
			document.body.append(node);
			const root = createRoot(node);
			try {
				const editor = kind === "silent editor";
				await act(async () =>
					root.render(
						<AppRuntimeFrame
							title="Example"
							html="<div></div>"
							layout="fill"
							loadingContent={
								editor && (
									<QueryClientProvider client={new QueryClient()}>
										<SavedFileOpening
											workspaceId="workspace-1"
											outputId="output-1"
											content={{
												kind: "document",
												blocks: [],
												richText: markdownDocument("Saved words"),
											}}
											colorMode="light"
										/>
									</QueryClientProvider>
								)
							}
							onCall={async () => ({ ok: true, value: null }) as never}
						/>,
					),
				);
				const proxy = node.querySelector("iframe")!.contentWindow!;
				vi.spyOn(proxy, "postMessage").mockImplementation(() => {});
				const send = (method: string, params: object) =>
					act(async () => {
						window.dispatchEvent(
							new MessageEvent("message", {
								source: proxy,
								origin: window.location.origin,
								data: { jsonrpc: "2.0", id: 1, method, params },
							}),
						);
					});
				await send("ui/notifications/sandbox-proxy-ready", {});
				await send("tedix/resize", { height: 240, empty: !editor });
				expect(node.querySelector('[role="alert"]')).toBeNull();
				if (editor) {
					expect(node.querySelector('[role="status"]')?.textContent).toContain(
						"Starting the editor",
					);
					await act(async () => {
						vi.advanceTimersByTime(250);
					});
					expect(node.querySelector('[role="status"]')?.textContent).toContain(
						"read the saved copy",
					);
					expect(node.querySelector("[inert]")?.textContent).toContain(
						"Saved words",
					);
				}
				await act(async () => {
					vi.advanceTimersByTime(15000);
				});
				expect(node.querySelector('[role="alert"]')?.textContent).toContain(
					"Try again",
				);
				if (editor) {
					await send("tedix/call", { method: "app.ready" });
					await act(async () => {
						vi.advanceTimersByTime(50);
					});
				} else await send("tedix/resize", { height: 240, empty: false });
				expect(node.querySelector('[role="alert"]')).toBeNull();
				expect(node.querySelector("[data-saved-file-opening]")).toBeNull();
				expect(node.querySelector("iframe")?.contentWindow).toBe(proxy);
			} finally {
				await act(async () => root.unmount());
				node.remove();
				vi.useRealTimers();
			}
		},
	);
	it("tells its app about its own state changes and no other app's", async () => {
		vi.spyOn(HTMLIFrameElement.prototype, "src", "set").mockImplementation(
			() => {},
		);
		const node = document.createElement("div");
		document.body.append(node);
		const root = createRoot(node);
		await act(async () => {
			root.render(
				<AppRuntimeFrame
					html="<p>app</p>"
					title="Fictional app"
					onCall={async () => ({ ok: true, value: null }) as never}
					liveWorkspaceId="workspace-1"
					liveAppId="app-1"
				/>,
			);
		});
		const proxy = node.querySelector("iframe")!.contentWindow!;
		const postMessage = vi
			.spyOn(proxy, "postMessage")
			.mockImplementation(() => {});
		await act(async () => {
			window.dispatchEvent(
				new MessageEvent("message", {
					source: proxy,
					origin: window.location.origin,
					data: {
						jsonrpc: "2.0",
						method: "ui/notifications/sandbox-proxy-ready",
					},
				}),
			);
		});
		const notices = () =>
			postMessage.mock.calls.filter(
				([message]) => message?.method === "tedix/state-changed",
			).length;
		publishOutputLive("workspace-1", { t: "app", appId: "app-2" });
		publishOutputLive("workspace-2", { t: "app", appId: "app-1" });
		publishOutputLive("workspace-1", {
			t: "live.connection",
			connected: false,
		});
		expect(notices()).toBe(0);
		publishOutputLive("workspace-1", { t: "app", appId: "app-1" });
		expect(notices()).toBe(1);
		// A change may have been missed while the connection was down.
		publishOutputLive("workspace-1", { t: "live.connection", connected: true });
		expect(notices()).toBe(2);
		await act(async () => root.unmount());
		node.remove();
	});
});
