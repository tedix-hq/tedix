import {
	ARTIFACTS_REPOSITORY_PATH_HEADER,
	CREDENTIAL_PROVIDER_HEADER,
	GITHUB_REPOSITORY_HEADER,
	INTERNAL_HEADER_PREFIX,
	ROUTE_HOSTS_HEADER,
	ROUTE_ID_HEADER,
	ROUTE_PORTS_HEADER,
	ROUTE_TYPE_HEADER,
	requiredHeader,
} from "./egress-headers";

export const DENIED_METHODS = new Set(["CONNECT", "TRACE"]);
const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

export function routeTypeFrom(request: Request): "proxy" | null {
	const rawType = request.headers.get(ROUTE_TYPE_HEADER)?.trim().toLowerCase();
	return rawType === "proxy" ? rawType : null;
}

export function hostMatches(pattern: string, host: string): boolean {
	const lowerPattern = pattern.toLowerCase();
	if (lowerPattern === host) return true;
	if (!lowerPattern.startsWith("*.")) return false;
	const suffix = lowerPattern.slice(1);
	return host.endsWith(suffix) && host.length > suffix.length;
}

export function portOf(url: URL): number {
	if (url.port) return Number(url.port);
	return url.protocol === "http:" ? 80 : 443;
}

export function parseRouteHosts(request: Request): string[] {
	const raw = request.headers.get(ROUTE_HOSTS_HEADER);
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(h): h is string => typeof h === "string" && h.length > 0,
		);
	} catch {
		return [];
	}
}

export function parseRoutePorts(request: Request): number[] | null {
	const raw = request.headers.get(ROUTE_PORTS_HEADER);
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return null;
		const ports = parsed.filter(
			(p): p is number => Number.isInteger(p) && p >= 1 && p <= 65535,
		);
		return ports.length > 0 ? ports : null;
	} catch {
		return null;
	}
}

export function publicProxyRequest(request: Request): Request {
	const headers = new Headers(request.headers);
	for (const header of [...headers.keys()]) {
		const lower = header.toLowerCase();
		if (lower.startsWith(INTERNAL_HEADER_PREFIX)) {
			headers.delete(header);
			continue;
		}
		if (HOP_BY_HOP_HEADERS.has(lower)) headers.delete(header);
	}
	return new Request(request, { headers, redirect: "manual" });
}

export function githubRepositoryForRequest(request: Request): string | null {
	if (request.headers.get(CREDENTIAL_PROVIDER_HEADER) !== "github_app") {
		return null;
	}
	const repository = requiredHeader(request, GITHUB_REPOSITORY_HEADER);
	return repository && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repository)
		? repository
		: null;
}

export function githubRequestIntent(
	request: Request,
	url: URL,
	repository: string,
): "probe" | "fetch" | "push" | "invalid" {
	const routeId = request.headers.get(ROUTE_ID_HEADER);
	if (
		url.protocol !== "https:" ||
		url.port ||
		url.username ||
		url.password ||
		url.hash
	)
		return "invalid";
	if (url.hostname === "api.github.com") {
		return routeId === "github-api-transport" &&
			request.method === "GET" &&
			url.pathname.toLowerCase() === ("/repos/" + repository).toLowerCase() &&
			!url.search
			? "probe"
			: "invalid";
	}
	if (url.hostname !== "github.com" || routeId !== "github-git-transport")
		return "invalid";
	// Only the owner and repository are case insensitive.
	const base = "/" + repository;
	if (url.pathname.slice(0, base.length).toLowerCase() !== base.toLowerCase())
		return "invalid";
	const path = url.pathname.slice(base.length).replace(/^\.git\//, "/");
	if (request.method === "GET" && path === "/info/refs") {
		if (url.search === "?service=git-upload-pack") return "fetch";
		if (url.search === "?service=git-receive-pack") return "push";
	}
	if (request.method === "POST" && !url.search) {
		if (path === "/git-upload-pack") return "fetch";
		if (path === "/git-receive-pack") return "push";
	}
	return "invalid";
}

export function artifactsGitRequestMatchesRepository(
	request: Request,
	url: URL,
): boolean {
	const repositoryPath = requiredHeader(
		request,
		ARTIFACTS_REPOSITORY_PATH_HEADER,
	);
	if (
		request.headers.get(ROUTE_ID_HEADER) !== "artifacts-git-transport" ||
		!repositoryPath ||
		!/^\/git\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*\.git$/.test(
			repositoryPath,
		) ||
		!/^[a-f0-9]{32}\.artifacts\.cloudflare\.net$/.test(url.hostname) ||
		url.protocol !== "https:" ||
		portOf(url) !== 443 ||
		url.hash ||
		url.username ||
		url.password
	)
		return false;
	if (request.method === "GET") {
		return (
			url.pathname === `${repositoryPath}/info/refs` &&
			(url.search === "?service=git-upload-pack" ||
				url.search === "?service=git-receive-pack")
		);
	}
	if (request.method === "POST" && !url.search) {
		return (
			url.pathname === `${repositoryPath}/git-upload-pack` ||
			url.pathname === `${repositoryPath}/git-receive-pack`
		);
	}
	return false;
}
