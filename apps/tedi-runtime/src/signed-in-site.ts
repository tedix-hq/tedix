import type { BrowserHostnamePolicy } from "@tedix/api-contract/schemas/tedi-browser-policy";
import { platformDomains } from "@tedix/worker-kit/platform-hosts";
import { browserEgressDecision } from "./browser-egress-policy";

/**
 * The site a kept sign-in belongs to: one exact host, where `www.` counts as
 * the same site. Null for anything a sign-in is never kept for: plain HTTP, an
 * IP address, a bare name, a non-standard port, and Tedix's own pages, whose
 * session would let a tedi act as the person in Tedix itself.
 */
export function signInSite(
	url: string,
	env: { PLATFORM_DOMAINS?: string },
): string | null {
	let address: URL;
	try {
		address = new URL(url);
	} catch {
		return null;
	}
	const host = address.hostname.toLowerCase().replace(/\.$/, "");
	if (
		address.protocol !== "https:" ||
		address.port ||
		address.username ||
		address.password ||
		!/^(?=.{1,253}$)(?:[a-z0-9-]{1,63}\.)+[a-z][a-z0-9-]{0,62}$/.test(host) ||
		platformDomains(env).some(
			(domain) => host === domain || host.endsWith(`.${domain}`),
		)
	)
		return null;
	return host.replace(/^www\./, "");
}

/** The two hosts a kept sign-in covers. */
export function siteHosts(site: string): string[] {
	return [site, `www.${site}`];
}

/** Whether a kept sign-in's browser may show this page. */
export function siteAllowsUrl(
	site: string,
	url: string,
	policies: readonly (BrowserHostnamePolicy | undefined)[],
): boolean {
	let address: URL;
	try {
		address = new URL(url);
	} catch {
		return false;
	}
	return (
		address.protocol === "https:" &&
		!address.port &&
		siteHosts(site).includes(address.hostname) &&
		browserEgressDecision(url, policies).decision === "allow"
	);
}
