import type { Page } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

export async function checkAppBindings(
	page: Page,
	osUrl: string,
	appId: string,
	authorization: string,
	agentSessionId: string,
) {
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	const settings = `/apps/${appId}/settings`;
	const tools = `/apps/${appId}/tools`;
	const status = "/auth/session-broker/status";
	const readPaths = [
		"/api/rpc/apps/getByIdWithTools",
		"/api/rpc/appSecrets/list",
		"/api/rpc/appAdapters/list",
		"/api/rpc/adapterBindings/listAdaptersUsingSecret",
		"/api/rpc/adapterBindings/listByAdapter",
	];
	const receipts = new Map<string, Set<string>>();
	page.on("response", (response) => {
		const url = new URL(response.url());
		const execution = z
			.uuid()
			.safeParse(response.headers()["x-tedix-gateway-execution-id"]);
		if (!response.ok() || url.origin !== origin || !execution.success) return;
		const ids = receipts.get(url.pathname) ?? new Set<string>();
		ids.add(execution.data);
		receipts.set(url.pathname, ids);
	});

	await page.route(
		(url) =>
			url.origin === origin &&
			!url.search &&
			([settings, tools, status].includes(url.pathname) ||
				readPaths.includes(url.pathname)),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed = [settings, tools].includes(path)
				? request.method() === "GET" &&
					request.isNavigationRequest() &&
					request.frame() === page.mainFrame()
				: !request.isNavigationRequest() &&
					request.method() === (path === status ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	for (const [path, bound, unbound] of [
		[
			settings,
			page.getByText(/^Used by /),
			page.getByText("Not used by any adapter.", { exact: true }),
		],
		[
			tools,
			page.getByRole("list", { name: "Bound secrets" }).getByRole("listitem"),
			page.getByText("No secrets bound.", { exact: true }),
		],
	] as const) {
		const response = await page.goto(new URL(path, osUrl).href, { timeout });
		if (!response?.ok())
			throw new Error(`App document refused (HTTP ${response?.status()}).`);
		await bound.first().waitFor({ timeout });
		await unbound.first().waitFor({ timeout });
	}

	for (const path of [settings, tools, ...readPaths]) {
		if (!receipts.has(path))
			throw new Error(`Missing gateway receipt for ${path}.`);
	}
	for (const path of [
		"/api/rpc/appSecrets/get",
		"/api/rpc/adapterBindings/set",
	]) {
		const response = await page.request.post(new URL(path, osUrl).href, {
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		});
		if (response.status() !== 403)
			throw new Error(`Expected HTTP 403 for ${path}.`);
	}
	return {
		agentSessionId,
		boundAndUnboundRenderedOnBothPages: true,
		secretValueAndWritePathsRefused: true,
		gatewayExecutionIds: Object.fromEntries(
			[...receipts].map(([path, ids]) => [path, [...ids]]),
		),
	};
}
