import { tool, type ToolSet } from "ai";
import * as z from "zod";
import {
	browserResultTools,
	retainBrowserResult,
	type BrowserResultFiles,
} from "./browser-results";
import {
	browserSessionTools,
	type TediBrowserSession,
} from "./browser-session";
import {
	governBrowserTools,
	type BrowserToolGates,
} from "./browser-tool-gates";

interface BrowserToolDependencies {
	resultFiles: BrowserResultFiles;
	workspaceHandoff: boolean | "shared";
	session: TediBrowserSession;
	getSession(): TediBrowserSession;
	getSessionPolicy: Parameters<typeof browserSessionTools>[1];
	onClosed(): Promise<void>;
	login(): Promise<unknown>;
	gates: Omit<BrowserToolGates, "retain">;
	budgetStatus(): unknown;
	requestTakeover(input: {
		reason: "login" | "mfa" | "captcha" | "consent" | "operator_takeover";
		note: string;
	}): Promise<unknown>;
	takeoverStatus(approvalRequestId: string): Promise<unknown>;
}

export function createBrowserTools(deps: BrowserToolDependencies): ToolSet {
	const governed: ToolSet = {
		...browserResultTools(deps.resultFiles),
		...browserSessionTools(
			deps.getSession,
			deps.getSessionPolicy,
			deps.onClosed,
			deps.login,
		),
		...governBrowserTools(deps.session.tools, {
			...deps.gates,
			retain: (result) => retainBrowserResult(result, deps.resultFiles),
		}),
	};
	governed.browser_budget_status = tool({
		description:
			"Read today's governed Cloudflare Browser Run usage and remaining per-tedi daily calls. Does not consume budget.",
		inputSchema: z.object({}),
		execute: async () => deps.budgetStatus(),
	});
	governed.request_browser_takeover = tool({
		description:
			deps.workspaceHandoff === "shared"
				? "Hand the current browser to the person in the Browser tab. Use reason operator_takeover. Continue after the person hands control back, using the same browser."
				: deps.workspaceHandoff
					? "Hand the open browser tab to the person through this chat's browser handoff panel. Open the page with browser_open first and use reason operator_takeover. The session ends after handoff. Does not consume browser budget."
					: "Request human control of the current browser session for login, MFA, CAPTCHA, consent, or another operator-only step. Open the page with browser_open first. This creates a Tedix OS approval with a short-lived interactive Live View. After the operator approves, call get_browser_takeover_status and continue in the same tab. Does not consume browser budget.",
		inputSchema: z.object({
			reason: deps.workspaceHandoff
				? z.literal("operator_takeover")
				: z.enum(["login", "mfa", "captcha", "consent", "operator_takeover"]),
			note: z.string().min(1).max(500),
		}),
		execute: async (input) => deps.requestTakeover(input),
	});
	governed.get_browser_takeover_status = tool({
		description:
			deps.workspaceHandoff === "shared"
				? "Check whether the person handed control back. Continue in the same browser only when continuationReady is true."
				: deps.workspaceHandoff
					? "Check whether the browser handoff is waiting or has ended."
					: "Read a Browser Live View approval status. Continue browser interaction only after status is approved. Rejection, cancellation, or expiry closes the continuation. Returns the shared session's tab origins while it still exists. Does not consume browser budget.",
		inputSchema: z.object({ approvalRequestId: z.uuid() }),
		execute: async ({ approvalRequestId }) =>
			deps.takeoverStatus(approvalRequestId),
	});
	return governed;
}
