import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import {
	AGENT_BROWSER_CHAT_PATH,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import { chromium, type Page, type Response, type Route } from "playwright";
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
] as const;
const pageFailures = [
	"Computers unavailable",
	"Usage unavailable",
	"Shared limits unavailable",
	"Usage is unavailable",
	"Usage could not be loaded",
	"You don’t have access to usage",
];

async function checkSidebarPages(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	screenshotDir: string,
) {
	const statusPath = "/auth/session-broker/status";
	const origin = new URL(osUrl).origin;
	const documents = new Set(sidebarPages.map(({ path }) => path));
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
	const refusal = await page.request.post(
		new URL("/api/rpc/workItems/putResourcePool", osUrl).href,
		{
			headers: { Authorization: authorization },
			data: { json: {} },
			maxRedirects: 0,
			timeout,
		},
	);
	if (refusal.status() !== 403)
		throw new Error(
			`OS agent Limits write was not refused (HTTP ${refusal.status()}).`,
		);
	return { agentSessionId, pages, readOnly: true, writeRefused: true };
}

async function checkOsView() {
	const pagesCheck = process.argv[2] === "--computers";
	const chat = process.argv[2] === "--chat-and-work";
	const work = chat || process.argv[2] === "--work";
	const id = pagesCheck
		? ""
		: z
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
		if (pagesCheck) {
			const screenshotDir =
				process.argv[3] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`);
			console.log(
				JSON.stringify(
					await checkSidebarPages(
						page,
						osUrl,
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

await checkOsView();
