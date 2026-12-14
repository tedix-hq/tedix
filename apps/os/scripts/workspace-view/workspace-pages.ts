import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

const workspaceReads = [
	"/api/rpc/osWorkspaces/workspaces/list",
	"/api/rpc/osWorkspaces/workspaces/get",
	"/api/rpc/osWorkspaces/work/listProjects",
	"/api/rpc/projects/list",
	"/api/rpc/projects/get",
	"/api/rpc/workItems/list",
	"/api/rpc/workItems/listCases",
	"/api/rpc/workItems/listAttemptProjection",
];

/**
 * Opens a Workspace's Work panel on the Timeline, as the OS renders it, under
 * the agent's own credential. Only the panel's reads carry the credential; a
 * write the page or the check attempts is refused.
 */
export async function checkWorkspaceTimeline(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	options: {
		workspaceId: string;
		projectId?: string;
		workItemId?: string;
		screenshotDir: string;
	},
) {
	const url = new URL(`/workspace/${options.workspaceId}`, osUrl);
	url.searchParams.set("pane", "work");
	url.searchParams.set("workView", "timeline");
	if (options.projectId) url.searchParams.set("workProject", options.projectId);
	const statusPath = "/auth/session-broker/status";
	const reads = new Set(workspaceReads);
	const executionIds = new Map<string, string>();
	// A read the page retried successfully is not a failure.
	const failedReads = new Map<string, number>();
	const timeout = 50_000;
	page.on("response", (response) => {
		const path = new URL(response.url()).pathname;
		if (!reads.has(path)) return;
		const read = `${path} ${response.request().postData() ?? ""}`;
		const executionId = z
			.uuid()
			.safeParse(response.headers()["x-tedix-gateway-execution-id"]);
		if (response.ok() && executionId.success) {
			executionIds.set(path, executionId.data);
			failedReads.delete(read);
		} else failedReads.set(read, response.status());
	});
	await page.route(
		(candidate) =>
			candidate.origin === url.origin &&
			(candidate.href === url.href ||
				candidate.pathname === statusPath ||
				reads.has(candidate.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === url.pathname
					? request.method() === "GET" &&
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					: !request.isNavigationRequest() &&
						request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	const document = await page.goto(url.href, { timeout });
	if (!document?.ok())
		throw new Error(
			`OS Workspace document refused (HTTP ${document?.status()}): ${await document?.text().catch(() => "")}`,
		);
	const timeline = page.locator('section[aria-label="Work timeline"]');
	await timeline.waitFor({ state: "visible", timeout });
	await page
		.waitForLoadState("networkidle", { timeout: 30_000 })
		.catch(() => {});
	if (failedReads.size)
		throw new Error(
			`Work panel reads failed: ${JSON.stringify([...failedReads])}`,
		);
	const rows = timeline.locator('a[href^="/work/items/"]');
	const item = options.workItemId
		? rows.and(page.locator(`a[href="/work/items/${options.workItemId}"]`))
		: null;
	const itemText =
		item && (await item.count())
			? await item.locator("xpath=..").innerText()
			: null;
	if (options.workItemId && !itemText)
		throw new Error(
			`Work Item ${options.workItemId} is not on the Workspace Timeline.`,
		);
	await mkdir(options.screenshotDir, { recursive: true });
	const screenshot = join(
		options.screenshotDir,
		`workspace-${options.workspaceId}-timeline.png`,
	);
	await page.screenshot({ path: screenshot, fullPage: true });
	const refusal = await page.request.post(
		new URL("/api/rpc/osWorkspaces/work/attachProject", osUrl).href,
		{
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refusal.status() !== 403)
		throw new Error(
			`OS agent Workspace write was not refused (HTTP ${refusal.status()}).`,
		);
	return {
		url: url.href,
		agentSessionId,
		title: await page.title(),
		timelineRows: await rows.count(),
		actualBars: await timeline.locator(".border-dashed").count(),
		...(itemText
			? {
					workItem: {
						id: options.workItemId,
						text: itemText.split("\n").filter(Boolean),
					},
				}
			: {}),
		screenshot,
		gatewayExecutionIds: {
			document: z
				.uuid()
				.parse(document.headers()["x-tedix-gateway-execution-id"]),
			...Object.fromEntries(executionIds),
		},
		readOnly: true,
		writeRefused: true,
	};
}

export async function checkWorkspaceView(
	page: Page,
	osUrl: string,
	id: string,
	authorization: string,
	agentSessionId: string,
) {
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
	return {
		url: url.href,
		workspaceId: id,
		workspaceName: await page.getByRole("heading", { level: 1 }).textContent(),
		agentSessionId,
		gatewayExecutionId: z
			.string()
			.uuid()
			.parse(await readOnly.getAttribute("data-gateway-execution")),
		readOnly: true,
	};
}
