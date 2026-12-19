import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

export async function checkInteractionView(
	page: Page,
	osUrl: string,
	requestId: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
) {
	const url = new URL(`/work/interactions/${requestId}`, osUrl);
	const statusPath = "/auth/session-broker/status";
	const readPath = "/api/rpc/workInteractions/get";
	const timeout = 50_000;
	await page.route(
		(candidate) =>
			candidate.origin === url.origin &&
			(candidate.href === url.href ||
				[statusPath, readPath].includes(candidate.pathname)),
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
	const read = page
		.waitForResponse(
			(response) => response.url() === new URL(readPath, osUrl).href,
			{ timeout },
		)
		.catch(() => null);
	const document = await page.goto(url.href, { timeout });
	if (!document?.ok())
		throw new Error(
			`OS ${url.pathname} document refused (HTTP ${document?.status()}).`,
		);
	const data = await read;
	if (!data?.ok())
		throw new Error(
			`OS ${url.pathname} read did not succeed (HTTP ${data?.status() ?? "unknown"}).`,
		);
	const executionId = z
		.uuid()
		.parse(data.headers()["x-tedix-gateway-execution-id"]);
	await page
		.locator(".feed-deck")
		.first()
		.waitFor({ state: "visible", timeout });
	await page
		.waitForLoadState("networkidle", { timeout: 10_000 })
		.catch(() => {});
	await mkdir(screenshotDir, { recursive: true });
	const screenshot = join(screenshotDir, `work-interactions-${requestId}.png`);
	await page.screenshot({ path: screenshot, fullPage: true });
	const refusal = await page.request.post(
		new URL("/api/rpc/workInteractions/create", osUrl).href,
		{
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refusal.status() !== 403)
		throw new Error(
			`OS agent request write was not refused (HTTP ${refusal.status()}).`,
		);
	return {
		url: url.href,
		agentSessionId,
		gatewayExecutionId: executionId,
		screenshot,
		readOnly: true,
		writeRefused: true,
	};
}
