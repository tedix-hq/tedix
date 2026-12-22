import type { WebMcpOrgInfo } from "./webmcp-tool-packs";

const WEBMCP_USER_AGENT = "TedixWebMCPBridge/2.0 (+https://tedix.dev)";
// Native multi-collection search takes ~7s over tenant DB RPCs; allow it to finish.
const WEBMCP_FETCH_TIMEOUT_MS = 15_000;
const WEBMCP_MAX_REDIRECTS = 3;

function publicBase(org: WebMcpOrgInfo): URL | null {
	try {
		const url = new URL(org.publicSiteUrl);
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		return url;
	} catch {
		return null;
	}
}

function isPathWithinPrefix(pathname: string, prefix: string | null): boolean {
	if (!prefix) return true;
	return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function assertAllowedPublicUrl(org: WebMcpOrgInfo, url: URL): void {
	const base = publicBase(org);
	if (
		!base ||
		url.origin !== base.origin ||
		!isPathWithinPrefix(url.pathname, org.publicPathPrefix)
	)
		throw new Error(
			"URL must stay on this tenant's public site and path prefix",
		);
}

export function publicUrlFor(org: WebMcpOrgInfo, path: string): URL | null {
	const base = publicBase(org);
	if (!base) return null;
	const prefix = org.publicPathPrefix ?? "";
	const normalizedPath = path.startsWith("/") ? path : `/${path}`;
	const prefixedPath = isPathWithinPrefix(normalizedPath, org.publicPathPrefix)
		? normalizedPath
		: `${prefix}${normalizedPath}`;
	const url = new URL(prefixedPath, base.origin);
	assertAllowedPublicUrl(org, url);
	return url;
}

async function readBoundedResponse(
	response: Response,
	maxBytes: number,
): Promise<string> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > maxBytes)
		throw new Error("Upstream response is too large");
	if (!response.body) return "";
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error("Upstream response is too large");
			text += decoder.decode(value, { stream: true });
		}
		return text + decoder.decode();
	} finally {
		void reader.cancel();
	}
}

export async function fetchTenantResource(
	org: WebMcpOrgInfo,
	initial: URL,
	maxBytes: number,
): Promise<{ response: Response; body: string; finalUrl: URL }> {
	let current = initial;
	for (let redirects = 0; redirects <= WEBMCP_MAX_REDIRECTS; redirects++) {
		assertAllowedPublicUrl(org, current);
		const controller = new AbortController();
		const timeout = setTimeout(
			() => controller.abort(),
			WEBMCP_FETCH_TIMEOUT_MS,
		);
		let response: Response;
		try {
			response = await fetch(current, {
				redirect: "manual",
				signal: controller.signal,
				headers: { "User-Agent": WEBMCP_USER_AGENT },
			});
		} catch (error) {
			if (controller.signal.aborted)
				throw new Error("Upstream request timed out");
			throw error;
		} finally {
			clearTimeout(timeout);
		}
		if (response.status >= 300 && response.status < 400) {
			const location = response.headers.get("location");
			if (!location) throw new Error("Upstream redirect has no location");
			if (redirects === WEBMCP_MAX_REDIRECTS)
				throw new Error("Too many upstream redirects");
			current = new URL(location, current);
			assertAllowedPublicUrl(org, current);
			continue;
		}
		if (!response.ok)
			throw new Error(`Upstream request failed (${response.status})`);
		return {
			response,
			body: await readBoundedResponse(response, maxBytes),
			finalUrl: current,
		};
	}
	throw new Error("Too many upstream redirects");
}
