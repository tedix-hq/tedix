import {
	DOC_SOURCE_TASKS_METHOD,
	type DocSourceTask,
} from "@/lib/doc-task-draft";
import { useOsFormattingPreferences } from "@/lib/format";
import {
	APP_RUNTIME_FORMATTING_METHOD,
	appRuntimeFormattingPreferences,
} from "@/lib/app-runtime-formatting";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	APP_RUNTIME_CALL_METHOD,
	APP_RUNTIME_ERROR_METHOD,
	APP_RUNTIME_FIGURE_SOURCE_CHANGED_METHOD,
	APP_RUNTIME_FOCUS_METHOD,
	APP_RUNTIME_LANGUAGE_METHOD,
	APP_RUNTIME_LEAVING_METHOD,
	APP_RUNTIME_NAVIGATE_METHOD,
	APP_RUNTIME_OUTPUTS_CHANGED_METHOD,
	APP_RUNTIME_COMMENTS_METHOD,
	APP_RUNTIME_OUTPUT_LIVE_METHOD,
	APP_RUNTIME_STATE_CHANGED_METHOD,
	APP_RUNTIME_TRANSLATE_TEXT_METHOD,
	APP_RUNTIME_TRANSLATION_METHOD,
	APP_RUNTIME_UNSAVED_METHOD,
	readAppRuntimeError,
	readAppRuntimeFocus,
	type AppRuntimeError,
	type AppRuntimeFocus,
	type AppRuntimeHostResult,
	type AppRuntimeOutputRevision,
} from "@/lib/app-runtime-protocol";
import type { AppRuntimeTranslationChannel } from "@/lib/app-runtime-translation";
import {
	finishedFiles,
	finishFrame,
	openFrame,
	type OpenFrame,
} from "@/lib/open-frames";
import {
	outputLiveChannel,
	subscribeOutputLive,
} from "@/lib/output-live-channel";
import { subscribeOutputRevisionNotices } from "@/lib/output-revision-notices";
import { showUnsavedWords } from "@/lib/unsaved-words-notice";
import { widgetSandboxUrl } from "@/lib/widget-sandbox-url";
import {
	APP_RUNTIME_THEME_METHOD,
	appRuntimeThemeCss,
	readAppRuntimeTheme,
	watchAppRuntimeTheme,
} from "@/lib/app-runtime-theme";
import {
	APP_RUNTIME_PRESENT_METHOD,
	APP_RUNTIME_PROXY_READY_METHOD,
	buildAppRuntimeResourceReady,
	postToAppRuntimeProxy,
	readAppRuntimeProxyMessage,
} from "./app-runtime-frame-resource";
import { useAppRuntimePresentation } from "./app-runtime-frame-presentation";
import { openSlidesSpeakerWindow, speakerFrame } from "./slides-speaker-window";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";

export interface AppRuntimeBridgeOptions {
	html: string;
	title: string;
	onCall: (method: unknown, args: unknown) => Promise<AppRuntimeHostResult>;
	/** Only the Slides editor may open the private companion to its show. */
	speaker?: { slot: string; appearance?: PresentationAppearance };
	/** A location to reveal when the running client is ready. */
	navigationAnchor?: string;
	docSourceTasks?: readonly DocSourceTask[];
	/** Fill the pane; otherwise follow the app's reported content height. */
	layout?: "content" | "fill";
	/** A proposed app can draw inside the card without taking over the screen. */
	preview?: boolean;
	/** The host's Translate, wired to the app document once it is ready. */
	translation?: AppRuntimeTranslationChannel;
	/** A share link uses its visitor language instead of personal OS preferences. */
	visitorLocale?: string;
	/** Light/dark mode scoped to this gadget frame, independent of the OS shell. */
	colorMode?: "light" | "dark";
	outputRevisions?: readonly AppRuntimeOutputRevision[];
	figureSources?: { workspaceId: string; outputIds: readonly string[] };
	/**
	 * The workspace whose live room carries other people's changes to the
	 * files in `outputRevisions`; they are passed into the app as they arrive.
	 */
	liveWorkspaceId?: string;
	/** The app whose published state this frame shows; a draft has its own state. */
	liveAppId?: string;
	/** What the file editor is told about comments; sent again when it changes. */
	comments?: unknown;
	/** An uncaught error, unhandled rejection or `console.error` in the app. */
	onError?: (error: AppRuntimeError) => void;
	/** Active spot inside the app reported via `tedix.reportFocus`. */
	onFocusChange?: (focus: AppRuntimeFocus | null) => void;
}

