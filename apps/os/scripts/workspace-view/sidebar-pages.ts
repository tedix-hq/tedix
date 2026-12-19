import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { McpPaymentListPoliciesOutputSchema } from "@tedix/api-contract/schemas/mcp-payments";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";
import { checkPaymentBudget } from "./payment-budget";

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

export async function checkSidebarPages(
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
	const documents = new Set<string>(checks.map(({ path }) => path));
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
