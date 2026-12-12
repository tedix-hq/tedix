import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import { HomeConversationWaitSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import {
	McpPaymentListPoliciesOutputSchema,
	McpPaymentSetBudgetPolicyOutputSchema,
} from "@tedix/api-contract/schemas/mcp-payments";
import {
	AGENT_BROWSER_CHAT_PATH,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import { chromium, type Page, type Response, type Route } from "playwright";
import * as z from "zod";
import { resolveExternalAgentAuth } from "../../../packages/cli/src/external-agent-credentials";
import {
	callAgentBrowserGateway,
	type AgentBrowserGateway,
} from "../src/auth/agent-browser-gateway";
import { agentBillingLedgerPath } from "../src/auth/agent-browser-pages";
import { plainWorkText } from "../src/lib/work-detail";
import { McpProxyError } from "../src/widgets/proxy";
import {
	readBrowserSession,
	withTestEmailSession,
	type TestInbox,
} from "../dev/test-email-sign-in";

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

async function checkChat(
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

async function checkWorkView(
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

/**
 * The test account's mail arrives in a tedi mailbox. Read it with the agent's
 * own session; the address is matched in the gateway and never printed.
 */
function tediMailboxInbox(
	gateway: AgentBrowserGateway,
	authorization: string,
	email: string,
): TestInbox {
	const message = z.object({
		id: z.string(),
		textBody: z.string().nullish(),
		to: z.array(z.object({ email: z.string() })).nullish(),
	});
	const entries = z.array(z.object({ tediId: z.uuid(), message }));
	const read = async (tediIds: string[] | null) =>
		entries.parse(
			(
				await readGateway(
					gateway,
					authorization,
					`async () => {
						const email = ${JSON.stringify(email)};
						let ids = ${JSON.stringify(tediIds)};
						if (!ids) {
							const listed = await tedis.list_tedis({});
							ids = (listed.tedis ?? listed.data ?? listed).map((tedi) => tedi.id);
						}
						const inboxes = await Promise.all(ids.map((tediId) =>
							tedis.list_tedi_email_inbox({ tediId, limit: 10, status: "all" })
								.then((inbox) => inbox.threads.map((thread) => ({ tediId, message: thread.latestMessage })))
								.catch(() => [])));
						return inboxes.flat().filter(({ message }) =>
							message?.to?.length === 1 && message.to[0].email.toLowerCase() === email);
					}`,
				)
			).value,
		);
	const mail = new Map<string, z.infer<typeof message>>();
	let tediIds: string[] | null = null;
	return {
		email,
		async list() {
			const found = await read(tediIds);
			// After the first read, poll only the mailboxes that receive this mail.
			if (!tediIds && found.length)
				tediIds = [...new Set(found.map(({ tediId }) => tediId))];
			for (const entry of found) mail.set(entry.message.id, entry.message);
			return found.map(({ message }) => message.id);
		},
		async read(id) {
			const found = mail.get(id);
			if (!found) throw new Error("Sign-in email is no longer listed.");
			return { Text: found.textBody ?? "", HTML: "" };
		},
	};
}

/** Opens Work and one Work Item as the signed-in test account. */
async function checkSignedInWork(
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

async function checkInteractionView(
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

const billingLedgerReceipt = z.object({
	json: z.object({
		period: z.enum(["24h", "7d", "30d"]),
		pagination: z.object({ totalRows: z.number() }),
		rows: z.array(
			z.object({
				tediName: z.string(),
				sessionType: z.string(),
				source: z.string(),
				model: z.string(),
			}),
		),
	}),
});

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
	{
		path: "/usage",
		heading: "Usage",
		reads: [
			"/api/rpc/osWorkspaces/gadgets/workApps",
			"/api/rpc/billing/getAgentUsage",
		],
	},
	{
		// The document load reads one budget policy instead of a sidebar app.
		path: "/admin/payments",
		heading: "Agent payments",
		reads: [
			"/api/rpc/mcpPayments/listEvents",
			"/api/rpc/mcpPayments/spendSummary",
			"/api/rpc/mcpPayments/listPolicies",
		],
	},
] as const;
const pageFailures = [
	"Computers unavailable",
	"Usage unavailable",
	"Shared limits unavailable",
	"Usage is unavailable",
	"Usage could not be loaded",
	"You don’t have access to usage",
	"Payments are unavailable",
	"The payment ledger could not be read",
];

async function checkSidebarPages(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
	verifyPayments = false,
) {
	const statusPath = "/auth/session-broker/status";
	const origin = new URL(osUrl).origin;
	const checks = verifyPayments
		? sidebarPages.filter(({ path }) => path === "/admin/payments")
		: sidebarPages;
	const documents = new Set(checks.map(({ path }) => path));
	const reads = new Set<string>(checks.flatMap(({ reads }) => reads));
	if (verifyPayments) {
		reads.add("/api/rpc/mcpPayments/setVerificationBudget");
		reads.add("/api/rpc/mcpPayments/disableVerificationBudget");
	}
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
	let paymentAmount = "0.37";
	for (const { path, heading, reads: expected } of checks) {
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
			if (verifyPayments && read.endsWith("/listPolicies")) {
				const result = McpPaymentListPoliciesOutputSchema.parse(
					(await response.json()).json,
				);
				if (!result.verificationBudget)
					throw new Error(
						"This session has no access to the isolated Payments test budget.",
					);
				if (
					result.policies.some((policy) => policy.maxAmount === paymentAmount)
				)
					paymentAmount = "0.38";
			}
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
	if (!verifyPayments)
		return { agentSessionId, pages, readOnly: true, writeRefused: true };
	const verification = await checkPaymentBudget(
		page,
		origin,
		screenshotDir,
		timeout,
		paymentAmount,
	);
	return { agentSessionId, pages, ordinaryWritesRefused: true, verification };
}

async function checkPaymentBudget(
	page: Page,
	origin: string,
	dir: string,
	timeout: number,
	amount: string,
) {
	const listUrl = new URL("/api/rpc/mcpPayments/listPolicies", origin).href;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	const write = async (operation: string, submit: () => Promise<void>) => {
		const url = new URL(`/api/rpc/mcpPayments/${operation}`, origin).href;
		const [response] = await Promise.all([
			page.waitForResponse((response) => response.url() === url, { timeout }),
			submit(),
		]);
		if (!response.ok())
			throw new Error(
				`The Payments test budget change was refused (HTTP ${response.status()}).`,
			);
		const { policy } = McpPaymentSetBudgetPolicyOutputSchema.parse(
			(await response.json()).json,
		);
		return { policy, executionId: receipt(response) };
	};
	const change = async (
		enabled: boolean,
		mutate: () => ReturnType<typeof write>,
		id?: string,
	) => {
		const [refreshed, result] = await Promise.all([
			page.waitForResponse(
				async (response) => {
					if (response.url() !== listUrl || !response.ok()) return false;
					const result = McpPaymentListPoliciesOutputSchema.safeParse(
						(await response.json()).json,
					);
					return (
						result.success &&
						result.data.verificationBudget === true &&
						result.data.policies.some(
							(policy) =>
								(!id || policy.id === id) &&
								policy.enabled === enabled &&
								policy.maxAmount === amount,
						)
					);
				},
				{ timeout },
			),
			mutate(),
		]);
		const resultList = McpPaymentListPoliciesOutputSchema.parse(
			(await refreshed.json()).json,
		);
		if (
			result.policy.enabled !== enabled ||
			result.policy.maxAmount !== amount ||
			!resultList.policies.some((policy) => policy.id === result.policy.id)
		)
			throw new Error(
				"The changed Payments test budget did not appear in the refreshed list.",
			);
		const row = page.getByTestId("payment-budget-policy").filter({
			hasText: "verify-budget",
		});
		await row
			.getByText(enabled ? "Active" : "Disabled", { exact: true })
			.waitFor({ timeout });
		await row.getByText(`${amount} USDC`, { exact: true }).waitFor({ timeout });
		const screenshot = join(
			dir,
			`payment-budget-${enabled ? "active" : "disabled"}.png`,
		);
		await page.screenshot({ path: screenshot, fullPage: true });
		return { ...result, refreshedExecutionId: receipt(refreshed), screenshot };
	};
	await page
		.getByRole("button", { name: "Set budget", exact: true })
		.click({ timeout });
	await page
		.getByRole("textbox", { name: "Budget (USDC)", exact: true })
		.fill(amount, { timeout });
	const set = await change(true, () =>
		write("setVerificationBudget", () =>
			page
				.getByRole("button", { name: "Save budget", exact: true })
				.click({ timeout }),
		),
	);
	const disabled = await change(
		false,
		() =>
			write("disableVerificationBudget", () =>
				page
					.getByRole("button", {
						name: "Disable budget for verify-budget",
						exact: true,
					})
					.click({ timeout }),
			),
		set.policy.id,
	);
	return { set, disabled };
}

async function checkBilling(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
) {
	const url = new URL("/admin/billing", osUrl);
	const statusPath = "/auth/session-broker/status";
	const readPaths = [
		"/api/rpc/billing/getOverview",
		"/api/rpc/billing/getDailyUsage",
		agentBillingLedgerPath,
	];
	const timeout = 50_000;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	await page.route(
		(address) =>
			address.origin === url.origin &&
			!address.search &&
			[url.pathname, statusPath, ...readPaths].includes(address.pathname),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === url.pathname
					? request.isNavigationRequest() &&
						request.frame() === page.mainFrame() &&
						request.method() === "GET"
					: !request.isNavigationRequest() &&
						request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	await mkdir(screenshotDir, { recursive: true });
	const overview = page
		.waitForResponse(
			(response) => response.url() === new URL(readPaths[0]!, url).href,
			{ timeout },
		)
		.catch(() => null);
	const ledgerUrl = new URL(agentBillingLedgerPath, url).href;
	const ledgerRead = (period: string) =>
		page
			.waitForResponse(
				(response) =>
					response.url() === ledgerUrl &&
					response.request().method() === "POST" &&
					response.request().postDataJSON()?.json?.period === period,
				{ timeout },
			)
			.catch(() => null);
	// Recent calls loads its default period with the page.
	const firstLedger = ledgerRead("7d");
	const chart = page.getByRole("figure", {
		name: "Daily share of the monthly credit allowance by AI, tool runs and tools (UTC)",
	});
	const controls = page.getByRole("group", { name: "Usage window" });
	const windows = [];
	let documentExecutionId: string | undefined;
	for (const [window, label] of [
		["month", "This month"],
		["30d", "Last 30 days"],
		["7d", "Last 7 days"],
	] as const) {
		const pending = page
			.waitForResponse(
				(response) =>
					response.url() === new URL(readPaths[1]!, url).href &&
					response.request().method() === "POST" &&
					response.request().postDataJSON()?.json?.window === window,
				{ timeout },
			)
			.catch(() => null);
		const button = controls.getByRole("button", { name: label, exact: true });
		if (window === "month") {
			const document = await page.goto(url.href, { timeout });
			if (!document?.ok())
				throw new Error(
					`Billing document refused (HTTP ${document?.status()}).`,
				);
			documentExecutionId = receipt(document);
		} else {
			await button.click({ timeout });
		}
		const response = await pending;
		if (!response?.ok())
			throw new Error(
				`Billing window ${window} refused (HTTP ${response?.status()}).`,
			);
		const days = BillingDailyUsageSchema.parse((await response.json()).json);
		await chart.waitFor({ timeout });
		if (
			(await button.getAttribute("aria-pressed")) !== "true" ||
			(await chart.getByRole("listitem").count()) !== days.length ||
			!(await chart.locator("[data-series]").first().isVisible())
		)
			throw new Error(`Billing did not render the chart for ${window}.`);
		const screenshot = join(screenshotDir, `billing-${window}.png`);
		await page.screenshot({ path: screenshot, fullPage: true });
		windows.push({
			window,
			screenshot,
			days: days.length,
			executionId: receipt(response),
		});
	}
	const overviewResponse = await overview;
	if (!overviewResponse?.ok())
		throw new Error("Billing Overview did not load.");
	await page
		.getByRole("heading", { name: "Credit balance", exact: true })
		.waitFor({ timeout });
	const calls = page.locator('section[aria-label="Recent calls"]');
	const periodPicker = page.getByRole("combobox", { name: "Cost period" });
	const periods = [];
	for (const [period, label] of [
		["7d", "Last 7 days"],
		["24h", "Last 24 hours"],
		["30d", "Last 30 days"],
	] as const) {
		let pending = firstLedger;
		if (period !== "7d") {
			pending = ledgerRead(period);
			await periodPicker.click({ timeout });
			await page
				.getByRole("option", { name: label, exact: true })
				.click({ timeout });
		}
		const response = await pending;
		if (!response?.ok())
			throw new Error(
				`Recent calls for ${period} refused (HTTP ${response?.status()}).`,
			);
		const { json } = billingLedgerReceipt.parse(await response.json());
		if (json.period !== period)
			throw new Error(`Recent calls returned ${json.period} for ${period}.`);
		const expected = json.rows.map((row) => [
			row.sessionType === "unattributed" ? "Unattributed" : row.tediName,
			row.source,
			row.model,
		]);
		if (expected.length === 0)
			await calls
				.getByText("No calls in this period.", { exact: true })
				.waitFor({ timeout });
		else
			await page.waitForFunction(
				(expected) => {
					const rows = document.querySelectorAll(
						'section[aria-label="Recent calls"] tbody tr',
					);
					return (
						rows.length === expected.length &&
						expected.every((cells, i) =>
							cells.every(
								(cell, j) =>
									rows[i]!.children[j + 1]?.textContent?.trim() === cell,
							),
						)
					);
				},
				expected,
				{ timeout },
			);
		const screenshot = join(screenshotDir, `billing-calls-${period}.png`);
		await calls.screenshot({ path: screenshot });
		periods.push({
			period,
			screenshot,
			renderedRows: expected.length,
			totalRows: json.pagination.totalRows,
			executionId: receipt(response),
		});
	}
	if (!periods.some(({ renderedRows }) => renderedRows > 0))
		throw new Error("No ledger rows were available to verify Recent calls.");
	const refused = await page.request.post(
		new URL("/api/rpc/billing/setCreditCaps", url).href,
		{
			headers: { Authorization: authorization },
			data: { json: { tediCaps: "invalid" } },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refused.status() !== 403)
		throw new Error(
			`Billing write was not refused (HTTP ${refused.status()}).`,
		);
	return {
		url: url.href,
		agentSessionId,
		documentExecutionId,
		overviewExecutionId: receipt(overviewResponse),
		windows,
		periods,
		writeRefused: true,
	};
}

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
async function checkWorkspaceTimeline(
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

const baselineEvidence = z.object({
	data: z.array(
		z.object({
			id: z.uuid(),
			claimKey: z.string(),
			label: z.string().nullable().optional(),
			attemptId: z.uuid().nullable(),
			submittedAt: z.string(),
		}),
	),
});
const baselinePreview = z.object({
	status: z.string(),
	reason: z.string().optional(),
	digest: z.string().optional(),
	imageDataUrl: z
		.string()
		.regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/)
		.optional(),
});
const resultPage = z.object({
	handle: z.uuid(),
	complete: z.boolean(),
	value: z.unknown().optional(),
	text: z.string().optional(),
	nextOffset: z.number().int().positive().optional(),
});

/**
 * Runs one gateway read under the agent's own credential and returns its whole
 * result, following the result handle a large value (an image) comes back as.
 */
async function readGateway(
	gateway: AgentBrowserGateway,
	authorization: string,
	code: string,
) {
	const call = async (source: string) => {
		for (let tries = 0; ; tries++) {
			try {
				const raw = (await callAgentBrowserGateway(
					gateway,
					authorization,
					source,
				)) as {
					isError?: boolean;
					structuredContent?: { executionId?: string; result?: unknown };
				};
				if (raw.isError || !raw.structuredContent)
					throw new Error(
						`Gateway read refused: ${JSON.stringify(raw).slice(0, 500)}`,
					);
				return raw.structuredContent;
			} catch (error) {
				// A spent session budget answers 429; wait it out like the CLI does.
				// The gateway answers 503 briefly while its tool index refreshes.
				const status = error instanceof McpProxyError ? error.status : 0;
				if (![429, 503].includes(status) || tries >= 4) throw error;
				await new Promise((done) =>
					setTimeout(done, status === 429 ? 30_000 : 5_000),
				);
			}
		}
	};
	const first = await call(code);
	const executionId = z.uuid().parse(first.executionId);
	const handle = z
		.object({ __tedix_result_handle: z.literal(true), handle: z.uuid() })
		.safeParse(first.result);
	if (!handle.success) return { executionId, value: first.result };
	let text = "";
	let offset = 0;
	for (let pages = 0; pages < 200; pages++) {
		const args = JSON.stringify({
			handle: handle.data.handle,
			offset,
			limit: 200_000,
		});
		const page = resultPage.parse(
			(await call(`async () => await discover.read_result(${args})`)).result,
		);
		if (offset === 0 && page.complete && page.value !== undefined)
			return { executionId, value: page.value };
		text += page.text ?? "";
		if (page.complete) return { executionId, value: JSON.parse(text) };
		if (!page.nextOffset || page.nextOffset <= offset) break;
		offset = page.nextOffset;
	}
	throw new Error("The gateway result did not finish within 200 pages.");
}

/**
 * Saves the before-screenshots recorded on a Work Item (claim key ui_baseline,
 * or a label starting with "Before") so a Check can compare live pages with them.
 */
async function saveBaselines(
	gateway: AgentBrowserGateway,
	authorization: string,
	agentSessionId: string,
	workItemId: string,
	dir: string,
) {
	const listed = await readGateway(
		gateway,
		authorization,
		`async () => await work.list_work_evidence(${JSON.stringify({ id: workItemId, limit: 100 })})`,
	);
	const rows = baselineEvidence
		.parse(listed.value)
		.data.filter(
			(row) =>
				row.claimKey === "ui_baseline" || /^before\b/i.test(row.label ?? ""),
		);
	await mkdir(dir, { recursive: true });
	const baselines = [];
	for (const row of rows) {
		const read = await readGateway(
			gateway,
			authorization,
			`async () => { const p = await work.preview_evidence(${JSON.stringify({ id: workItemId, evidenceId: row.id })}); return { status: p.status, reason: p.reason, digest: p.digest, imageDataUrl: p.imageDataUrl }; }`,
		);
		const preview = baselinePreview.parse(read.value);
		const image = preview.imageDataUrl?.match(
			/^data:image\/(\w+);base64,(.+)$/,
		);
		if (preview.status !== "available" || !image) {
			baselines.push({
				evidenceId: row.id,
				label: row.label ?? null,
				unavailable: preview.reason ?? preview.status,
			});
			continue;
		}
		const bytes = Buffer.from(image[2]!, "base64");
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (digest !== preview.digest)
			throw new Error(`Baseline ${row.id} does not match its recorded digest.`);
		const name = (row.label ?? row.claimKey)
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 60);
		const file = join(
			dir,
			`${row.id.slice(0, 8)}-${name || "baseline"}.${image[1] === "jpeg" ? "jpg" : image[1]}`,
		);
		await writeFile(file, bytes);
		baselines.push({
			evidenceId: row.id,
			label: row.label ?? null,
			attemptId: row.attemptId,
			submittedAt: row.submittedAt,
			file,
			digest,
			gatewayExecutionId: read.executionId,
		});
	}
	return {
		workItemId,
		agentSessionId,
		listExecutionId: listed.executionId,
		baselines,
	};
}

async function checkAppBindings(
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
async function checkAppConfigVersions(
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

/**
 * Settings > Connected agents for a verification fixture: Active, Suspend,
 * Suspended, Reactivate, Active, with a screenshot and gateway receipt for
 * each step. The OS sends the page's list and status change to the
 * verification-fixture tools, so real agents are never listed or changed.
 */
async function checkConnectedAgents(
	page: Page,
	osUrl: string,
	principalId: string,
	authorization: string,
	agentSessionId: string,
	organizationId: string,
	screenshotDir: string,
) {
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	const settings = "/account/settings/connected-agents";
	const status = "/auth/session-broker/status";
	const listPath = "/api/rpc/externalAgentIdentity/listPrincipalStatusPage";
	const changePath = "/api/rpc/externalAgentIdentity/setPrincipalStatus";
	const receipts = new Map<string, string[]>();
	page.on("response", (response) => {
		const url = new URL(response.url());
		const execution = z
			.uuid()
			.safeParse(response.headers()["x-tedix-gateway-execution-id"]);
		if (!response.ok() || url.origin !== origin || !execution.success) return;
		receipts.set(url.pathname, [
			...(receipts.get(url.pathname) ?? []),
			execution.data,
		]);
	});
	await page.route(
		(url) =>
			url.origin === origin &&
			!url.search &&
			[settings, status, listPath, changePath].includes(url.pathname),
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

	const principal = z.object({
		id: z.uuid(),
		key: z.string(),
		displayName: z.string(),
		status: z.enum(["active", "suspended", "retired"]),
	});
	const listed = z.object({ json: z.object({ items: z.array(principal) }) });
	const changed = z.object({ json: principal });
	const fixtureIn = async (response: Response) => {
		if (!response.ok())
			throw new Error(`Agent list refused (HTTP ${response.status()}).`);
		const rows = listed.parse(await response.json()).json.items;
		const fixture = rows.find((row) => row.id === principalId);
		if (!fixture)
			throw new Error(
				`Principal ${principalId} is not a verification fixture of this organization.`,
			);
		return { fixture, listedIds: rows.map((row) => row.id) };
	};
	const waitForList = () =>
		page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === listPath &&
				response.request().method() === "POST",
			{ timeout },
		);

	await mkdir(screenshotDir, { recursive: true });
	const screenshots: Record<string, string> = {};
	const snap = async (name: string) => {
		const path = join(screenshotDir, `connected-agents-${name}.png`);
		await page.screenshot({ path, fullPage: true });
		screenshots[name] = path;
	};
	const section = page.getByRole("region", { name: "Agent status" });
	const button = (label: string, name: string) =>
		section.getByRole("button", { name: `${label} ${name}`, exact: true });
	const change = async (
		label: "Suspend" | "Reactivate",
		name: string,
		expected: "active" | "suspended",
		step: string,
	) => {
		await button(label, name).click({ timeout });
		const dialog = page.getByRole("alertdialog");
		await dialog.waitFor({ timeout });
		await snap(`${step}-confirm`);
		const answered = page.waitForResponse(
			(response) => new URL(response.url()).pathname === changePath,
			{ timeout },
		);
		const refreshed = waitForList();
		await dialog.getByRole("button", { name: label, exact: true }).click();
		const response = await answered;
		if (!response.ok())
			throw new Error(
				`${label} refused (HTTP ${response.status()}): ${await response.text()}`,
			);
		const result = changed.parse(await response.json()).json;
		const { fixture } = await fixtureIn(await refreshed);
		if (result.status !== expected || fixture.status !== expected)
			throw new Error(`${label} did not leave the agent ${expected}.`);
		await button(
			expected === "active" ? "Suspend" : "Reactivate",
			name,
		).waitFor({ timeout });
		await section
			.getByText(expected === "active" ? "Active" : "Suspended", {
				exact: true,
			})
			.first()
			.waitFor({ timeout });
		await snap(`${step}-${expected}`);
		return result;
	};

	const firstList = waitForList();
	const document = await page.goto(new URL(settings, osUrl).href, { timeout });
	if (!document?.ok())
		throw new Error(`Connected agents refused (HTTP ${document?.status()}).`);
	const { fixture: start, listedIds } = await fixtureIn(await firstList);
	if (start.status === "retired")
		throw new Error("The verification fixture is retired; use another one.");
	await button(
		start.status === "active" ? "Suspend" : "Reactivate",
		start.displayName,
	).waitFor({ timeout });
	// A run that stopped midway can leave the fixture suspended.
	const recovered =
		start.status === "suspended"
			? await change("Reactivate", start.displayName, "active", "0")
			: null;
	await snap("1-active");
	await change("Suspend", start.displayName, "suspended", "2");
	await change("Reactivate", start.displayName, "active", "3");

	// The same page credential cannot retire the fixture or touch any other agent.
	const refused = async (input: Record<string, string>) =>
		(
			await page.request.post(new URL(changePath, osUrl).href, {
				headers: { Authorization: authorization },
				data: { json: { organizationId, ...input } },
				maxRedirects: 0,
				timeout,
			})
		).status();
	const retire = await refused({ principalId, status: "retired" });
	const other = await refused({
		principalId: crypto.randomUUID(),
		status: "suspended",
	});
	if (retire < 400 || other < 400)
		throw new Error(
			`Expected refusal to retire the fixture and to suspend another agent (HTTP ${retire}, ${other}).`,
		);

	for (const path of [settings, listPath, changePath])
		if (!receipts.has(path))
			throw new Error(`Missing gateway receipt for ${path}.`);
	return {
		agentSessionId,
		organizationId,
		principalId,
		principalKey: start.key,
		listedPrincipalIds: listedIds,
		startStatus: start.status,
		recoveredFromSuspended: recovered !== null,
		activeSuspendedActive: true,
		refused: { retire, otherPrincipal: other },
		screenshots,
		gatewayExecutionIds: Object.fromEntries(receipts),
	};
}

async function checkOsView() {
	// --sign-in comes first and keeps the other arguments where they were.
	const signIn = process.argv[2] === "--sign-in";
	if (signIn) process.argv.splice(2, 1);
	const pagesCheck = process.argv[2] === "--computers";
	const verifyPayments = process.argv[2] === "--payments-budget";
	const billing = process.argv[2] === "--billing";
	const appBindings = process.argv[2] === "--app-bindings";
	const configVersions = process.argv[2] === "--app-config-versions";
	const timeline = process.argv[2] === "--workspace-timeline";
	const baselines = process.argv[2] === "--baselines";
	const home = process.argv[2] === "--home";
	const homeArgs = process.argv.slice(4);
	if (
		home &&
		!(
			homeArgs.length === 0 ||
			(homeArgs.length === 1 && homeArgs[0] === "--stop")
		)
	)
		throw new Error(
			"Usage: check-workspace-view.ts --home <conversation-id> [--stop]",
		);
	const storageState = home
		? process.env.TEDIX_HOME_CHECK_STORAGE_STATE
		: undefined;
	if (home && !storageState)
		throw new Error(
			"Set TEDIX_HOME_CHECK_STORAGE_STATE to the Playwright state for an authorized Home test seat.",
		);
	const chat = process.argv[2] === "--chat-and-work";
	const work = chat || process.argv[2] === "--work";
	const interaction = process.argv[2] === "--interaction";
	const connectedAgents = process.argv[2] === "--connected-agents";
	const id =
		pagesCheck || billing || verifyPayments
			? ""
			: z
					.uuid()
					.parse(
						process.argv[
							work ||
							home ||
							baselines ||
							interaction ||
							timeline ||
							appBindings ||
							configVersions ||
							connectedAgents
								? 3
								: 2
						],
					)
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
	if (
		verifyPayments &&
		z.uuid().parse(process.argv[3]) !== claims.organizationId
	)
		throw new Error(
			"The runner session must belong to the specified Payments test organization.",
		);
	if (signIn) {
		if (!work || chat)
			throw new Error(
				"Usage: check-workspace-view.ts --sign-in --work <work-item-id> [screenshot-dir]",
			);
		const email = process.env.TEDIX_TEST_SIGNIN_EMAIL?.trim().toLowerCase();
		if (!email)
			throw new Error(
				"Set TEDIX_TEST_SIGNIN_EMAIL to the designated test account's address.",
			);
		const gateway: AgentBrowserGateway = {
			service: { fetch: (request) => fetch(request) },
			tenantSlug: slug!,
			organizationId: z.string().parse(claims.organizationId),
		};
		// Sign-in lives on the shared OS host, e.g. os.tedix.dev for tedix.os.tedix.dev.
		const login = new URL(
			"/login",
			`https://${new URL(osUrl).host.replace(/^[^.]+\./, "")}`,
		);
		const proof = await withTestEmailSession(
			tediMailboxInbox(gateway, authorization, email),
			login,
			(page) =>
				checkSignedInWork(
					page,
					osUrl,
					id,
					process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
				),
			// Opening the Work Item signed out leads to the normal /login page.
			new URL(`/work/items/${id}`, osUrl),
		);
		console.log(JSON.stringify({ ...proof, agentSessionId }));
		return;
	}
	if (baselines) {
		const gateway: AgentBrowserGateway = {
			service: { fetch: (request) => fetch(request) },
			tenantSlug: slug!,
			organizationId: z.string().parse(claims.organizationId),
		};
		const dir =
			process.argv[4] ?? join(tmpdir(), `tedix-os-baselines-${Date.now()}`);
		console.log(
			JSON.stringify(
				await saveBaselines(gateway, authorization, agentSessionId, id, dir),
			),
		);
		return;
	}
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext({
			serviceWorkers: "block",
			storageState,
		});
		const page = await context.newPage();
		if (home) {
			console.log(
				JSON.stringify({
					...(await checkHome(page, osUrl, id, homeArgs[0] === "--stop")),
					agentSessionId,
				}),
			);
			return;
		}
		if (appBindings) {
			console.log(
				JSON.stringify(
					await checkAppBindings(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
					),
				),
			);
			return;
		}
		if (connectedAgents) {
			console.log(
				JSON.stringify(
					await checkConnectedAgents(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						z.uuid().parse(claims.organizationId),
						process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
					),
				),
			);
			return;
		}
		if (configVersions) {
			const at = process.argv.indexOf("--approval-minutes", 4);
			const minutes = at > 0 ? Number(process.argv[at + 1]) : 20;
			const screenshotDir =
				process.argv[4] && !process.argv[4].startsWith("--")
					? process.argv[4]
					: join(tmpdir(), `tedix-os-check-${Date.now()}`);
			console.log(
				JSON.stringify(
					await checkAppConfigVersions(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						screenshotDir,
						(Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000,
					),
				),
			);
			return;
		}
		if (pagesCheck || billing || verifyPayments) {
			const screenshotDir =
				process.argv[verifyPayments ? 4 : 3] ??
				join(tmpdir(), `tedix-os-check-${Date.now()}`);
			const check = billing ? checkBilling : checkSidebarPages;
			console.log(
				JSON.stringify(
					await check(
						page,
						osUrl,
						authorization,
						agentSessionId,
						screenshotDir,
						verifyPayments,
					),
				),
			);
			return;
		}
		if (timeline) {
			const flag = (name: string) => {
				const at = process.argv.indexOf(name, 4);
				return at > 0 ? process.argv[at + 1] : undefined;
			};
			const optionalId = (name: string) => {
				const value = flag(name);
				return value === undefined
					? undefined
					: z.uuid().parse(value).toLowerCase();
			};
			console.log(
				JSON.stringify(
					await checkWorkspaceTimeline(
						page,
						osUrl,
						authorization,
						agentSessionId,
						{
							workspaceId: id,
							projectId: optionalId("--project"),
							workItemId: optionalId("--item"),
							screenshotDir:
								flag("--out") ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
						},
					),
				),
			);
			return;
		}
		if (interaction) {
			const screenshotDir =
				process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`);
			console.log(
				JSON.stringify(
					await checkInteractionView(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						screenshotDir,
					),
				),
			);
			return;
		}
		if (work) {
			const readWork = async () =>
				checkWorkView(
					chat ? await context.newPage() : page,
					osUrl,
					id,
					authorization,
					agentSessionId,
				);
			const proof = chat
				? await checkChat(page, osUrl, authorization, readWork)
				: await readWork();
			console.log(JSON.stringify(proof));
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

if (import.meta.main) await checkOsView();
