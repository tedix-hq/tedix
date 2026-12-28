import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import {
	SESSION_BROKER_AUTHORIZE_PATH,
	SESSION_BROKER_ORIGIN,
} from "@tedix/auth/session-broker";
import { osApi } from "@/lib/api";
import {
	type ConnectionFlow,
	keepConnectionFlow,
	stageConnectTicket,
} from "@/lib/connections-flow";
import {
	CONNECT_FLOW_KEY,
	CONNECT_POPUP_ABANDONED_REASON,
	CONNECT_RETURN_TO_KEY,
	CONNECTION_COMPLETE_MESSAGE,
	CONNECTION_FAILED_MESSAGE,
	connectionFailureMessage,
} from "@/lib/connections-messages";

const CONNECT_POPUP_FEATURES = "popup=yes,width=560,height=760";

/** How often the opener checks whether the consent window was abandoned. */
const CONNECT_POPUP_POLL_MS = 250;

function isBrokerAuthorizeUrl(url: URL | null): url is URL {
	return (
		url?.origin === SESSION_BROKER_ORIGIN &&
		url.pathname === SESSION_BROKER_AUTHORIZE_PATH &&
		!url.username &&
		!url.password &&
		!url.hash &&
		Boolean(url.searchParams.get("intent"))
	);
}

/** Move the staged reconnect to the tab that will receive the callback. */
export function continueDesktopOauth(target: Window): boolean {
	const parameters = new URLSearchParams(target.location.hash.slice(1));
	const authorize = URL.parse(parameters.get("authorize") ?? "");
	const appId = parameters.get("appId");
	const connectionInstanceId = parameters.get("connectionInstanceId");
	const nonce = parameters.get("nonce");
	const scopes = parameters.get("scopes")?.split(" ");
	const ticket = parameters.get("ticket");
	const returnPath = parameters.get("returnTo") ?? "";
	const returnTo = URL.parse(returnPath, target.location.origin);
	try {
		// Remove the subject-bound ticket from browser history before leaving OS.
		target.history.replaceState(
			target.history.state,
			"",
			target.location.pathname,
		);
		if (
			!isBrokerAuthorizeUrl(authorize) ||
			!appId ||
			connectionInstanceId === "" ||
			!nonce ||
			!ticket ||
			!returnPath.startsWith("/") ||
			returnTo?.origin !== target.location.origin ||
			returnTo.pathname.startsWith("//")
		)
			return false;
		target.sessionStorage.setItem(
			CONNECT_RETURN_TO_KEY,
			`${returnTo.pathname}${returnTo.search}${returnTo.hash}`,
		);
		if (
			!keepConnectionFlow(target, {
				appId,
				...(connectionInstanceId ? { connectionInstanceId } : {}),
				nonce,
				ticket,
				effectiveScope: "user",
				...(scopes ? { scopes } : {}),
			})
		) {
			target.sessionStorage.removeItem(CONNECT_RETURN_TO_KEY);
			return false;
		}
		target.location.replace(authorize.href);
		return true;
	} catch {
		return false;
	}
}

/** Remember the page the connect started from before leaving it. */
function rememberConnectReturnTo(): void {
	try {
		window.sessionStorage.setItem(
			CONNECT_RETURN_TO_KEY,
			`${window.location.pathname}${window.location.search}`,
		);
	} catch {
		// Private-mode storage denial only costs the return trip.
	}
}

/**
 * Open the consent window. It must be opened synchronously inside the click
 * that started the connect — the session-broker check and the bridge request
 * both happen after this point, and a `window.open` past those awaits is
 * outside the user-gesture window every browser requires.
 */
function openConnectPopup(flow: ConnectionFlow): Window | null {
	let popup: Window | null = null;
	try {
		popup = window.open(
			"",
			`tedix-oauth-connect-${flow.nonce}`,
			CONNECT_POPUP_FEATURES,
		);
		popup?.sessionStorage.setItem(CONNECT_FLOW_KEY, JSON.stringify(flow));
		return popup;
	} catch {
		popup?.close();
		return null;
	}
}

/**
 * Resolve when the callback route posts its completion message from our own
 * origin; reject when the person closes the consent window instead. A popup
 * navigated to the provider is cross-origin, so `closed` polling is the only
 * abandonment signal available to the opener.
 */
