import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import { chromium } from "playwright";
import * as z from "zod";
import { resolveExternalAgentAuth } from "../../../packages/cli/src/external-agent";

async function checkWorkspaceView() {
	const workspaceId = z.string().uuid().parse(process.argv[2]).toLowerCase();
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

	const url = new URL("/tedi-console", osUrl);
	url.searchParams.set("workspace", workspaceId);
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext({ serviceWorkers: "block" });
		const page = await context.newPage();
		await page.route(url.href, async (route) => {
			if (
				route.request().method() !== "GET" ||
				!route.request().isNavigationRequest() ||
				route.request().frame() !== page.mainFrame()
			)
				return route.abort();
			// The credential stays in Playwright's request client. The page
			// receives only the rendered response; never send it on redirects.
			const response = await route
				.fetch({
					headers: { Authorization: authorization },
					maxRedirects: 0,
					timeout: 45_000,
				})
				.catch(() => null);
			if (!response || (response.status() >= 300 && response.status() < 400))
				return route.abort();
			await route.fulfill({ response });
		});
		const response = await page.goto(url.href, { timeout: 50_000 });
		if (!response?.ok())
			throw new Error(
				`OS Workspace check refused (HTTP ${response?.status() ?? "unknown"}).`,
			);
		const readOnly = page.locator(
			`[data-agent-workspace-check="${workspaceId}"]`,
		);
		await readOnly.waitFor({ state: "visible", timeout: 5_000 });
		console.log(
			JSON.stringify({
				url: url.href,
				workspaceId,
				workspaceName: await page
					.getByRole("heading", { level: 1 })
					.textContent(),
				agentSessionId: claims.sub.slice("external-agent-session:".length),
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

await checkWorkspaceView();
