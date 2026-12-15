import { useOsFormattingPreferences } from "@/lib/format";
import {
	APP_RUNTIME_FORMATTING_METHOD,
	appRuntimeFormattingPreferences,
	withAppRuntimeFormatting,
} from "@/lib/app-runtime-formatting";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { AppLoading } from "@/components/app-loading";
import {
	APP_RUNTIME_CALL_METHOD,
	APP_RUNTIME_ERROR_METHOD,
	APP_RUNTIME_FOCUS_METHOD,
	APP_RUNTIME_LANGUAGE_METHOD,
	APP_RUNTIME_NAVIGATE_METHOD,
	APP_RUNTIME_OUTPUTS_CHANGED_METHOD,
	APP_RUNTIME_OUTPUT_LIVE_METHOD,
	APP_RUNTIME_TRANSLATE_TEXT_METHOD,
	APP_RUNTIME_TRANSLATION_METHOD,
	readAppRuntimeError,
	readAppRuntimeFocus,
	type AppRuntimeError,
	type AppRuntimeFocus,
	type AppRuntimeHostResult,
	type AppRuntimeOutputRevision,
} from "@/lib/app-runtime-protocol";
import type { AppRuntimeTranslationChannel } from "@/lib/app-runtime-translation";
import { subscribeOutputLive } from "@/lib/output-live-channel";
import { widgetSandboxUrl } from "@/lib/widget-sandbox-url";
import {
	APP_RUNTIME_THEME_METHOD,
	appRuntimeThemeCss,
	readAppRuntimeTheme,
	watchAppRuntimeTheme,
	withAppRuntimeTheme,
} from "@/lib/app-runtime-theme";

/**
 * Mounts a runtime app's client document in the OS sandbox: the same
 * same-origin proxy page and opaque-origin guest the MCP widgets use, so the
 * app cannot read cookies, storage or the OS DOM. The only way out is
 * `tedix.call`, which arrives here as JSON-RPC and is answered by `onCall`,
 * where the role matrix decides.
 */
export interface AppRuntimeFrameProps {
	html: string;
	title: string;
	onCall: (method: unknown, args: unknown) => Promise<AppRuntimeHostResult>;
	/** Fill the pane; otherwise follow the app's reported content height. */
	layout?: "content" | "fill";
	/** Saved content stays readable until the client reports app.ready. */
	loadingContent?: ReactNode;
	overlay?: ReactNode;
	/** The host's Translate, wired to the app document once it is ready. */
	translation?: AppRuntimeTranslationChannel;
	/** Light/dark mode scoped to this gadget frame, independent of the OS shell. */
	colorMode?: "light" | "dark";
	outputRevisions?: readonly AppRuntimeOutputRevision[];
	/**
	 * The workspace whose live room carries other people's changes to the
	 * files in `outputRevisions`; they are passed into the app as they arrive.
	 */
	liveWorkspaceId?: string;
	/** An uncaught error, unhandled rejection or `console.error` in the app. */
	onError?: (error: AppRuntimeError) => void;
	/** Active spot inside the app reported via `tedix.reportFocus`. */
	onFocusChange?: (focus: AppRuntimeFocus | null) => void;
}

const PROXY_READY = "ui/notifications/sandbox-proxy-ready";
/** An app starts or ends a full-screen show, such as a slide presentation. */
const APP_RUNTIME_PRESENT_METHOD = "tedix/present";
const RESOURCE_READY = "ui/notifications/sandbox-resource-ready";
/** No network, no nested frames; `data:` permits inline importmap ES modules only. */
const APP_CSP = {
	connectDomains: [],
	resourceDomains: ["data:"],
	frameDomains: [],
	baseUriDomains: [],
};

/** How long one start may take before the frame is rebuilt. */
const START_TIMEOUT_MS = 15_000;
/** Quiet restarts before the person is told the app did not start. */
const AUTO_RETRIES = 2;

/** The last height each app asked for, so reopening it does not jump. */
const lastHeights = new Map<string, number>();

type JsonRpcMessage = {
	jsonrpc?: string;
	id?: number | string;
	method?: string;
	params?: unknown;
};

