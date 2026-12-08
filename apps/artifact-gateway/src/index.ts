const AUTHORIZATION_HEADERS = [
	"authorization",
	"cookie",
	"proxy-authorization",
	"x-api-key",
	"x-service-binding",
] as const;
const PREVIEW_COOKIE = "__Secure-tedix-preview";

function isSignedBytePath(pathname: string): boolean {
	const segments = pathname.split("/");
	if (segments[1] === "artifacts") {
		return segments[2] === "s" && Boolean(segments[3]) && Boolean(segments[4]);
	}
	if (segments[1] === "skill-media") {
		return Boolean(segments[2]) && Boolean(segments[3]);
	}
	return false;
}

function notFound(gitSha: string): Response {
	return new Response("Not Found", {
		status: 404,
		headers: {
			"Cache-Control": "no-store",
			"Content-Type": "text/plain; charset=utf-8",
			"X-Content-Type-Options": "nosniff",
			"X-Tedix-Git-Sha": gitSha,
		},
	});
}

function health(gitSha: string): Response {
	return Response.json(
		{
			deployedSha: gitSha,
			service: "artifact-gateway",
			status: "ok",
		},
		{
			headers: {
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"X-Tedix-Git-Sha": gitSha,
			},
		},
	);
}

function requestWithoutAuthority(request: Request, preview: boolean): Request {
	const headers = new Headers(request.headers);
	const previewCookie = preview
		? headers
				.get("Cookie")
				?.split(/;\s*/)
				.find((cookie) => cookie.startsWith(`${PREVIEW_COOKIE}=`))
		: undefined;
	for (const name of AUTHORIZATION_HEADERS) headers.delete(name);
	if (previewCookie) headers.set("Cookie", previewCookie);
	for (const name of [...headers.keys()]) {
		if (name.startsWith("x-tedix-")) headers.delete(name);
	}
	return new Request(request, { headers, redirect: "manual" });
}

function responseWithoutAmbientAuthority(
	response: Response,
	gitSha: string,
	preview: boolean,
	exchange: boolean,
): Response {
	const headers = new Headers(response.headers);
	headers.delete("Access-Control-Allow-Credentials");
	if (!exchange || !headers.get("Set-Cookie")?.startsWith(`${PREVIEW_COOKIE}=`))
		headers.delete("Set-Cookie");
	if (!preview) headers.set("Cross-Origin-Resource-Policy", "cross-origin");
	headers.set("Referrer-Policy", "no-referrer");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Tedix-Git-Sha", gitSha);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export async function handleArtifactGatewayRequest(
	request: Request,
	env: Pick<Cloudflare.Env, "API_SERVICE" | "GIT_SHA">,
): Promise<Response> {
	const url = new URL(request.url);
	// authz: public — liveness + deployed-sha probe; serves no tenant data.
	if (request.method === "GET" && url.pathname === "/health")
		return health(env.GIT_SHA);
	// The API verifies the isolated preview grant and scopes its cookie to one link.
	const preview = url.pathname.startsWith("/computer-preview/view/");
	const exchange = preview && request.method === "POST";
	if (request.method !== "GET" && request.method !== "HEAD" && !exchange)
		return notFound(env.GIT_SHA);
	// authz: public — the API allows only catalog asset prefixes on this route.
	if (
		!preview &&
		!isSignedBytePath(url.pathname) &&
		!url.pathname.startsWith("/catalog-assets/")
	)
		return notFound(env.GIT_SHA);

	const response = await env.API_SERVICE.fetch(
		requestWithoutAuthority(request, preview),
	);
	return responseWithoutAmbientAuthority(
		response,
		env.GIT_SHA,
		preview,
		exchange,
	);
}

export default {
	fetch(request, env) {
		return handleArtifactGatewayRequest(request, env);
	},
} satisfies ExportedHandler<Cloudflare.Env>;