function awaitConnectionComplete(
	popup: Window,
	flow: ConnectionFlow,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const settle = () => {
			window.removeEventListener("message", onMessage);
			clearInterval(poll);
		};
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== window.location.origin) return;
			if (event.source !== popup) return;
			const message = event.data as
				| (Partial<ConnectionFlow> & { type?: string; reason?: string })
				| null;
			if (
				(message?.type !== CONNECTION_COMPLETE_MESSAGE &&
					message?.type !== CONNECTION_FAILED_MESSAGE) ||
				message.nonce !== flow.nonce ||
				message.appId !== flow.appId ||
				message.effectiveScope !== flow.effectiveScope ||
				message.connectionInstanceId !== flow.connectionInstanceId
			)
				return;
			settle();
			if (message.type === CONNECTION_FAILED_MESSAGE) {
				reject(new Error(connectionFailureMessage(message.reason)));
				return;
			}
			resolve();
		};
		const poll = setInterval(() => {
			if (!popup.closed) return;
			settle();
			reject(new Error(CONNECT_POPUP_ABANDONED_REASON));
		}, CONNECT_POPUP_POLL_MS);
		window.addEventListener("message", onMessage);
	});
}

/**
 * Start an OAuth connection through the same-origin Worker bridge.
 *
 * Browser JavaScript sends only provider and callback metadata; the Worker
 * resolves the verified HttpOnly product session and creates the authorization-host handoff.
 * This keeps the product broker as the sole session owner while using
 * Descope's native user/tenant ownership semantics.
 *
 * Consent runs in a popup so the caller keeps the page — and the conversation —
 * it started from, and resolves only once `/oauth/callback` posts back. When
 * the browser blocks the popup, callers that can leave their page may fall
 * back to top-level navigation. Desktop opens personal consent in the system
 * browser; callers can verify the result when the OS window regains focus.
 */
export async function startOauthConnect(input: {
	appId: string;
	effectiveScope: "tenant" | "user";
	registrationMode?: ConnectionProvider["registrationMode"];
	connectionInstanceId?: string;
	scopes?: string[];
	stayOnPage?: boolean;
}): Promise<"external" | void> {
	const flow: ConnectionFlow = {
		appId: input.appId,
		effectiveScope: input.effectiveScope,
		...(input.connectionInstanceId
			? { connectionInstanceId: input.connectionInstanceId }
			: {}),
		nonce: crypto.randomUUID(),
		...(input.scopes?.length ? { scopes: input.scopes } : {}),
		...(input.registrationMode
			? { registrationMode: input.registrationMode }
			: {}),
	};
	if (
		input.effectiveScope === "user" &&
		input.registrationMode !== "cimd" &&
		navigator.userAgent.split(" ").includes("TedixDesktopOAuth/1")
	) {
		const { pathname, search, hash } = window.location;
		await stageConnectTicket(flow);
		const authorize = await resolveAuthorizeUrl(input);
		if (!flow.ticket || !isBrokerAuthorizeUrl(URL.parse(authorize))) {
			throw new Error("Could not prepare the connection for your browser.");
		}
		const parameters = new URLSearchParams({
			authorize,
			appId: flow.appId,
			...(flow.connectionInstanceId
				? { connectionInstanceId: flow.connectionInstanceId }
				: {}),
			nonce: flow.nonce,
			ticket: flow.ticket,
			returnTo: `${pathname}${search}${hash}`,
			...(input.scopes?.length ? { scopes: input.scopes.join(" ") } : {}),
		});
		window.location.href = `/oauth/desktop#${parameters}`;
		return "external";
	}
	let popup = openConnectPopup(flow);
	try {
		if (input.stayOnPage && (!popup || popup.closed))
			throw new Error("Allow popups for Tedix, then try again.");
		await stageConnectTicket(flow);
		if (popup && !popup.closed && !keepConnectionFlow(popup, flow)) {
			popup.close();
			popup = null;
		}
		const authorizeUrl = await resolveAuthorizeUrl(input);
		if (!popup || popup.closed) {
			if (input.stayOnPage) throw new Error(CONNECT_POPUP_ABANDONED_REASON);
			rememberConnectReturnTo();
			keepConnectionFlow(window, flow);
			window.location.href = authorizeUrl;
			return;
		}
		try {
			popup.location.href = authorizeUrl;
		} catch {
			popup.close();
			if (input.stayOnPage) throw new Error(CONNECT_POPUP_ABANDONED_REASON);
			rememberConnectReturnTo();
			keepConnectionFlow(window, flow);
			window.location.href = authorizeUrl;
			return;
		}
		await awaitConnectionComplete(popup, flow);
	} catch (error) {
		popup?.close();
		throw error;
	}
}

/**
 * Start sign-in directly from an Add account click, without a naming step.
 * Open before creating the slot to retain the browser's user gesture. The slot
 * survives cancellation: a provider may already have written its grant, so
 * cleanup must never delete it based only on a popup result. Inventory, not
 * this callback, determines whether the account is actually connected.
 */
