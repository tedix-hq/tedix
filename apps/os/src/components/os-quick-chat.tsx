import { useQueryClient } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import type {
	PortableRouteContext,
	PortableToolCaller,
} from "@tedix/webmcp-core/portable-profile";
import { useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CreditsLowNotice } from "./credits-low-notice";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { osApi } from "@/lib/api";
import { reportOsIssue } from "@/lib/error-reporting/install";
import { orpcErrorCode } from "@/lib/orpc-error";
import { OsIdentityContext } from "@/lib/os-identity-context";
import { subscribePageFocus } from "@/lib/page-focus";
import type { QuickChatHomeOpenTurn } from "@/lib/quick-chat-home";
import { isOsDocumentLeaving } from "@/lib/reload-safety";
import {
	defaultTediWidgetConfig,
	resolveTediWidgetConfig,
	type TediWidgetConfig,
} from "@/lib/tedi-widget-config";
import { useOsIdentity } from "@/lib/use-os-identity";
import {
	buildWidgetLifecycleEvent,
	type WidgetLifecycleEvent,
} from "@/lib/widget-lifecycle-event";
import { operationalContextQueryOptions } from "@/lib/query-options/admin";
import { resolveOsTenant } from "@/shared/os-tenant";
import {
	preloadQuickChatHome,
	quickChatHomeOptions,
} from "./os-quick-chat-home";
import { quickChatPreferenceKey } from "./os-quick-chat-preferences";
import {
	createOsPortableRouteAdapter,
	type OsPortableRouteAdapter,
	osPortableRouteContext,
	portableTool,
	publishOsPortableRouteContext,
} from "./os-quick-chat-route";
import {
	createSessionWithFallback,
	getQuickChatTediCandidates,
} from "./os-quick-chat-session";
import launcherStyles from "./os-quick-chat.css?inline";

declare const __LOCAL_DEMO_ENABLED__: boolean;
declare const __OS_FIXTURE_API__: boolean;

const WIDGET_ORIGIN = "https://widget.tedix.dev";
// Pin the host contract so a five-minute CDN/browser cache cannot strand an OS
// release on an older loader that ignores route-tool preloading.
const WIDGET_LOADER_URL = `${WIDGET_ORIGIN}/v1/loader.js?host-sdk=3`;

const startupMessage = {
	offline: "You’re offline. Quick chat will retry when you reconnect.",
	timeout: "The server took too long to respond.",
	unavailable: "Quick chat couldn’t load.",
};
type StartupFailure = keyof typeof startupMessage;

function quickChatStartupFailure(error: unknown): StartupFailure {
	if (!navigator.onLine) return "offline";
	const code = orpcErrorCode(error);
	if (
		code === "TIMEOUT" ||
		code === "GATEWAY_TIMEOUT" ||
		(error instanceof Error &&
			(error.name === "TimeoutError" ||
				/^API request timed out after \d+ms$/.test(error.message)))
	) {
		return "timeout";
	}
	return "unavailable";
}

type EmbeddedSessionInput = {
	selectedTediId?: string;
	conversationId: string;
	hostConversationContext?: {
		kind: string;
		reference: string;
		label?: string;
	};
	pathname: string;
};

