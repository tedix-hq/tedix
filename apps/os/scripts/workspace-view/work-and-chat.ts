import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGENT_BROWSER_CHAT_PATH,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { HomeConversationWaitSchema } from "@tedix/api-contract/schemas/kernel-conversations";
import type { Page, Response, Route } from "playwright";
import * as z from "zod";
import { readBrowserSession } from "../../dev/test-email-sign-in";
import { plainWorkText } from "../../src/lib/work-detail";
import { fetchWithAgent } from "./agent-session";

export async function checkHome(
	page: Page,
	osUrl: string,
	conversationId: string,
	stop: boolean,
) {
	const url = new URL("/chat", osUrl);
	url.searchParams.set("conversation", conversationId);
	const timeout = 30_000;
	const rpcUrl = (procedure: string) =>
		new URL(`/api/rpc/kernelRuntime/${procedure}`, url).href;
	const waitForRpc = (procedure: string) =>
		page.waitForResponse(
			(response) => {
				const request = response.request();
				return (
					response.url() === rpcUrl(procedure) &&
					request.method() === "POST" &&
					request.postDataJSON()?.json?.conversationId === conversationId
				);
			},
			{ timeout },
		);
	const readWaits = async (navigate: () => Promise<Response | null>) => {
		const [response] = await Promise.all([
			waitForRpc("listConversationWaits"),
			navigate().then((result) => {
				if (!result?.ok() || page.url() !== url.href)
					throw new Error(
						"Could not open Home chat with the test browser session.",
					);
			}),
		]);
		if (!response.ok())
			throw new Error(`Home wait list refused (HTTP ${response.status()}).`);
		return z
			.object({
				json: z.object({ waits: z.array(HomeConversationWaitSchema) }),
			})
			.parse(await response.json()).json.waits;
	};

	const waits = await readWaits(() => page.goto(url.href, { timeout }));
	if (!waits.length)
		throw new Error("The Home conversation has no active trigger to capture.");
	const lines = page.locator('[data-slot="chat-wait-lines"]');
	const button = lines.getByRole("button", {
		name: "Stop waiting",
		exact: true,
	});
	await button.first().waitFor({ timeout });
	const screenshot = join(
		await mkdtemp(join(tmpdir(), "tedix-os-home-")),
		"home-wait.png",
	);
	await lines.screenshot({ path: screenshot, timeout });
	const proof = { url: url.href, conversationId, screenshot };
	if (!stop)
		return { ...proof, activeTriggerIds: waits.map((wait) => wait.id) };

	const [wait] = waits;
	if (!wait || waits.length !== 1)
		throw new Error(
			"Use a Home test conversation with exactly one active trigger for --stop.",
		);
	const stopUrl = rpcUrl("stopConversationWait");
	const subscriptionId = wait.id;
	// A refetch can replace the visible wait between the screenshot and click.
	const guardStop = (route: Route) => {
		const request = route.request();
		const input = request.method() === "POST" && request.postDataJSON()?.json;
		return input?.conversationId === conversationId &&
			input?.subscriptionId === subscriptionId
			? route.continue()
			: route.fulfill({ status: 409, body: "The active trigger changed." });
	};
	await page.route(stopUrl, guardStop);
	const [response] = await Promise.all([
		waitForRpc("stopConversationWait"),
		button.click({ timeout }),
	]).finally(() => page.unroute(stopUrl, guardStop));
	if (!response.ok())
		throw new Error(`Stop waiting refused (HTTP ${response.status()}).`);
	const { json } = z
		.object({ json: z.object({ stopped: z.boolean() }) })
		.parse(await response.json());
	if (!json.stopped)
		throw new Error(
			"Stop waiting did not confirm the original active trigger was stopped.",
		);
	const refreshed = await readWaits(() => page.reload({ timeout }));
	if (refreshed.some((wait) => wait.id === subscriptionId))
		throw new Error("The trigger is still active after Stop waiting.");
	return { ...proof, subscriptionId, triggerStatus: "off" };
}

