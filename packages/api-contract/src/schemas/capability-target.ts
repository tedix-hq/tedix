/**
 * Shared call-time egress-target checks for organization-owned control-plane
 * capabilities (model routes, tool gateways). An org override names an
 * external base URL; the rules are identical for every capability, so a new
 * capability never loosens them: https only, no redirects (enforced by the
 * caller's fetch), no IP literals or private ranges, and never one of our own
 * hosts. `noun` is the capability's lowercase plural for the owned-host
 * refusal message ("model routes", "tool gateways").
 */

const OWNED_HOSTS = [
	"tedix.dev",
	"workers.dev",
	"tedix.ai",
	"tedix.net",
] as const;

const FORBIDDEN_HOSTNAMES = new Set([
	"localhost",
	"ip6-localhost",
	"broadcasthost",
]);

function isIPv4Literal(hostname: string): boolean {
	const parts = hostname.split(".");
	return (
		parts.length === 4 &&
		parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
	);
}

function isIPv6Literal(hostname: string): boolean {
	return hostname.startsWith("[") || hostname.includes(":");
}

/** Numeric hostnames like `2130706433` or `0177.0.0.1` are IP literals too. */
function isObscuredIpLiteral(hostname: string): boolean {
	if (/^\d+$/.test(hostname)) return true;
	const parts = hostname.split(".");
	return (
		parts.length >= 1 &&
		parts.length <= 4 &&
		parts.every((part) => /^(0x[0-9a-f]+|\d+)$/i.test(part))
	);
}

/**
 * The call-time egress rule for an organization capability target: the URL
 * parser canonicalizes the host first, so `0x7f.0.0.1`, `2130706433` and
 * punycode forms are judged on the resolved name. HTTPS only; no IP literals,
 * no localhost-style names, none of our own public hosts. DNS-private ranges
 * are refused where they can be checked (IP literals); named hosts behind
 * private DNS are the organization's own declared endpoint and the org's key
 * only ever goes to this exact URL.
 */
export function capabilityTargetBlockReason(
	rawUrl: string,
	noun: string,
): string | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return "not a valid URL";
	}
	if (url.protocol !== "https:") return "must use https";
	// A fully-qualified name (`localhost.`) resolves like the bare name.
	const hostname = url.hostname.toLowerCase().replace(/\.+$/, "");
	if (!hostname) return "has no host";
	if (
		isIPv4Literal(hostname) ||
		isIPv6Literal(hostname) ||
		isObscuredIpLiteral(hostname)
	)
		return "IP literal hosts are not allowed";
	if (FORBIDDEN_HOSTNAMES.has(hostname)) return "localhost is not allowed";
	if (
		hostname.endsWith(".localhost") ||
		hostname.endsWith(".local") ||
		hostname.endsWith(".internal") ||
		hostname.endsWith(".lan") ||
		hostname.endsWith(".corp") ||
		hostname.endsWith(".home")
	)
		return "local-style hostnames are not allowed";
	if (
		OWNED_HOSTS.some(
			(host) => hostname === host || hostname.endsWith(`.${host}`),
		)
	)
		return `Tedix platform hosts cannot be ${noun}`;
	if (url.username || url.password)
		return "credentials in the target URL are not allowed";

	return null;
}