type TedixWidgetApi = {
	context(value: PortableRouteContext): void;
	on(
		event:
			| "error"
			| "performance"
			| "ready"
			| "opened"
			| "closed"
			| "message-submitted"
			| "first-token"
			| "answer-completed"
			| "answer-cancelled"
			| "answer-failed",
		callback: (detail: WidgetLifecycleDetail) => void,
	): () => void;
	shutdown(): void;
	init(options: {
		consent: { analytics: boolean; functional: true; personalization: true };
		accent?: string;
		accentDark?: string;
		assistantLogoUrl?: string;
		assistantLogoUrlDark?: string;
		launcherIconUrl?: string;
		launcherIconUrlDark?: string;
		themeMode?: "host" | "system" | "light" | "dark";
		launcherPosition?: "bottom-left" | "bottom-right";
		horizontalOffset?: number;
		bottomOffset?: number;
		zIndex?: number;
		launcherMode?: "default" | "hidden" | "host";
		startMode?: "home" | "conversation";
		homeModules?: Array<"welcome" | "attention" | "recent">;
		translations?: TediWidgetConfig["translations"];
		locale: string;
		product: string;
		portableTool: PortableToolCaller;
		requireSignedPortableRoute?: boolean;
		/** The first, default target: the agent in the private workspace. */
		home?: {
			label: string;
			turn(input: {
				conversationId: string;
				text: string;
				pageContext?: unknown;
				modelRef?: string;
				signal?: AbortSignal;
				onDelta?: (text: string) => void;
			}): Promise<{ text: string }>;
			transcript(input: {
				conversationId: string;
			}): Promise<Array<{ role: "user" | "assistant"; content: string }>>;
			/** The thread's newest turn without an answer yet, after a refresh. */
			openTurn(input: {
				conversationId: string;
			}): Promise<QuickChatHomeOpenTurn | null>;
			/** Follows such a turn to its answer. */
			resume(input: {
				conversationId: string;
				runId: string;
				signal?: AbortSignal;
				onDelta?: (text: string) => void;
			}): Promise<{ text: string }>;
		};
		conversationStarters: string[];
		script: HTMLScriptElement;
		session(input: EmbeddedSessionInput): Promise<unknown>;
		/** Opaque per-person key; the widget remembers the last choice under it. */
		preferenceKey?: string;
		subtitle: string;
		tenant: string;
		title: string;
	}): void;
};

type WidgetLifecycleDetail = {
	code?: string;
	conversationId?: string;
	eventId?: string;
	durationMs?: number;
	outcome?: "succeeded" | "failed" | "cancelled";
	phase?: "ready" | "session" | "turn";
};

declare global {
	interface Window {
		Tedix?: TedixWidgetApi;
	}
}

/**
 * Routes whose native composer sits bottom-right: the quick-chat launcher
 * would cover the send button and model picker, so it is suppressed there.
 * `/chat` is the durable conversation workbench; `/workspace/:id` mounts the
 * canvas chat pane.
 */
function shouldSuppressQuickChatLauncher(pathname: string): boolean {
	return (
		pathname === "/chat" ||
		pathname.startsWith("/chat/") ||
		pathname.startsWith("/workspace/")
	);
}

/**
 * The widget mounts its Shadow DOM host as `div[data-tedix-widget]` on
 * `document.body`; toggling `hidden` on that host hides launcher and panel
 * without tearing the widget (and its threads) down on every route change.
 */
function applyLauncherSuppression(pathname: string): void {
	const host = document.querySelector<HTMLElement>("[data-tedix-widget]");
	if (!host) return;
	host.hidden = shouldSuppressQuickChatLauncher(pathname);
	const shadow = host.shadowRoot;
	if (shadow && !shadow.querySelector("[data-os-launcher-style]")) {
		// The external widget's open shadow root isolates its defaults from OS CSS.
		const style = document.createElement("style");
		style.dataset.osLauncherStyle = "";
		style.textContent = launcherStyles;
		shadow.append(style);
	}
	const launcher = shadow?.querySelector<HTMLButtonElement>(".tedix-launcher");
	document.documentElement.toggleAttribute(
		"data-quick-chat-launcher",
		!host.hidden && Boolean(launcher && !launcher.hidden),
	);
}

/**
 * Dogfoods the production white-label widget as an additive OS quick-chat
 * surface. The full `/chat` route remains the durable conversation workbench;
 * the widget receives an OS-minted embedded capability instead of inventing a
 * second browser authentication scheme.
 *
 * An agent browser may read only the pages it was opened for, so the widget's
 * organization and session reads are refused there: it gets no quick chat.
 */
export function OsQuickChat() {
	const agent = useContext(OsIdentityContext)?.agentSession === true;
	return agent || __OS_FIXTURE_API__ ? null : <OsQuickChatWidget />;
}

