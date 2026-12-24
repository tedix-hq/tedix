import {
	buildSessionBrokerAuthorizeUrl,
	buildSessionBrokerLoginUrl,
	SESSION_BROKER_LOGIN_ORIGIN,
} from "@tedix/auth/session-broker";
import { isDescopeFlowContinuation } from "@/shared/session-broker-navigation";

/** Older Desktop versions used desktop=1 and did not advertise a channel. */
export function emailedLinkTarget(href: string, userAgent: string): string {
	const url = new URL(href);
	const channel = /(?:^|\s)TedixChannel\/(\S*)/.exec(userAgent)?.[1];
	url.searchParams.delete("desktop");
	if (userAgent.includes("TedixDesktop/")) {
		if (channel === undefined || channel === "stable")
			url.searchParams.set("desktop", "1");
		else if (channel === "local" || channel === "nightly")
			url.searchParams.set("desktop", channel);
	}
	return url.href;
}

export function emailedDesktopAppLink(href: string): string | undefined {
	if (!isDescopeFlowContinuation(href)) return;
	const markers = new URL(href).searchParams.getAll("desktop");
	if (markers.length !== 1) return;
	const [channel] = markers;
	if (channel !== "1" && channel !== "local" && channel !== "nightly") return;
	const protocol = channel === "1" ? "tedix" : `tedix-${channel}`;
	return `${protocol}://sign-in?link=${encodeURIComponent(href)}`;
}

export interface ProductLoginIntent {
	authorizeUrl: string;
	intentId: string;
	skipOrganizationPreparation: boolean;
}

/**
 * Resolve the one value allowed on the shared human-login URL. All tenant,
 * callback, redirect, and session context remains inside the broker intent.
 */
export function resolveProductLoginIntent(
	value: string,
): ProductLoginIntent | null {
	try {
		const loginUrl = new URL(value);
		const intentId = loginUrl.searchParams.get("intent");
		if (!intentId) return null;
		const osOrigin = typeof __OS_URL__ === "string" ? __OS_URL__ : undefined;
		if (
			osOrigin &&
			osOrigin !== SESSION_BROKER_LOGIN_ORIGIN &&
			loginUrl.origin !== osOrigin
		)
			return null;
		const brokerOrigin =
			typeof __SESSION_BROKER_URL__ === "string"
				? __SESSION_BROKER_URL__
				: undefined;
		buildSessionBrokerLoginUrl(intentId, { osOrigin });
		return {
			authorizeUrl: buildSessionBrokerAuthorizeUrl(intentId, brokerOrigin),
			intentId,
			skipOrganizationPreparation:
				loginUrl.searchParams.get("outbound") === "1",
		};
	} catch {
		return null;
	}
}