/** How long one start may take before the frame is rebuilt. */
export const START_TIMEOUT_MS = 15_000;
/** Quiet restarts before the person is told the app did not start. */
const AUTO_RETRIES = 2;

/** The last height each app asked for, so reopening it does not jump. */
const lastHeights = new Map<string, number>();

type Movable = HTMLElement & {
	moveBefore?: (node: Node, child: Node | null) => void;
};

/** Move a frame that keeps running; false where the browser would reload it. */
function moveFrame(iframe: HTMLIFrameElement, to: Movable): boolean {
	if (!to.moveBefore || !to.isConnected || !iframe.isConnected) return false;
	to.moveBefore(iframe, null);
	return true;
}

/**
 * Where an app that was left finishes saving. Laid out but out of view: text
 * in a frame that is not drawn at all reads back without its line breaks.
 */
function leftFrames(): HTMLElement {
	const id = "app-frames-left";
	const known = document.getElementById(id);
	if (known) return known;
	const place = document.createElement("div");
	place.id = id;
	place.inert = true;
	place.ariaHidden = "true";
	place.style.cssText =
		"position:fixed;top:0;left:-200vw;width:100vw;height:100vh;overflow:hidden;pointer-events:none";
	document.body.append(place);
	return place;
}

function appRuntimeResourceReady(
	html: string,
	colorMode?: "light" | "dark",
	visitorLocale?: string,
) {
	return buildAppRuntimeResourceReady(
		html,
		appRuntimeFormattingPreferences(visitorLocale),
		readAppRuntimeTheme(document.documentElement, colorMode),
	);
}