export async function checkChat(
	page: Page,
	osUrl: string,
	authorization: string,
	checkWork: () => ReturnType<typeof checkWorkView>,
) {
	const chatUrl = new URL("/chat", osUrl);
	const apiUrl = new URL(AGENT_BROWSER_CHAT_PATH, osUrl);
	const statusPath = "/auth/session-broker/status";
	const timeout = 50_000;
	const receipt = (headers: Record<string, string>) =>
		z.uuid().parse(headers["x-tedix-gateway-execution-id"]);
	const auth = {
		headers: { Authorization: authorization },
		maxRedirects: 0,
		timeout,
	};
	await page.route(
		(url) =>
			url.origin === chatUrl.origin &&
			(url.href === chatUrl.href ||
				[apiUrl.pathname, statusPath].includes(url.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const method = request.method();
			const allowed =
				path === chatUrl.pathname
					? method === "GET" &&
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					: !request.isNavigationRequest() &&
						(path === statusPath
							? method === "GET"
							: ["GET", "POST", "DELETE"].includes(method));
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	const document = await page.goto(chatUrl.href, { timeout });
	if (!document?.ok())
		throw new Error(`Chat document refused (HTTP ${document?.status()}).`);
	const message = page.getByRole("textbox", { name: "Message Tedix" });
	await message.fill("Reply with only TEDIX BROWSER CHECK.", { timeout });
	const sentResponse = page.waitForResponse(
		(response) =>
			response.url() === apiUrl.href && response.request().method() === "POST",
		{ timeout },
	);
	await page
		.getByRole("button", { name: "Send", exact: true })
		.click({ timeout });
	const sent = await sentResponse;
	const { workspaceId, turnId } = AgentBrowserChatSendInputSchema.parse(
		sent.request().postDataJSON(),
	);
	const address = { workspaceId, turnId };
	let deleted = false;
	try {
		if (!sent.ok())
			throw new Error(`Chat send refused (HTTP ${sent.status()}).`);
		const turn = AgentBrowserChatTurnSchema.parse(await sent.json());
		if (turn.turnId !== turnId)
			throw new Error("Chat returned a different turn.");
		const replyUrl = new URL(apiUrl);
		replyUrl.search = new URLSearchParams(address).toString();
		const reply = page.getByTestId("agent-chat-reply");
		await reply.waitFor({ timeout });
		const read = await page.request.get(replyUrl.href, auth);
		if (!read.ok())
			throw new Error(`Chat read refused (HTTP ${read.status()}).`);
		const result = AgentBrowserChatReadResultSchema.parse(await read.json());
		if (
			result.turn?.status !== "finished" ||
			result.turn.conversationId !== turn.conversationId ||
			!result.turn.reply?.includes("TEDIX BROWSER CHECK") ||
			result.turn.reply !== (await reply.textContent())
		)
			throw new Error("The generated reply was not rendered in Chat.");
		const work = await checkWork();
		const deleteResponse = page.waitForResponse(
			(response) =>
				response.url() === apiUrl.href &&
				response.request().method() === "DELETE",
			{ timeout },
		);
		await page
			.getByRole("button", { name: "Delete chat", exact: true })
			.click({ timeout });
		const deletion = await deleteResponse;
		if (!deletion.ok())
			throw new Error(`Chat deletion refused (HTTP ${deletion.status()}).`);
		deleted = true;
		await page.getByText("Chat deleted", { exact: true }).waitFor({ timeout });
		const missing = await page.request.get(replyUrl.href, auth);
		const outsideGrant = new URL(apiUrl);
		outsideGrant.searchParams.set("workspaceId", crypto.randomUUID());
		const refused = await page.request.get(outsideGrant.href, auth);
		if (missing.status() !== 403 || refused.status() !== 403)
			throw new Error(
				`Expected refusal for deleted chat and ungranted workspace (HTTP ${missing.status()}, ${refused.status()}).`,
			);
		return {
			...work,
			chat: {
				url: chatUrl.href,
				workspaceId,
				conversationId: turn.conversationId,
				turnId,
				deleted,
				outsideGrantRefused: true,
				gatewayExecutionIds: {
					document: receipt(document.headers()),
					send: receipt(sent.headers()),
					reply: receipt(read.headers()),
					delete: receipt(deletion.headers()),
				},
			},
		};
	} finally {
		if (!deleted) {
			const cleanup = await page.request
				.delete(apiUrl.href, { ...auth, data: address })
				.catch(() => null);
			if (!cleanup?.ok())
				console.error(
					`Test chat cleanup unverified for turn ${turnId} (HTTP ${cleanup?.status() ?? "unknown"}).`,
				);
		}
	}
}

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
			[statusPath, listPath, detailPath].map((path) => [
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
