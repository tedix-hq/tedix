import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod";
import { readBrowserSession } from "../../dev/test-email-sign-in";
import { plainWorkText } from "../../src/lib/work-detail";
import { fetchWithAgent } from "./agent-session";

export async function checkWorkView(
	page: Page,
	osUrl: string,
	workItemId: string,
	authorization: string,
	agentSessionId: string,
) {
	const listUrl = new URL("/work?tab=planned", osUrl);
	const itemUrl = new URL(`/work/items/${workItemId}`, osUrl);
	const statusPath = "/auth/session-broker/status";
	// Planned looks up the organization's own Planned app before it lists Work.
	const plannedAppPath = "/api/rpc/osWorkspaces/gadgets/workApps";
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
				[statusPath, plannedAppPath, listPath, detailPath].includes(
					url.pathname,
				)),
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
		if (!data)
			throw new Error(`OS ${url.pathname} never requested ${apiPath}.`);
		if (!data.ok())
			throw new Error(
				`OS ${url.pathname} read ${apiPath} did not succeed (HTTP ${data.status()}).`,
			);
		const payload: unknown = await data.json();
		if (apiPath === listPath) {
			await page
				.getByRole("heading", { name: "Work", exact: true })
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
	return {
		workUrl: listUrl.href,
		workItemUrl: itemUrl.href,
		agentSessionId,
		gatewayExecutionIds: Object.fromEntries(
			[statusPath, plannedAppPath, listPath, detailPath].map((path) => [
				path,
				z.uuid().parse(executionIds.get(path)),
			]),
		),
		readOnly: true,
		writeRefused: true,
	};
}

/** Opens Work and one Work Item as the signed-in test account. */
export async function checkSignedInWork(
	page: Page,
	osUrl: string,
	workItemId: string,
	screenshotDir: string,
) {
	const timeout = 50_000;
	const listUrl = new URL("/work?tab=planned", osUrl);
	const itemUrl = new URL(`/work/items/${workItemId}`, osUrl);
	const detailUrl = new URL("/api/rpc/workItems/getById", osUrl).href;
	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize({ width: 1440, height: 900 });

	await page.goto(listUrl.href, { timeout });
	await page
		.getByRole("heading", { name: "Work", exact: true })
		.waitFor({ timeout });
	await page
		.locator("table")
		.or(page.getByText("No Work Items yet", { exact: true }))
		.first()
		.waitFor({ timeout });
	const workScreenshot = join(screenshotDir, "work.png");
	await page.screenshot({ path: workScreenshot });

	const detail = page.waitForResponse(
		(response) =>
			response.url() === detailUrl && response.request().method() === "POST",
		{ timeout },
	);
	await page.goto(itemUrl.href, { timeout });
	const response = await detail;
	if (!response.ok())
		throw new Error(`Work Item read refused (HTTP ${response.status()}).`);
	const title = z
		.object({
			json: z.object({
				workItem: z.object({ id: z.literal(workItemId), title: z.string() }),
			}),
		})
		.parse(await response.json()).json.workItem.title;
	await page
		.getByRole("heading", { name: plainWorkText(title), exact: true })
		.first()
		.waitFor({ timeout });
	const itemScreenshot = join(screenshotDir, "work-item.png");
	await page.screenshot({ path: itemScreenshot });

	const session = await readBrowserSession(page, itemUrl.origin);
	if (!session.authenticated || page.url() !== itemUrl.href)
		throw new Error("The Work page was not open in the signed-in session.");
	return {
		workUrl: listUrl.href,
		workItemUrl: itemUrl.href,
		signedInSubject: session.subject,
		tenantId: session.tenantId,
		screenshots: [workScreenshot, itemScreenshot],
	};
}