export function useAppRuntimeFrameBridge({
	html,
	title,
	onCall,
	speaker,
	navigationAnchor,
	docSourceTasks,
	layout = "content",
	preview = false,
	translation,
	visitorLocale,
	colorMode,
	outputRevisions = [],
	figureSources,
	liveWorkspaceId,
	liveAppId,
	comments,
	onError,
	onFocusChange,
}: AppRuntimeBridgeOptions) {
	const preferences = useOsFormattingPreferences();
	const container = useRef<HTMLDivElement>(null);
	const latest = useRef({
		html,
		onCall,
		speaker,
		translation,
		visitorLocale,
		colorMode,
		outputRevisions,
		figureSources,
		onError,
		onFocusChange,
	});
	latest.current = {
		html,
		onCall,
		speaker,
		translation,
		visitorLocale,
		colorMode,
		outputRevisions,
		figureSources,
		onError,
		onFocusChange,
	};
	const lastFocus = useRef<AppRuntimeFocus | null>(null);
	const outputRevisionKey = JSON.stringify(outputRevisions);
	const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
	const [attempt, setAttempt] = useState(0);
	const [presenting, setPresenting] = useState<false | "full" | "windowed">(
		false,
	);
	const frameRoot = useRef<HTMLDivElement>(null);
	/** The running app, with the calls and files of the page that shows it. */
	const running = useRef<
		| (OpenFrame & {
				iframe: HTMLIFrameElement;
				onCall: AppRuntimeBridgeOptions["onCall"];
				liveWorkspaceId?: string;
		  })
		| null
	>(null);
	const autoRetries = useRef(0);
	const sentHtml = useRef<string | null>(null);
	const [contentReady, setContentReady] = useState(false);
	/** The app reported a page with nothing on it. */
	const [contentEmpty, setContentEmpty] = useState<boolean | undefined>();
	const contentHeight = lastHeights.get(title) ?? 240;

	// Runs before the page takes its elements away, which would stop the app
	// with what was typed last still in it.
	useLayoutEffect(() => {
		const host = container.current;
		// Hidden for a moment, not closed: back into view.
		if (running.current && host) moveFrame(running.current.iframe, host);
		return () => {
			if (running.current) moveFrame(running.current.iframe, leftFrames());
		};
	}, []);

	useEffect(() => {
		const host = container.current;
		if (!host) return;
		setContentReady(false);
		setContentEmpty(undefined);
		const iframe = document.createElement("iframe");
		iframe.title = title;
		// The proxy is our own static document on the OS origin; it is the one
		// that sandboxes the guest (opaque origin, scripts and forms only). Keeping
		// the proxy same-origin is what makes both origin checks exact.
		iframe.setAttribute("referrerpolicy", "no-referrer");
		// Copy buttons need the clipboard and the host's Translate needs the
		// browser's on-device translator and language detector; the proxy passes
		// the grants to the guest.
		if (!preview)
			iframe.setAttribute(
				"allow",
				"clipboard-write; translator; language-detector",
			);
		iframe.style.cssText = "width:100%;border:0;background:transparent";
		// A filled pane keeps a usable floor on a phone, where the panel scrolls
		// instead of bounding its height.
		iframe.style.height =
			layout === "fill" ? "100%" : `${lastHeights.get(title) ?? 240}px`;
		iframe.style.minHeight = layout === "fill" ? "320px" : "0";
		iframe.style.flex = layout === "fill" ? "1 1 0px" : "0 0 auto";
		let alive = true;
		let ready = false;
		/** Out of sight, but its calls are still answered. */
		let left = false;
		const own = {
			iframe,
			onCall: latest.current.onCall,
			liveWorkspaceId,
			unsaved: false,
			calls: 0,
			files: new Set<string>(),
			handOver() {
				// Without the workspace's connection the app must not count on it.
				if (
					left &&
					own.liveWorkspaceId &&
					!outputLiveChannel(own.liveWorkspaceId)?.connected
				)
					post({
						jsonrpc: "2.0",
						method: APP_RUNTIME_OUTPUT_LIVE_METHOD,
						params: { t: "live.connection", connected: false },
					});
				post({ jsonrpc: "2.0", method: APP_RUNTIME_LEAVING_METHOD });
			},
		};
		running.current = own;
		const closeFrame = openFrame(own);
		const close = () => {
			closeFrame();
			window.removeEventListener("message", onMessage);
			iframe.remove();
		};
		setState("loading");
		const timer = setTimeout(() => {
			if (!alive) return;
			if (autoRetries.current < AUTO_RETRIES) {
				autoRetries.current += 1;
				setAttempt((n) => n + 1);
			} else setState("failed");
		}, START_TIMEOUT_MS);
		const post = (data: unknown) => postToAppRuntimeProxy(iframe, data);
		let speakerWindow: ReturnType<typeof openSlidesSpeakerWindow>;
		const closeSpeaker = () => {
			speakerWindow?.close();
			speakerWindow = undefined;
		};
		const sendPresentation = (params: unknown) =>
			post({ jsonrpc: "2.0", method: APP_RUNTIME_PRESENT_METHOD, params });
		const onMessage = (event: MessageEvent) => {
			const data = readAppRuntimeProxyMessage(
				event,
				iframe.contentWindow,
				window.location.origin,
			);
			if (!data) return;
			if (data.method === APP_RUNTIME_PROXY_READY_METHOD) {
				sentHtml.current = latest.current.html;
				post(
					appRuntimeResourceReady(
						latest.current.html,
						latest.current.colorMode,
						latest.current.visitorLocale,
					),
				);
				latest.current.translation?.attach(post);
				clearTimeout(timer);
				autoRetries.current = 0;
				ready = true;
				if (alive) setState("ready");
				return;
			}
			if (
				data.method === APP_RUNTIME_TRANSLATION_METHOD ||
				data.method === APP_RUNTIME_LANGUAGE_METHOD
			) {
				latest.current.translation?.receive(data.method, data.params);
				return;
			}
			if (
				data.method === APP_RUNTIME_TRANSLATE_TEXT_METHOD &&
				data.id !== undefined
			) {
				const text = (data.params as { text?: unknown } | null)?.text;
				const translation = latest.current.translation;
				void (
					typeof text === "string" && translation
						? translation.translateText(text)
						: Promise.reject(new Error("No translation"))
				).then(
					(result) => {
						if (alive) post({ jsonrpc: "2.0", id: data.id, result });
					},
					() => {
						if (alive)
							post({
								jsonrpc: "2.0",
								id: data.id,
								error: {
									code: "translation_failed",
									message: "translation_failed",
								},
							});
					},
				);
				return;
			}
			if (data.method === APP_RUNTIME_ERROR_METHOD) {
				const error = readAppRuntimeError(data.params);
				if (error && alive) latest.current.onError?.(error);
				return;
			}
			if (data.method === APP_RUNTIME_FOCUS_METHOD) {
				const focus = readAppRuntimeFocus(data.params);
				if (focus !== undefined && alive) {
					lastFocus.current = focus;
					latest.current.onFocusChange?.(focus);
				}
				return;
			}
			if (data.method === APP_RUNTIME_PRESENT_METHOD) {
				if (preview || !alive) return;
				const params = data.params as {
					active?: unknown;
					speaker?: unknown;
					frame?: unknown;
				} | null;
				if (params?.speaker === "update") {
					if (speakerWindow) {
						const frame = speakerFrame.safeParse(params.frame);
						if (frame.success) speakerWindow.update(frame.data);
					}
					return;
				}
				const active = params?.active === true;
				// Covering the whole page needs the person's own tap, so an app
				// cannot take over the screen on its own.
				if (active && navigator.userActivation?.isActive === false) {
					if (params?.speaker === "open")
						sendPresentation({ active: false, speaker: "blocked" });
					return;
				}
				closeSpeaker();
				if (active && params?.speaker === "open") {
					const config = latest.current.speaker;
					if (config) {
						speakerWindow = openSlidesSpeakerWindow(
							sendPresentation,
							config.appearance,
							async (url) => {
								const result = await latest.current.onCall("outputs.image", {
									slot: config.slot,
									url,
								});
								const image = result.ok
									? (result.value as { dataUrl?: string } | null)?.dataUrl
									: undefined;
								if (!image) throw new Error("Could not open slide image");
								return image;
							},
						);
					}
					// Keep the audience presentation running even if the private
					// speaker window could not open. Its updates are ignored above.
					setPresenting(speakerWindow ? "windowed" : "full");
				} else setPresenting(active ? "full" : false);
				return;
			}
			if (data.method === APP_RUNTIME_UNSAVED_METHOD) {
				own.unsaved =
					(data.params as { unsaved?: unknown } | null)?.unsaved === true;
				return;
			}
			if (data.method === "tedix/resize") {
				const { height, empty } = (data.params ?? {}) as {
					height?: unknown;
					empty?: unknown;
				};
				if (!alive) return;
				if (typeof empty === "boolean") setContentEmpty(empty);
				if (layout === "fill") return;
				if (
					typeof height === "number" &&
					Number.isFinite(height) &&
					height > 0
				) {
					const next = Math.min(Math.ceil(height) + 2, 4000);
					lastHeights.set(title, next);
					iframe.style.height = `${next}px`;
				}
				return;
			}
			if (data.method !== APP_RUNTIME_CALL_METHOD || data.id === undefined)
				return;
			const params =
				typeof data.params === "object" && data.params !== null
					? (data.params as { method?: unknown; args?: unknown })
					: {};
			if (params.method === "app.ready") {
				requestAnimationFrame(() =>
					requestAnimationFrame(() => {
						if (alive) setContentReady(true);
					}),
				);
				post({ jsonrpc: "2.0", id: data.id, result: null });
				return;
			}
			const args = params.args as Record<string, unknown> | null | undefined;
			// Nobody is in the file here any more.
			if (left && params.method === "outputs.live" && args?.action === "place")
				return post({ jsonrpc: "2.0", id: data.id, result: [] });
			if (typeof args?.outputId === "string") own.files.add(args.outputId);
			own.calls += 1;
			void answer(params.method, params.args)
				.then(
					(result) =>
						post(
							result.ok
								? { jsonrpc: "2.0", id: data.id, result: result.value }
								: {
										jsonrpc: "2.0",
										id: data.id,
										error: {
											code: result.error,
											message: result.detail ?? result.error,
											data: result.detail,
										},
									},
						),
					(error: unknown) =>
						post({
							jsonrpc: "2.0",
							id: data.id,
							error: {
								code: "host_error",
								message: error instanceof Error ? error.message : String(error),
							},
						}),
				)
				.finally(() => {
					own.calls -= 1;
				});
		};
		const answer = async (method: unknown, args: unknown) => {
			if (!left) {
				const before = finishedFiles(own.files);
				if (before) await before;
			}
			return (left ? own : latest.current).onCall(method, args);
		};
		window.addEventListener("message", onMessage);
		host.appendChild(iframe);
		iframe.src = widgetSandboxUrl(
			preview
				? {}
				: { clipboardWrite: {}, translator: {}, languageDetector: {} },
		).href;
		return () => {
			alive = false;
			closeSpeaker();
			setPresenting(false);
			latest.current.translation?.attach(null);
			clearTimeout(timer);
			if (running.current === own) running.current = null;
			// Someone else's page may already be here: the app is left on its own.
			left = true;
			if (
				ready &&
				(iframe.parentElement?.id === leftFrames().id ||
					moveFrame(iframe, leftFrames()))
			)
				finishFrame(own, close);
			else {
				if (own.unsaved) for (const id of own.files) showUnsavedWords(id);
				close();
			}
		};
		// The document is re-sent through the ref when it changes; the iframe is
		// re-created only when the app identity (title) or layout changes.
	}, [title, layout, preview, attempt]);

	// What the running app is given if the person leaves it now.
	useEffect(() => {
		const own = running.current;
		if (!own) return;
		own.onCall = onCall;
		own.liveWorkspaceId = liveWorkspaceId;
		for (const { outputId } of outputRevisions) own.files.add(outputId);
	});

	useAppRuntimePresentation(frameRoot, container, presenting, setPresenting);

	// A kept-alive app can be shown again by a new panel with a new Translate
	// channel; hand the running document to whichever channel is current.
	useEffect(() => {
		if (state !== "ready") return;
		translation?.attach((data) =>
			postToAppRuntimeProxy(container.current?.querySelector("iframe"), data),
		);
	}, [translation, state]);

	useEffect(() => {
		if (state !== "ready" || !liveWorkspaceId) return;
		let shown = "[]";
		return subscribeOutputLive(liveWorkspaceId, (notice) => {
			if (notice.t === "live.people") {
				const [row] = latest.current.outputRevisions;
				const people = notice.people.filter(
					(person) => person.outputId === row?.outputId,
				);
				const next = JSON.stringify(people);
				if (!row || next === shown) return;
				shown = next;
				postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
					jsonrpc: "2.0",
					method: APP_RUNTIME_OUTPUT_LIVE_METHOD,
					params: { t: notice.t, slot: row.slot, people },
				});
				return;
			}
			// Notices sent while the connection was down are gone, so its return
			// counts as a change.
			if (
				liveAppId &&
				(notice.t === "app"
					? notice.appId === liveAppId
					: notice.t === "live.connection" && notice.connected)
			)
				postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
					jsonrpc: "2.0",
					method: APP_RUNTIME_STATE_CHANGED_METHOD,
				});
			if (notice.t === "app" || notice.t === "comments") return;
			const row =
				notice.t === "live.connection"
					? undefined
					: latest.current.outputRevisions.find(
							(item) => item.outputId === notice.outputId,
						);
			if (notice.t !== "live.connection" && !row) return;
			postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
				jsonrpc: "2.0",
				method: APP_RUNTIME_OUTPUT_LIVE_METHOD,
				params: { ...notice, ...(row ? { slot: row.slot } : {}) },
			});
		});
	}, [liveAppId, liveWorkspaceId, state]);

	const figureWorkspaceId = figureSources?.workspaceId;
	useEffect(() => {
		if (state !== "ready" || !figureWorkspaceId) return;
		return subscribeOutputRevisionNotices(figureWorkspaceId, (event) => {
			if (
				event.type === "revision" &&
				!latest.current.figureSources?.outputIds.includes(event.outputId)
			)
				return;
			postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
				jsonrpc: "2.0",
				method: APP_RUNTIME_FIGURE_SOURCE_CHANGED_METHOD,
			});
		});
	}, [figureWorkspaceId, state]);

	useEffect(() => {
		if (state !== "ready") return;
		postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
			jsonrpc: "2.0",
			method: APP_RUNTIME_OUTPUTS_CHANGED_METHOD,
			params: { outputs: latest.current.outputRevisions },
		});
	}, [outputRevisionKey, state]);

	useEffect(() => {
		if (state !== "ready" || comments === undefined) return;
		postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
			jsonrpc: "2.0",
			method: APP_RUNTIME_COMMENTS_METHOD,
			params: comments,
		});
	}, [comments, state]);

	useEffect(() => {
		if (state !== "ready") return;
		postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
			jsonrpc: "2.0",
			method: APP_RUNTIME_FORMATTING_METHOD,
			params: appRuntimeFormattingPreferences(visitorLocale),
		});
	}, [preferences, state, visitorLocale]);

	// A change of light/dark, organization colors or the motion setting
	// restyles the running app without reloading it.
	useEffect(() => {
		if (state !== "ready") return;
		const syncTheme = () => {
			const theme = readAppRuntimeTheme(document.documentElement, colorMode);
			postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
				jsonrpc: "2.0",
				method: APP_RUNTIME_THEME_METHOD,
				params: { css: appRuntimeThemeCss(theme), mode: theme.mode },
			});
		};
		syncTheme();
		return watchAppRuntimeTheme(syncTheme);
	}, [colorMode, state]);

	// A new revision replaces the running document in place.
	useEffect(() => {
		const iframe = container.current?.querySelector("iframe");
		if (!iframe || state !== "ready" || sentHtml.current === html) return;
		if (presenting === "windowed") return;
		sentHtml.current = html;
		if (running.current) running.current.unsaved = false;
		postToAppRuntimeProxy(
			iframe,
			appRuntimeResourceReady(
				html,
				latest.current.colorMode,
				latest.current.visitorLocale,
			),
		);
		// The new document starts in its original language, returning to its last reported spot.
		if (lastFocus.current?.anchor) {
			postToAppRuntimeProxy(iframe, {
				jsonrpc: "2.0",
				method: APP_RUNTIME_NAVIGATE_METHOD,
				params: { anchor: lastFocus.current.anchor },
			});
		}
		latest.current.translation?.attach((data) =>
			postToAppRuntimeProxy(iframe, data),
		);
	}, [html, state, presenting]);

	useEffect(() => {
		if (state !== "ready" || docSourceTasks === undefined) return;
		postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
			jsonrpc: "2.0",
			method: DOC_SOURCE_TASKS_METHOD,
			params: docSourceTasks,
		});
	}, [state, docSourceTasks, html]);

	useEffect(() => {
		if (state !== "ready" || !contentReady || !navigationAnchor) return;
		postToAppRuntimeProxy(container.current?.querySelector("iframe"), {
			jsonrpc: "2.0",
			method: APP_RUNTIME_NAVIGATE_METHOD,
			params: { anchor: navigationAnchor },
		});
	}, [state, contentReady, html, navigationAnchor]);

	function retry() {
		autoRetries.current = 0;
		setAttempt((n) => n + 1);
	}

	return {
		frameRoot,
		container,
		state,
		presenting: !!presenting,
		contentReady,
		contentEmpty,
		contentHeight,
		retry,
	};
}