function OsQuickChatWidget() {
	const identity = useOsIdentity();
	const queryClient = useQueryClient();
	const [openHost, setOpenHost] = useState<HTMLElement | null>(null);
	const [startupFailure, setStartupFailure] = useState<{
		reason: StartupFailure;
		retry: () => void;
	} | null>(null);
	const [startupAttempt, setStartupAttempt] = useState(0);
	// Read at session time: re-running the effect when identity resolves tore
	// the widget down mid-load and stranded its launcher in "loading".
	const identityRef = useRef(identity);
	identityRef.current = identity;
	const portableRouteAdapterRef = useRef<OsPortableRouteAdapter | null>(null);
	const pathname = useRouterState({
		select: (state) => state.location.pathname,
	});

	// It loads on the first page that shows its launcher, and stays from then on.
	const [wanted, setWanted] = useState(false);
	if (!wanted && !shouldSuppressQuickChatLauncher(pathname)) setWanted(true);

	useEffect(() => {
		if (startupFailure?.reason !== "offline") return;
		const { retry } = startupFailure;
		if (navigator.onLine) retry();
		else {
			window.addEventListener("online", retry, { once: true });
			return () => window.removeEventListener("online", retry);
		}
	}, [startupFailure]);

	useEffect(() => {
		if (portableRouteAdapterRef.current)
			publishOsPortableRouteContext(portableRouteAdapterRef.current, pathname);
		applyLauncherSuppression(pathname);
	}, [pathname]);

	useEffect(() => {
		// The card on screen changes what the chat can see; republishing the
		// context refreshes the chat's status.
		return subscribePageFocus(() => {
			if (portableRouteAdapterRef.current)
				publishOsPortableRouteContext(
					portableRouteAdapterRef.current,
					window.location.pathname,
				);
		});
	}, []);

	useEffect(() => {
		// Keep the shadow host mounted so dialog focus isolation never discards
		// the widget's in-memory thread. Base UI keeps data-open through nesting.
		let suppressedHost: HTMLElement | null = null;
		const applyModalSuppression = () => {
			const host = document.querySelector<HTMLElement>("[data-tedix-widget]");
			if (!host) return;
			const modalOpen = Boolean(
				document.querySelector(
					'[role="dialog"][data-open], [role="alertdialog"][data-open]',
				),
			);
			if (!modalOpen && suppressedHost !== host) return;
			suppressedHost = modalOpen ? host : null;
			host.toggleAttribute("inert", modalOpen);
			if (modalOpen) host.setAttribute("aria-hidden", "true");
			else host.removeAttribute("aria-hidden");
		};
		const observer = new MutationObserver(applyModalSuppression);
		observer.observe(document.body, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["data-open"],
		});
		applyModalSuppression();
		return () => observer.disconnect();
	}, []);

	useEffect(() => {
		if (!wanted || import.meta.env.MODE === "test") return;
		// Local Workers AI powers Home, not the embedded tedi runtime.
		if (
			__LOCAL_DEMO_ENABLED__ &&
			resolveOsTenant(window.location.hostname).kind === "local"
		)
			return;
		let disposed = false;
		const initController = new AbortController();
		let lifecycleAnalyticsEnabled = false;
		const disposers: Array<() => void> = [];
		const recordLifecycle = (event: WidgetLifecycleEvent) => {
			if (!lifecycleAnalyticsEnabled) return;
			void osApi.analytics
				.trackWidgetLifecycle({
					events: [
						buildWidgetLifecycleEvent({ ...event, surface: "native_os" }),
					],
				})
				.catch(() => {});
		};
		const script = document.createElement("script");
		script.src = WIDGET_LOADER_URL;
		script.async = true;
		script.dataset.tedixOsQuickChat = "true";
		script.dataset.tedixPreload = "open";
		const reloadScript = () => {
			setStartupFailure(null);
			setStartupAttempt((attempt) => attempt + 1);
		};
		script.addEventListener("error", () => {
			if (!disposed && !isOsDocumentLeaving(document)) {
				setStartupFailure({
					reason: quickChatStartupFailure(undefined),
					retry: reloadScript,
				});
			}
		});
		const initialize = () => {
			if (disposed || isOsDocumentLeaving(document)) return;
			if (!window.Tedix) {
				setStartupFailure({ reason: "unavailable", retry: reloadScript });
				return;
			}
			if (!navigator.onLine) {
				setStartupFailure({ reason: "offline", retry: initialize });
				return;
			}
			setStartupFailure(null);
			let failureSite = "widget.initialization";
			void (async () => {
				// Share the shell's context, but surface a failed startup read
				// instead of scheduling the normal background query retries.
				failureSite = "widget.initialization.context";
				const context = await queryClient.fetchQuery({
					...operationalContextQueryOptions(),
					retry: false,
					networkMode: "always",
				});
				if (disposed) return;
				failureSite = "widget.initialization.organization";
				const organization = await osApi.organizations.get(
					{ organizationId: context.organization.id },
					{ signal: initController.signal },
				);
				if (disposed || !window.Tedix) return;
				failureSite = "widget.initialization";
				portableRouteAdapterRef.current = createOsPortableRouteAdapter(
					() => window.Tedix,
				);
				disposers.push(
					window.Tedix.on("error", ({ code = "unknown" }) => {
						// Leaving the page aborts an in-flight session request; the
						// next page starts its own.
						if (disposed || isOsDocumentLeaving(document)) return;
						recordLifecycle({ event: "error", code });
						reportOsIssue(
							"widget.lifecycle",
							new Error(`Tedix widget ${code}`),
							{ severity: "warning" },
						);
					}),
					window.Tedix.on("performance", (detail) => {
						if (!detail.phase) return;
						performance.mark(`tedix:widget:${detail.phase}`, { detail });
						if (!["ready", "session", "turn"].includes(detail.phase)) return;
						recordLifecycle({
							event: "performance",
							phase: detail.phase,
							...(detail.outcome === "succeeded" ||
							detail.outcome === "failed" ||
							detail.outcome === "cancelled"
								? { outcome: detail.outcome }
								: {}),
							durationMs: detail.durationMs,
						});
					}),
					window.Tedix.on("ready", () => {
						recordLifecycle({ event: "ready" });
						applyLauncherSuppression(window.location.pathname);
					}),
					window.Tedix.on("opened", () => {
						recordLifecycle({ event: "opened" });
						setOpenHost(
							document.querySelector<HTMLElement>("[data-tedix-widget]"),
						);
						preloadQuickChatHome();
						void getQuickChatTediCandidates().catch(() => {});
					}),
					window.Tedix.on("closed", () => {
						setOpenHost(null);
						recordLifecycle({ event: "closed" });
					}),
					...(
						[
							["message-submitted", "message_submitted"],
							["first-token", "first_token"],
							["answer-completed", "answer_completed"],
							["answer-cancelled", "answer_cancelled"],
							["answer-failed", "answer_failed"],
						] as const
					).map(([sdkEvent, event]) =>
						window.Tedix!.on(sdkEvent, (detail) =>
							recordLifecycle({
								event,
								durationMs: detail.durationMs,
								...(event === "answer_failed"
									? {
											code: detail.code,
											conversationId: detail.conversationId,
											eventId: detail.eventId,
										}
									: {}),
							}),
						),
					),
				);
				const config = resolveTediWidgetConfig(organization);
				lifecycleAnalyticsEnabled = config.analyticsEnabled === true;
				const preferenceKey = await quickChatPreferenceKey(
					context.organization.id,
					identityRef.current.email,
				);
				if (disposed || !window.Tedix) return;
				window.Tedix.init({
					script,
					consent: {
						functional: true,
						personalization: true,
						analytics: lifecycleAnalyticsEnabled,
					},
					tenant: context.organization.slug,
					title: config.title,
					// The generated "Your assistant for …" only repeats the title; an
					// organization's own subtitle stays. Empty, not absent, so published
					// branding cannot fill the generic one back in.
					subtitle:
						config.subtitle === defaultTediWidgetConfig(organization).subtitle
							? ""
							: config.subtitle,
					product: config.product,
					portableTool,
					requireSignedPortableRoute: true,
					...(preferenceKey ? { preferenceKey } : {}),
					// The agent runs under os:run; without it the chat opens on a tedi.
					...quickChatHomeOptions(context.authority),
					conversationStarters: config.conversationStarters,
					locale: config.locale ?? "en-US",
					accent: config.accentColor,
					accentDark: config.accentColorDark,
					assistantLogoUrl: config.assistantLogoUrl,
					assistantLogoUrlDark: config.assistantLogoUrlDark,
					launcherIconUrl: config.launcherIconUrl,
					launcherIconUrlDark: config.launcherIconUrlDark,
					themeMode: config.themeMode,
					launcherPosition: config.launcherPosition,
					horizontalOffset: config.horizontalOffset ?? 22,
					bottomOffset: config.bottomOffset ?? 22,
					// Published widget settings also serve external hosts; OS owns its layers.
					zIndex:
						Number.parseInt(
							getComputedStyle(document.documentElement).getPropertyValue(
								"--tedix-layer-launcher",
							),
							10,
						) || 50,
					launcherMode: config.launcherMode,
					startMode: config.startMode,
					homeModules: config.homeModules,
					translations: config.translations,
					// Use the same embedded turn and local-history path as external hosts.
					// Native OS conversations remain in Chat; asking here creates no workspace.
					session: async ({
						conversationId,
						hostConversationContext,
						selectedTediId,
						pathname,
					}) => {
						const candidates = await getQuickChatTediCandidates(selectedTediId);
						const routeContext = osPortableRouteContext(pathname);
						const route =
							routeContext.routeKey === "workspaces" &&
							pathname === "/workspaces"
								? config.webMcpProfile?.routes.find(
										(candidate) => candidate.match.routeKey === "workspaces",
									)
								: undefined;
						return createSessionWithFallback(candidates, (tediId) =>
							osApi.tedis.createEmbeddedSession({
								tediId,
								// Quick chat is a utility surface, not the tedi's full
								// workstation; the runtime reads this instead of the hostname.
								surface: "os",
								allowedOrigin: window.location.origin,
								conversationId,
								hostOrganizationId: context.organization.id,
								hostOrganizationLabel: context.organization.name,
								hostUserId:
									identityRef.current.email || identityRef.current.name,
								hostUserLabel: identityRef.current.name,
								...(route
									? {
											portableRouteAssertion: {
												routeId: route.id,
												pathname: "/workspaces",
												routeKey: "workspaces",
											},
										}
									: {}),
								...(hostConversationContext ? { hostConversationContext } : {}),
							}),
						);
					},
				});
				publishOsPortableRouteContext(
					portableRouteAdapterRef.current,
					window.location.pathname,
				);
				applyLauncherSuppression(window.location.pathname);
			})().catch((error) => {
				if (
					disposed ||
					initController.signal.aborted ||
					isOsDocumentLeaving(document)
				)
					return;
				reportOsIssue(failureSite, error);
				setStartupFailure({
					reason: quickChatStartupFailure(error),
					retry:
						failureSite === "widget.initialization" ? reloadScript : initialize,
				});
			});
		};
		script.addEventListener("load", initialize, { once: true });
		document.body.append(script);
		return () => {
			disposed = true;
			initController.abort();
			portableRouteAdapterRef.current = null;
			disposers.forEach((dispose) => dispose());
			window.Tedix?.shutdown();
			script.remove();
			document.documentElement.removeAttribute("data-quick-chat-launcher");
		};
	}, [queryClient, startupAttempt, wanted]);

	return (
		<>
			{startupFailure && !shouldSuppressQuickChatLauncher(pathname) && (
				<Alert
					role="status"
					variant="warning"
					className="fixed right-4 bottom-[calc(1rem+max(env(safe-area-inset-bottom,0px),var(--tedix-host-bottom-inset,0px)))] z-(--tedix-layer-launcher) w-fit max-w-[calc(100%-2rem)] bg-kumo-base shadow-tedix-floating"
					description={startupMessage[startupFailure.reason]}
					action={
						startupFailure.reason !== "offline" && (
							<Button
								size="sm"
								variant="outline"
								onClick={startupFailure.retry}
							>
								Retry quick chat
							</Button>
						)
					}
				/>
			)}
			{openHost &&
				createPortal(
					<div slot="composer-notice">
						<CreditsLowNotice />
					</div>,
					openHost,
				)}
		</>
	);
}
