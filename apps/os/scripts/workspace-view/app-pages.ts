import { mkdir } from "node:fs/promises";
import { join } from "node:path";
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

/**
 * Opens the test app's Config versions tab, then creates a draft, publishes
 * it and activates it there. A change that waits for approval prints its
 * request, and the check reloads the tab until the approved change shows.
 */
export async function checkAppConfigVersions(
	page: Page,
	osUrl: string,
	appId: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
	approvalTimeout: number,
) {
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	const settings = `/apps/${appId}/settings`;
	const status = "/auth/session-broker/status";
	const rpc = (name: string) => `/api/rpc/${name}`;
	const listPath = rpc("apps/listConfigVersions");
	const writePaths = {
		create: rpc("apps/createConfigVersion"),
		publish: rpc("apps/publishConfigVersion"),
		activate: rpc("apps/activateConfigVersion"),
	};
	const rpcPaths = [
		rpc("apps/getByIdWithTools"),
		rpc("appSecrets/list"),
		rpc("appAdapters/list"),
		rpc("adapterBindings/listAdaptersUsingSecret"),
		rpc("adapterBindings/listByAdapter"),
		listPath,
		...Object.values(writePaths),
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
			([settings, status].includes(url.pathname) ||
				rpcPaths.includes(url.pathname)),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === settings
					? request.method() === "GET" &&
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					: !request.isNavigationRequest() &&
						request.method() === (path === status ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);

	await mkdir(screenshotDir, { recursive: true });
	const screenshots: Record<string, string> = {};
	const snap = async (name: string) => {
		const path = join(screenshotDir, `config-versions-${name}.png`);
		await page.screenshot({ path, fullPage: true });
		screenshots[name] = path;
	};
	const table = page.getByRole("table", { name: "Config versions" });
	const openTab = async () => {
		const response = await page.goto(new URL(settings, osUrl).href, {
			timeout,
		});
		if (!response?.ok())
			throw new Error(`App Settings refused (HTTP ${response?.status()}).`);
		const listed = page.waitForResponse(
			(r) => new URL(r.url()).pathname === listPath,
			{ timeout },
		);
		await page.getByRole("tab", { name: "Config versions" }).click();
		const list = await listed;
		if (!list.ok())
			throw new Error(`Config versions refused (HTTP ${list.status()}).`);
		await table
			.or(page.getByText("No config versions yet.", { exact: true }))
			.first()
			.waitFor({ timeout });
	};
	const row = (version: number) =>
		table.getByRole("row").filter({
			has: page.getByRole("cell", { name: `Version ${version}`, exact: true }),
		});
	const rpcResult = z.object({ json: z.unknown() });
	const versionResult = z.object({
		json: z.object({ id: z.uuid(), version: z.number().int() }),
	});
	const approvals: Record<string, string> = {};
	const change = async (
		name: "publish" | "activate",
		version: number,
		shown: () => Promise<boolean>,
	) => {
		const answered = page.waitForResponse(
			(r) => new URL(r.url()).pathname === writePaths[name],
			{ timeout },
		);
		await page
			.getByRole("button", {
				name: `${name === "publish" ? "Publish" : "Activate"} version ${version}`,
			})
			.click();
		const response = await answered;
		if (!response.ok()) {
			const body = rpcResult.safeParse(await response.json().catch(() => null));
			const message = z
				.object({ message: z.string() })
				.safeParse(body.success ? body.data.json : null);
			const request = message.success
				? /Request ([0-9a-f-]{36})/.exec(message.data.message)?.[1]
				: undefined;
			if (!request || !message.success)
				throw new Error(
					`${name} refused (HTTP ${response.status()}): ${message.success ? message.data.message : "no reason"}`,
				);
			approvals[name] = request;
			console.error(
				JSON.stringify({
					waitingForApproval: name,
					version,
					message: message.data.message,
				}),
			);
			const deadline = Date.now() + approvalTimeout;
			for (;;) {
				await openTab();
				if (await shown()) break;
				if (Date.now() > deadline)
					throw new Error(
						`Approval ${request} for ${name} was not decided in time.`,
					);
				await page.waitForTimeout(15_000);
			}
		}
	};
	const hasBadge = (version: number, badge: string) => async () =>
		(await row(version)
			.getByText(badge, { exact: true })
			.count()
			.catch(() => 0)) > 0;

	await openTab();
	await snap("1-list");

	const marker = `agent-browser-check ${new Date().toISOString()}`;
	await page.getByRole("button", { name: "Create draft" }).click();
	await page
		.getByLabel("Config JSON")
		.fill(JSON.stringify({ agentBrowserCheck: marker }, null, 2));
	const created = page.waitForResponse(
		(r) => new URL(r.url()).pathname === writePaths.create,
		{ timeout },
	);
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Create draft" })
		.click();
	const createdResponse = await created;
	if (!createdResponse.ok())
		throw new Error(
			`Create draft refused (HTTP ${createdResponse.status()}): ${await createdResponse.text()}`,
		);
	const draft = versionResult.parse(await createdResponse.json()).json;
	await row(draft.version).getByText("Draft", { exact: true }).waitFor({
		timeout,
	});
	await snap("2-draft");

	await change("publish", draft.version, hasBadge(draft.version, "Published"));
	await row(draft.version).getByText("Published", { exact: true }).waitFor({
		timeout,
	});
	await snap("3-published");

	await change("activate", draft.version, hasBadge(draft.version, "Active"));
	await row(draft.version).getByText("Active", { exact: true }).waitFor({
		timeout,
	});
	await snap("4-active");

	// An approved change runs from the approval, not from this page.
	for (const path of [
		settings,
		listPath,
		writePaths.create,
		...(approvals.publish ? [] : [writePaths.publish]),
		...(approvals.activate ? [] : [writePaths.activate]),
	])
		if (!receipts.has(path))
			throw new Error(`Missing gateway receipt for ${path}.`);
	return {
		agentSessionId,
		appId,
		versionId: draft.id,
		version: draft.version,
		config: { agentBrowserCheck: marker },
		listedCreatedPublishedActivated: true,
		approvalRequestIds: approvals,
		screenshots,
		gatewayExecutionIds: Object.fromEntries(
			[...receipts].map(([path, ids]) => [path, [...ids]]),
		),
	};
}
