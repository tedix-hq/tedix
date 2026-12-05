import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import { chromium, type Page, type Route } from "playwright";
import * as z from "zod";
import { resolveExternalAgentAuth } from "../../../packages/cli/src/external-agent";
import { plainWorkText } from "../src/lib/work-detail";

async function fetchWithAgent(route: Route, authorization: string) {
	// Playwright's request client adds the credential outside the page. Never
	// send it on redirects or let page code observe it as a request header.
	const request = route.request();
	const headers: Record<string, string> = { Authorization: authorization };
	if (request.isNavigationRequest()) headers.Accept = "text/html";
	const contentType = request.headers()["content-type"];
	if (contentType) headers["Content-Type"] = contentType;
	const response = await route
		.fetch({
			headers,
			maxRedirects: 0,
			timeout: 45_000,
		})
		.catch(() => null);
	if (!response) return route.abort();
	if (response.status() >= 300 && response.status() < 400)
		return route.fulfill({ status: 401, body: "Agent request redirected." });
	await route.fulfill({ response });
}

async function checkWorkView(
	page: Page,
	osUrl: string,
	workItemId: string,
	authorization: string,
	agentSessionId: string,
) {
	const listUrl = new URL("/work?view=items", osUrl);
	const itemUrl = new URL(`/work/items/${workItemId}`, osUrl);
	const statusPath = "/auth/session-broker/status";
	const listPath = "/api/rpc/workItems/list";
	const detailPath = "/api/rpc/workItems/getById";
	const executionIds = new Map<string, string>();
	const timeout = 50_000;
	page.on("response", (response) => {
		const url = new URL(response.url());
		const executionId = z
			.uuid()
			.safeParse(response.headers()["x-tedix-gateway-execution-id"]);
		if (url.origin === listUrl.origin && response.ok() && executionId.success)
			executionIds.set(url.pathname, executionId.data);
	});
	await page.route(
		(url) =>
			url.origin === listUrl.origin &&
			(url.href === listUrl.href ||
				url.href === itemUrl.href ||
				[statusPath, listPath, detailPath].includes(url.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			if (path === listUrl.pathname || path === itemUrl.pathname) {
				if (
					request.method() !== "GET" ||
					!request.isNavigationRequest() ||
					request.frame() !== page.mainFrame()
				)
					return route.abort();
			} else if (
				request.isNavigationRequest() ||
				!(path === statusPath
					? request.method() === "GET"
					: request.method() === "POST")
			) {
				return route.abort();
			}
			return fetchWithAgent(route, authorization);
		},
	);
	for (const [url, apiPath] of [
		[listUrl, listPath],
		[itemUrl, detailPath],
	] as const) {
		const dataPromise = page
			.waitForResponse(
				(response) => response.url() === new URL(apiPath, osUrl).href,
				{ timeout },
			)
			.catch(() => null);
		const document = await page.goto(url.href, { timeout });
		if (!document?.ok())
			throw new Error(
				`OS ${url.pathname} document refused (HTTP ${document?.status()}).`,
			);
		const data = await dataPromise;
		if (!data?.ok())
			throw new Error(
				`OS ${url.pathname} read did not succeed (HTTP ${data?.status() ?? "unknown"}).`,
			);
		const payload: unknown = await data.json();
		if (apiPath === listPath) {
			await page
				.getByRole("heading", { name: "All work", exact: true })
				.waitFor({ timeout });
			await page
				.locator("table")
				.or(page.getByText("No Work Items yet", { exact: true }))
				.first()
				.waitFor({ timeout });
		} else {
			const item = z
				.object({
					json: z.object({
						workItem: z.object({
							id: z.literal(workItemId),
							title: z.string(),
						}),
					}),
				})
				.parse(payload).json.workItem;
			await page
				.getByRole("heading", { name: plainWorkText(item.title), exact: true })
				.first()
				.waitFor({ timeout });
		}
	}
	const refusal = await page.request.post(
		new URL("/api/rpc/workItems/create", osUrl).href,
		{
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refusal.status() !== 403)
		throw new Error(
			`OS agent Work write was not refused (HTTP ${refusal.status()}).`,
		);
	console.log(
		JSON.stringify({
			workUrl: listUrl.href,
			workItemUrl: itemUrl.href,
			agentSessionId,
			gatewayExecutionIds: Object.fromEntries(
				[statusPath, listPath, detailPath].map((path) => [
					path,
					z.uuid().parse(executionIds.get(path)),
				]),
			),
			readOnly: true,
			writeRefused: true,
		}),
	);
}

async function checkOsView() {
	const work = process.argv[2] === "--work";
	const id = z
		.uuid()
		.parse(process.argv[work ? 3 : 2])
		.toLowerCase();
	const {
		TEDIX_EXTERNAL_AGENT: selector,
		TEDIX_AGENT_SESSION: sessionKey,
		TEDIX_WORKSPACE: workspace,
		TEDIX_ORGANIZATION: organization,
	} = process.env;
	if (!selector || !sessionKey || !workspace || !organization)
		throw new Error("Run this check inside a Tedix external-agent session.");

	const auth = await resolveExternalAgentAuth({
		workspace,
		organization,
		selector,
		sessionKey,
	});
	const endpoint = new URL(auth.mcpUrl);
	const tenant = resolveSurfaceTenant(endpoint.hostname, {
		expectedSurface: "mcp",
	});
	const slug = tenant.slug?.endsWith("-unified")
		? tenant.slug.slice(0, -"-unified".length)
		: null;
	const osUrl = buildSurfaceUrl("os", slug);
	if (
		tenant.kind !== "tenant" ||
		!osUrl ||
		endpoint.href !== buildSurfaceUrl("mcp", tenant.slug, { path: "endpoint" })
	)
		throw new Error(
			"The agent must use its organization's canonical unified gateway.",
		);

	const authorization = auth.headers.Authorization;
	const claims =
		authorization && decodeTokenUnsafe(authorization.slice("Bearer ".length));
	if (
		!claims ||
		claims.iss !== "tedix:token-exchange" ||
		typeof claims.sub !== "string" ||
		!claims.sub.startsWith("external-agent-session:") ||
		claims.aud !== endpoint.href
	)
		throw new Error(
			"A verified external-agent session credential is required.",
		);

	const agentSessionId = claims.sub.slice("external-agent-session:".length);
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext({ serviceWorkers: "block" });
		const page = await context.newPage();
		if (work) {
			await checkWorkView(page, osUrl, id, authorization, agentSessionId);
			return;
		}
		const url = new URL("/tedi-console", osUrl);
		url.searchParams.set("workspace", id);
		await page.route(url.href, async (route) => {
			if (
				route.request().method() !== "GET" ||
				!route.request().isNavigationRequest() ||
				route.request().frame() !== page.mainFrame()
			)
				return route.abort();
			return fetchWithAgent(route, authorization);
		});
		const response = await page.goto(url.href, { timeout: 50_000 });
		if (!response?.ok())
			throw new Error(
				`OS Workspace check refused (HTTP ${response?.status() ?? "unknown"}).`,
			);
		const readOnly = page.locator(`[data-agent-workspace-check="${id}"]`);
		await readOnly.waitFor({ state: "visible", timeout: 5_000 });
		console.log(
			JSON.stringify({
				url: url.href,
				workspaceId: id,
				workspaceName: await page
					.getByRole("heading", { level: 1 })
					.textContent(),
				agentSessionId,
				gatewayExecutionId: z
					.string()
					.uuid()
					.parse(await readOnly.getAttribute("data-gateway-execution")),
				readOnly: true,
			}),
		);
	} finally {
		await browser.close();
	}
}

await checkOsView();