export function AppRuntimeFrame({
	html,
	title,
	onCall,
	layout = "content",
	loadingContent,
	overlay,
	translation,
	colorMode,
	outputRevisions = [],
	liveWorkspaceId,
	onError,
	onFocusChange,
}: AppRuntimeFrameProps) {
	const preferences = useOsFormattingPreferences();
	const container = useRef<HTMLDivElement>(null);
	const latest = useRef({
		html,
		onCall,
		translation,
		colorMode,
		outputRevisions,
		onError,
		onFocusChange,
	});
	latest.current = {
		html,
		onCall,
		translation,
		colorMode,
		outputRevisions,
		onError,
		onFocusChange,
	};
	const lastFocus = useRef<AppRuntimeFocus | null>(null);
	const outputRevisionKey = JSON.stringify(outputRevisions);
	const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
	const [attempt, setAttempt] = useState(0);
	const [presenting, setPresenting] = useState(false);
	const frameRoot = useRef<HTMLDivElement>(null);
	const autoRetries = useRef(0);
	const sentHtml = useRef<string | null>(null);
	const [contentReady, setContentReady] = useState(false);

	useEffect(() => {
		const host = container.current;
		if (!host) return;
		setContentReady(false);
		const iframe = document.createElement("iframe");
		iframe.title = title;
		// The proxy is our own static document on the OS origin; it is the one
		// that sandboxes the guest (opaque origin, scripts and forms only). Keeping
		// the proxy same-origin is what makes both origin checks exact.
		iframe.setAttribute("referrerpolicy", "no-referrer");
		// Copy buttons need the clipboard and the host's Translate needs the
		// browser's on-device translator and language detector; the proxy passes
		// the grants to the guest.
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
		setState("loading");
		const timer = setTimeout(() => {
			if (!alive) return;
			if (autoRetries.current < AUTO_RETRIES) {
				autoRetries.current += 1;
				setAttempt((n) => n + 1);
			} else setState("failed");
		}, START_TIMEOUT_MS);
		const post = (data: unknown) =>
			iframe.contentWindow?.postMessage(data, window.location.origin);
		const onMessage = (event: MessageEvent) => {
			// Only the proxy document we created may speak to this frame.
			if (event.source !== iframe.contentWindow) return;
			if (event.origin !== window.location.origin) return;
			const data = event.data as JsonRpcMessage | null;
			if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
			if (data.method === PROXY_READY) {
				sentHtml.current = latest.current.html;
				post({
					jsonrpc: "2.0",
					method: RESOURCE_READY,
					params: {
						html: withAppRuntimeTheme(
							withAppRuntimeFormatting(latest.current.html),
							readAppRuntimeTheme(
								document.documentElement,
								latest.current.colorMode,
							),
						),
						csp: APP_CSP,
					},
				});
				latest.current.translation?.attach(post);
				clearTimeout(timer);
				autoRetries.current = 0;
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
				const active =
					(data.params as { active?: unknown } | null)?.active === true;
				// Covering the whole page needs the person's own tap, so an app
				// cannot take over the screen on its own.
				if (active && navigator.userActivation?.isActive === false) return;
				if (alive) setPresenting(active);
				return;
			}
			if (data.method === "tedix/resize" && layout !== "fill") {
				const height =
					typeof data.params === "object" && data.params !== null
						? (data.params as { height?: unknown }).height
						: undefined;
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
			void latest.current
				.onCall(params.method, params.args)
				.then((result) => {
					if (!alive) return;
					if (result.ok)
						post({ jsonrpc: "2.0", id: data.id, result: result.value });
					else
						post({
							jsonrpc: "2.0",
							id: data.id,
							error: {
								code: result.error,
								message: result.detail ?? result.error,
								data: result.detail,
							},
						});
				})
				.catch((error: unknown) => {
					if (!alive) return;
					post({
						jsonrpc: "2.0",
						id: data.id,
						error: {
							code: "host_error",
							message: error instanceof Error ? error.message : String(error),
						},
					});
				});
		};
		window.addEventListener("message", onMessage);
		host.appendChild(iframe);
		iframe.src = widgetSandboxUrl({
			clipboardWrite: {},
			translator: {},
			languageDetector: {},
		}).href;
		return () => {
			alive = false;
			setPresenting(false);
			latest.current.translation?.attach(null);
			clearTimeout(timer);
			window.removeEventListener("message", onMessage);
			iframe.remove();
		};
		// The document is re-sent through the ref when it changes; the iframe is
		// re-created only when the app identity (title) or layout changes.
	}, [title, layout, attempt]);

	// While the app presents, its frame covers the whole page: full screen and
	// landscape where the browser allows, a pinned frame where it does not
	// (iPhone). Back, Esc or leaving full screen ends the show in the app too.
	useEffect(() => {
		const root = frameRoot.current;
		const holder = container.current;
		const iframe = holder?.querySelector("iframe");
		if (!presenting || !root || !holder || !iframe) return;
		const saved = {
			root: root.style.cssText,
			holder: holder.style.flex,
			iframe: iframe.style.cssText,
			page: document.documentElement.style.overflow,
		};
		root.style.cssText =
			"position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;background:#000";
		holder.style.flex = "1 1 0px";
		iframe.style.height = "100%";
		iframe.style.minHeight = "0";
		iframe.style.flex = "1 1 0px";
		document.documentElement.style.overflow = "hidden";
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			setPresenting(false);
			iframe.contentWindow?.postMessage(
				{
					jsonrpc: "2.0",
					method: APP_RUNTIME_PRESENT_METHOD,
					params: { active: false },
				},
				window.location.origin,
			);
		};
		// Back closes the show instead of leaving the page.
		window.history.pushState(
			{ ...(window.history.state ?? {}), tedixPresent: true },
			"",
		);
		const onPopState = () => {
			if (!window.history.state?.tedixPresent) end();
		};
		const onFullscreen = () => {
			if (!document.fullscreenElement) end();
		};
		window.addEventListener("popstate", onPopState);
		document.addEventListener("fullscreenchange", onFullscreen);
		const orientation = screen.orientation as ScreenOrientation & {
			lock?: (orientation: string) => Promise<void>;
		};
		void root
			.requestFullscreen?.({ navigationUI: "hide" })
			.then(() => orientation?.lock?.("landscape"))
			.catch(() => {});
		return () => {
			window.removeEventListener("popstate", onPopState);
			document.removeEventListener("fullscreenchange", onFullscreen);
			root.style.cssText = saved.root;
			holder.style.flex = saved.holder;
			iframe.style.cssText = saved.iframe;
			document.documentElement.style.overflow = saved.page;
			try {
				orientation?.unlock?.();
			} catch {}
			if (document.fullscreenElement)
				void document.exitFullscreen?.().catch(() => {});
			// Ended by the app: drop the entry Back would otherwise land on.
			if (window.history.state?.tedixPresent) window.history.back();
		};
	}, [presenting]);

	// A kept-alive app can be shown again by a new panel with a new Translate
	// channel; hand the running document to whichever channel is current.
	useEffect(() => {
		if (state !== "ready") return;
		translation?.attach((data) =>
			container.current
				?.querySelector("iframe")
				?.contentWindow?.postMessage(data, window.location.origin),
		);
	}, [translation, state]);

	useEffect(() => {
		if (state !== "ready" || !liveWorkspaceId) return;
		return subscribeOutputLive(liveWorkspaceId, (notice) => {
			const row =
				notice.t === "live.connection"
					? undefined
					: latest.current.outputRevisions.find(
							(item) => item.outputId === notice.outputId,
						);
			if (notice.t !== "live.connection" && !row) return;
			container.current?.querySelector("iframe")?.contentWindow?.postMessage(
				{
					jsonrpc: "2.0",
					method: APP_RUNTIME_OUTPUT_LIVE_METHOD,
					params: { ...notice, ...(row ? { slot: row.slot } : {}) },
				},
				window.location.origin,
			);
		});
	}, [liveWorkspaceId, state]);

	useEffect(() => {
		if (state !== "ready") return;
		container.current?.querySelector("iframe")?.contentWindow?.postMessage(
			{
				jsonrpc: "2.0",
				method: APP_RUNTIME_OUTPUTS_CHANGED_METHOD,
				params: { outputs: latest.current.outputRevisions },
			},
			window.location.origin,
		);
	}, [outputRevisionKey, state]);

	useEffect(() => {
		if (state !== "ready") return;
		container.current?.querySelector("iframe")?.contentWindow?.postMessage(
			{
				jsonrpc: "2.0",
				method: APP_RUNTIME_FORMATTING_METHOD,
				params: appRuntimeFormattingPreferences(),
			},
			window.location.origin,
		);
	}, [preferences, state]);

	// A change of light/dark, organization colors or the motion setting
	// restyles the running app without reloading it.
	useEffect(() => {
		if (state !== "ready") return;
		const syncTheme = () => {
			const theme = readAppRuntimeTheme(document.documentElement, colorMode);
			container.current?.querySelector("iframe")?.contentWindow?.postMessage(
				{
					jsonrpc: "2.0",
					method: APP_RUNTIME_THEME_METHOD,
					params: { css: appRuntimeThemeCss(theme), mode: theme.mode },
				},
				window.location.origin,
			);
		};
		syncTheme();
		return watchAppRuntimeTheme(syncTheme);
	}, [colorMode, state]);

	// A new revision replaces the running document in place.
	useEffect(() => {
		const iframe = container.current?.querySelector("iframe");
		if (!iframe || state !== "ready" || sentHtml.current === html) return;
		sentHtml.current = html;
		iframe.contentWindow?.postMessage(
			{
				jsonrpc: "2.0",
				method: RESOURCE_READY,
				params: {
					html: withAppRuntimeTheme(
						withAppRuntimeFormatting(html),
						readAppRuntimeTheme(
							document.documentElement,
							latest.current.colorMode,
						),
					),
					csp: APP_CSP,
				},
			},
			window.location.origin,
		);
		// The new document starts in its original language, returning to its last reported spot.
		if (lastFocus.current?.anchor) {
			iframe.contentWindow?.postMessage(
				{
					jsonrpc: "2.0",
					method: APP_RUNTIME_NAVIGATE_METHOD,
					params: { anchor: lastFocus.current.anchor },
				},
				window.location.origin,
			);
		}
		latest.current.translation?.attach((data) =>
			iframe.contentWindow?.postMessage(data, window.location.origin),
		);
	}, [html, state]);

	return (
		<div
			ref={frameRoot}
			className="relative flex min-h-0 min-w-0 flex-col"
			data-app-runtime-frame
			data-presenting={presenting || undefined}
			data-state={state}
			data-content-ready={contentReady || undefined}
			style={layout === "fill" ? { flex: "1 1 0px" } : undefined}
		>
			{loadingContent && !contentReady && state !== "failed" && loadingContent}
			{state === "loading" && !loadingContent && (
				<AppLoading
					className=""
					style={{
						height:
							layout === "fill" ? "100%" : (lastHeights.get(title) ?? 240),
						minHeight: 96,
					}}
				/>
			)}
			{state === "failed" && (
				<Alert variant="warning">
					<AlertTitle>{title} did not start</AlertTitle>
					<AlertDescription>
						The app did not answer in time. Your saved work is not affected.
					</AlertDescription>
					<Button
						size="sm"
						variant="secondary"
						onClick={() => {
							autoRetries.current = 0;
							setAttempt((n) => n + 1);
						}}
					>
						Try again
					</Button>
				</Alert>
			)}
			{/* The frame loads behind the placeholder, then takes its place. */}
			<div
				ref={container}
				className="relative flex min-h-0 min-w-0 flex-col"
				style={{
					...(layout === "fill" ? { flex: "1 1 0px" } : {}),
					...(state === "ready" ? {} : { display: "none" }),
					...(loadingContent && !contentReady && state !== "failed"
						? { position: "absolute", inset: 0, visibility: "hidden" }
						: {}),
				}}
			>
				{contentReady && state === "ready" && overlay}
			</div>
		</div>
	);
}