export async function startNamedOauthConnect(input: {
	appId: string;
	effectiveScope: "user" | "tenant";
	label?: string;
	scopes?: string[];
	/** Runs before the account is created, while the window is already open. */
	prepare?: () => Promise<unknown>;
}): Promise<{ connectionInstanceId: string } | undefined> {
	const flow: ConnectionFlow = {
		appId: input.appId,
		effectiveScope: input.effectiveScope,
		nonce: crypto.randomUUID(),
		...(input.scopes?.length ? { scopes: input.scopes } : {}),
	};
	let popup = openConnectPopup(flow);
	try {
		await input.prepare?.();
		const instance = await osApi.connections.createConnectionInstance({
			appId: input.appId,
			label: input.label?.trim() || "Account",
			scope: flow.effectiveScope,
		});
		flow.connectionInstanceId = instance.id;
		if (popup?.closed) throw new Error(CONNECT_POPUP_ABANDONED_REASON);
		await stageConnectTicket(flow);
		if (popup && !keepConnectionFlow(popup, flow)) {
			popup.close();
			popup = null;
		}
		const authorizeUrl = await resolveAuthorizeUrl({
			...flow,
			scopes: input.scopes,
		});
		if (popup?.closed) throw new Error(CONNECT_POPUP_ABANDONED_REASON);
		if (!popup) {
			rememberConnectReturnTo();
			keepConnectionFlow(window, flow);
			window.location.href = authorizeUrl;
			return undefined;
		}
		try {
			popup.location.href = authorizeUrl;
		} catch {
			popup.close();
			rememberConnectReturnTo();
			keepConnectionFlow(window, flow);
			window.location.href = authorizeUrl;
			return undefined;
		}
		await awaitConnectionComplete(popup, flow);
		return { connectionInstanceId: instance.id };
	} catch (error) {
		popup?.close();
		throw error;
	}
}

/** Sign in to the same account again, in the window that just returned from it. */
export async function connectAgain(previous: ConnectionFlow): Promise<void> {
	const flow = { ...previous, nonce: crypto.randomUUID() };
	await stageConnectTicket(flow);
	const authorizeUrl = await resolveAuthorizeUrl(flow);
	if (!keepConnectionFlow(window, flow))
		throw new Error("Your browser did not let Tedix start the sign-in again.");
	window.location.href = authorizeUrl;
}

/**
 * Exchange the verified product session for the provider's authorize URL.
 *
 * Call the narrow bridge directly instead of booting Descope's browser SDK.
 * The Worker resolves the verified HttpOnly product session and creates the
 * broker handoff. One ordinary fetch also keeps SDK initialization or
 * fingerprinting out of this user gesture.
 */
async function resolveAuthorizeUrl(input: {
	appId: string;
	effectiveScope: "tenant" | "user";
	registrationMode?: ConnectionProvider["registrationMode"];
	connectionInstanceId?: string;
	scopes?: string[];
}): Promise<string> {
	const callbackTarget = new URL(`${window.location.origin}/oauth/callback`);
	if (input.registrationMode === "cimd") {
		const result = await osApi.connections.initiateConnection({
			appId: input.appId,
			redirectUri: callbackTarget.toString(),
			tokenScope: input.effectiveScope,
			...(input.scopes?.length ? { scopes: input.scopes } : {}),
		});
		return result.redirectUrl;
	}
	const response = await fetch("/auth/session-broker/status", {
		credentials: "same-origin",
	});
	const status: {
		authenticated?: boolean;
		tenantId?: unknown;
	} | null = response.ok ? await response.json().catch(() => null) : null;
	if (status?.authenticated !== true) {
		throw new Error("Your Tedix sign-in must be refreshed before connecting.");
	}
	const tenantConnect = input.effectiveScope === "tenant";
	if (
		tenantConnect &&
		(typeof status.tenantId !== "string" || status.tenantId.length === 0)
	) {
		throw new Error("This workspace has no Descope tenant connection target.");
	}
	const connectResponse = await fetch(
		"/auth/descope/v1/outbound/oauth/connect",
		{
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				appId: input.appId,
				...(input.connectionInstanceId
					? { connectionInstanceId: input.connectionInstanceId }
					: {}),
				...(tenantConnect
					? { tenantId: status.tenantId as string, tenantLevel: true }
					: {}),
				options: {
					redirectUrl: callbackTarget.toString(),
					...(input.scopes?.length ? { scopes: input.scopes } : {}),
				},
			}),
		},
	);
	const result: { url?: unknown } | null = connectResponse.ok
		? await connectResponse.json().catch(() => null)
		: null;
	if (typeof result?.url !== "string" || result.url.length === 0) {
		throw new Error("Descope could not start the provider connection.");
	}
	return result.url;
}
