import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

const sidebarPages = [
	{
		path: "/computers",
		heading: "Computers",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/dispatcherHealth/list",
			"/api/rpc/workItems/listAttemptProjection",
		],
	},
	{
		path: "/computers/limits",
		heading: "Computers",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/workItems/listResourcePools",
		],
	},
] as const;
const pageFailures = ["Computers unavailable", "Shared limits unavailable"];

export async function checkSidebarPages(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
) {
	const statusPath = "/auth/session-broker/status";
	const origin = new URL(osUrl).origin;
	const documents = new Set<string>(sidebarPages.map(({ path }) => path));
	const reads = new Set<string>(sidebarPages.flatMap(({ reads }) => reads));
	const timeout = 50_000;
	await page.route(
		(url) =>
			url.origin === origin &&
			((documents.has(url.pathname) && url.search === "") ||
				url.pathname === statusPath ||
				reads.has(url.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed = documents.has(path)
				? request.method() === "GET" &&
					request.isNavigationRequest() &&
					request.frame() === page.mainFrame()
				: !request.isNavigationRequest() &&
					request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	await mkdir(screenshotDir, { recursive: true });
	const pages = [];
	for (const { path, heading, reads: expected } of sidebarPages) {
		const url = new URL(path, osUrl);
		const responses = new Map<string, Promise<Response | null>>(
			expected.map((read) => [
				read,
				page
					.waitForResponse(
						(response) => response.url() === new URL(read, osUrl).href,
						{ timeout },
					)
					.catch(() => null),
			]),
		);
		const document = await page.goto(url.href, { timeout });
		if (!document?.ok())
			throw new Error(
				`OS ${path} document refused (HTTP ${document?.status()}).`,
			);
		const executionIds: Record<string, string> = {
			document: z
				.uuid()
				.parse(document.headers()["x-tedix-gateway-execution-id"]),
		};
		for (const [read, pending] of responses) {
			const response = await pending;
			if (!response?.ok())
				throw new Error(
					`OS ${path} read ${read} did not succeed (HTTP ${response?.status() ?? "unknown"}): ${(await response?.text().catch(() => "")) ?? ""}`,
				);
			executionIds[read] = z
				.uuid()
				.parse(response.headers()["x-tedix-gateway-execution-id"]);
		}
		await page
			.getByRole("heading", { name: heading, exact: true })
			.first()
			.waitFor({ timeout });
		await page
			.waitForLoadState("networkidle", { timeout: 10_000 })
			.catch(() => {});
		for (const failure of pageFailures)
			if (await page.getByText(failure, { exact: true }).count())
				throw new Error(`OS ${path} shows "${failure}".`);
		const screenshot = join(
			screenshotDir,
			`${path.slice(1).replaceAll("/", "-")}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		pages.push({
			url: url.href,
			screenshot,
			gatewayExecutionIds: executionIds,
		});
	}
	for (const write of [
		"/api/rpc/workItems/putResourcePool",
		"/api/rpc/mcpPayments/setBudgetPolicy",
		"/api/rpc/mcpPayments/disablePolicy",
	]) {
		const refusal = await page.request.post(new URL(write, osUrl).href, {
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		});
		if (refusal.status() !== 403)
			throw new Error(
				`OS agent write ${write} was not refused (HTTP ${refusal.status()}).`,
			);
	}
	return { agentSessionId, pages, readOnly: true, writeRefused: true };
}
