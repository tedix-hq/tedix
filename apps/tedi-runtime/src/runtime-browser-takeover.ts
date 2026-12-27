import { coreQueryDb } from "@tedix/db/core-store/scope";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { traceBundleId } from "@tedix/context-core/harness-version";
import { getTediRuntimeApproval } from "@tedix/db/queries/tedi-runtime-bootstrap";
import { isBrowserInteractionTool } from "./browser-interaction-program";
import { browserLoginFromApproval } from "./browser-login-session";
import {
	BROWSER_TAKEOVER_GATE_KEY,
	type BrowserTakeoverGate,
	decideBrowserTakeoverGate,
} from "./browser-takeover-gate";
import { identityValue } from "./facet-turn-context";
import type { TediBrowserSession } from "./browser-session";
import {
	browserLogins,
	workspaceBrowserSession,
} from "./runtime-browser-session";
import {
	cloudBrowserStateKey,
	isWorkspaceCloudBrowserKey,
	type WorkspaceCloudBrowser,
} from "./workspace-cloud-browser-state";
import type { ActiveTurnBinding } from "./runtime-state";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";

/** Keep operator context useful without persisting auth codes or query secrets. */
function browserPageOrigin(value: string | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:"
			? url.origin
			: null;
	} catch {
		return null;
	}
}

interface WorkspaceTakeover {
	key: string;
	workspaceId: string;
	conversationId: string;
	session: TediBrowserSession;
}

export function browserTakeoverGateKey(workspaceBrowserKey?: string) {
	return workspaceBrowserKey
		? `${BROWSER_TAKEOVER_GATE_KEY}:${workspaceBrowserKey}`
		: BROWSER_TAKEOVER_GATE_KEY;
}

export const runtimeBrowserTakeover = {
	async requestBrowserTakeover(
		this: RuntimeToolAuthorityHost,
		input: {
			reason: "login" | "mfa" | "captcha" | "consent" | "operator_takeover";
			note: string;
			limit: number;
		},
		binding: ActiveTurnBinding | null,
		workspace?: WorkspaceTakeover,
	): Promise<unknown> {
		if (!binding && !workspace)
			throw new Error("browser_takeover_owner_missing");
		const shared = workspace && isWorkspaceCloudBrowserKey(workspace.key);
		if (workspace && input.reason !== "operator_takeover")
			throw new Error(
				"Use Home chat for sign-in and other steps that need the tedi to continue in the same browser.",
			);
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		if (!tediId || !orgId) throw new Error("Tedi identity is unavailable");
		if (!this.env.API_SERVICE)
			throw new Error("Approval service is unavailable");
		const gateKey = browserTakeoverGateKey(workspace?.key);
		const existingGate =
			await this.ctx.storage.get<BrowserTakeoverGate>(gateKey);
		const liveView = await (
			workspace?.session ?? this.getBrowserSession()
		).liveView();
		if (!liveView || liveView.targets.length === 0) {
			throw new Error(
				"No browser session with an open tab is active. Use browser_open before requesting operator takeover.",
			);
		}
		const now = Date.now();
		const payload = {
			kind: "browser_live_view_takeover",
			sessionKey: binding?.sessionKey ?? workspace?.key,
			...(workspace && {
				workspaceBrowserKey: workspace.key,
				...(shared && { personStartedBrowser: true }),
				workspaceId: workspace.workspaceId,
				conversationId: workspace.conversationId,
			}),
			reason: input.reason,
			note: input.note,
			sessionId: liveView.sessionId,
			mode: "tab",
			targets: liveView.targets.map((target) => ({
				targetId: target.targetId,
				...(!workspace && { url: target.url }),
				pageUrl: browserPageOrigin(target.pageUrl),
				title: null,
			})),
			urlExpiresAt: new Date(now + liveView.expiresInMs).toISOString(),
			...(binding?.conversationId
				? { conversationId: binding.conversationId }
				: {}),
			...(binding?.runId ? { runId: binding.runId } : {}),
			...(binding?.runId
				? { traceBundleId: traceBundleId(binding.runId) }
				: {}),
			...(binding?.workItemId ? { workItemId: binding.workItemId } : {}),
			budget: this.getBrowserBudgetStore().status(input.limit),
		};
		const approval = await callRpc<{
			expiresAt: string;
			id: string;
			status: string;
		}>(
			"tediApprovals/create",
			{
				tediId,
				orgId,
				actionType: "browser.live_view_takeover",
				description: `Human browser step required (${input.reason}): ${input.note}`,
				payload,
				...(existingGate?.sessionId === liveView.sessionId
					? { replacesApprovalRequestId: existingGate.approvalRequestId }
					: {}),
				ttlHours: 1,
			},
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(this.env.API_SERVICE),
				headers: {
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": orgId,
				},
			},
		);
		await this.ctx.storage.put<BrowserTakeoverGate>(gateKey, {
			approvalRequestId: approval.id,
			expiresAt: approval.expiresAt,
			sessionId: liveView.sessionId,
		});
		if (shared && workspace) {
			const key = cloudBrowserStateKey(workspace.key);
			const stored = await this.ctx.storage.get<WorkspaceCloudBrowser>(key);
			if (stored?.sessionId === liveView.sessionId) {
				await this.ctx.storage.put<WorkspaceCloudBrowser>(key, {
					...stored,
					revision: crypto.randomUUID(),
					owner: "person",
				});
			}
		}
		if (binding) {
			try {
				await binding.platform.recordRuntimeEvent({
					id: `${binding.runId}:browser-takeover:${approval.id}`,
					tediId,
					kind: "approval.requested",
					conversationId: binding.conversationId,
					runId: binding.runId,
					payload: {
						surface: "browser_live_view",
						approvalRequestId: approval.id,
						sessionId: liveView.sessionId,
						reason: input.reason,
						...(binding.workItemId ? { workItemId: binding.workItemId } : {}),
					},
					runtime: { backend: "cloudflare-agents" },
					createdAt: new Date(now).toISOString(),
				});
			} catch (error) {
				// The canonical API approval already exists. Evidence projection is
				// best-effort and must not invite a duplicate approval retry.
				console.warn("[browser-takeover] runtime event projection failed", {
					exception: exceptionTopology(error),
				});
			}
		}
		return {
			status: "approval_requested",
			approvalRequestId: approval.id,
			urlExpiresAt: payload.urlExpiresAt,
			targets: payload.targets.map(({ url: _liveViewUrl, ...tab }) => tab),
			budget: payload.budget,
			instruction: shared
				? "Tell the person to use the Browser tab. Keep the session open and wait for the person to hand it back."
				: workspace
					? "Tell the person to use the browser handoff panel in this chat. The browser stays with the operator until the handoff ends."
					: "Wait for the operator to complete the browser step and approve in Tedix OS, then call get_browser_takeover_status.",
		};
	},
	async browserTakeoverStatus(
		this: RuntimeToolAuthorityHost,
		approvalRequestId: string,
		limit: number,
		viewer?: "operator",
		workspaceKey?: string,
	) {
		await this.ensureIdentity();
		const tediId = identityValue(this.state.tediId);
		if (!tediId) throw new Error("Tedi identity is unavailable");
		const row = await getTediRuntimeApproval(
			coreQueryDb(this.env),
			approvalRequestId,
		);
		if (!row || row.tediId !== tediId) {
			throw new Error("Browser takeover approval was not found for this tedi");
		}
		let payload: {
			kind?: unknown;
			sessionId?: unknown;
			workspaceBrowserKey?: unknown;
		};
		try {
			payload = JSON.parse(row.payload) as typeof payload;
		} catch {
			throw new Error("Browser takeover approval payload is invalid");
		}
		if (payload.kind !== "browser_live_view_takeover") {
			throw new Error("Approval is not a browser takeover continuation");
		}
		const chatKey =
			typeof payload.workspaceBrowserKey === "string"
				? payload.workspaceBrowserKey
				: undefined;
		if (viewer !== "operator" && workspaceKey !== chatKey)
			throw new Error("Browser takeover belongs to another conversation.");
		const gateKey = browserTakeoverGateKey(chatKey);
		const gate = await this.ctx.storage.get<BrowserTakeoverGate>(gateKey);
		if (
			!gate ||
			gate.approvalRequestId !== approvalRequestId ||
			gate.sessionId !== payload.sessionId
		) {
			// This handoff's browser is already closed. The chat may have opened
			// another since, which this handoff must not touch.
			if (viewer === "operator" && chatKey)
				return { status: row.status, sameSession: false, targets: [] };
			throw new Error("Browser takeover continuation gate is unavailable");
		}
		const gateDecision = decideBrowserTakeoverGate({
			gate,
			row,
			tediId,
			orgId: identityValue(this.state.orgId),
		});
		if (chatKey && isWorkspaceCloudBrowserKey(chatKey)) {
			// The panel is the only route for a person-started browser's links.
			// A terminal approval ends the handoff, independently of browser lifetime.
			if (viewer === "operator")
				return {
					status: gateDecision.reason,
					sameSession: false,
					personStartedBrowser: true,
					targets: [],
				};
			const stored = await this.ctx.storage.get<WorkspaceCloudBrowser>(
				cloudBrowserStateKey(chatKey),
			);
			const current = workspaceBrowserSession(this, chatKey);
			const sameSession =
				stored?.sessionId === gate.sessionId &&
				stored.signature === current.signature &&
				(await current.currentSessionId()) === gate.sessionId;
			return {
				approvalRequestId,
				status: gateDecision.reason,
				sameSession,
				continuationReady:
					gateDecision.action === "allow" &&
					sameSession &&
					stored?.owner === "tedi",
				budget: this.getBrowserBudgetStore().status(limit),
			};
		}
		const session = chatKey
			? workspaceBrowserSession(this, chatKey)
			: this.getBrowserSession();
		if (
			gateDecision.action === "close" ||
			(chatKey && gateDecision.action === "allow")
		) {
			await session.close("takeover_closed");
			await this.ctx.storage.delete(gateKey);
			if (!chatKey) await browserLogins(this).forget("session_lost");
			if (viewer === "operator")
				return { status: gateDecision.reason, sameSession: false, targets: [] };
			return {
				approvalRequestId,
				status: gateDecision.reason,
				resolution: row.resolution,
				continuationReady: false,
				sameSession: false,
				closed: true,
				budget: this.getBrowserBudgetStore().status(limit),
			};
		}
		const liveView = await session.liveView();
		const sameSession =
			liveView !== undefined && liveView.sessionId === payload.sessionId;
		// The model sees origins only. Only the authenticated operator route
		// can receive a control URL while this exact gate is waiting.
		if (viewer === "operator") {
			if (!sameSession || !liveView || gateDecision.action !== "wait")
				return { status: row.status, sameSession, targets: [] };
			return {
				status: row.status,
				sameSession,
				targets: liveView.targets.map(({ targetId, url }) => ({
					targetId,
					url,
				})),
				urlExpiresAt: new Date(
					Math.min(
						Date.parse(gate.expiresAt),
						Date.now() + liveView.expiresInMs,
					),
				).toISOString(),
			};
		}
		return {
			approvalRequestId,
			status: row.status,
			resolution: row.resolution,
			continuationReady: gateDecision.action === "allow" && sameSession,
			sameSession,
			...(sameSession && liveView
				? {
						targets: liveView.targets.map((target) => ({
							targetId: target.targetId,
							pageUrl: browserPageOrigin(target.pageUrl),
							title: null,
						})),
						urlExpiresAt: new Date(
							Date.now() + liveView.expiresInMs,
						).toISOString(),
					}
				: {}),
			budget: this.getBrowserBudgetStore().status(limit),
		};
	},
	async enforceBrowserTakeoverGate(
		this: RuntimeToolAuthorityHost,
		toolName: string,
	): Promise<void> {
		if (toolName !== "browser_execute" && !isBrowserInteractionTool(toolName))
			return;
		const gate = await this.ctx.storage.get<BrowserTakeoverGate>(
			BROWSER_TAKEOVER_GATE_KEY,
		);
		const logins = browserLogins(this);
		if (!gate) return logins.ensure();
		const row = await getTediRuntimeApproval(
			coreQueryDb(this.env),
			gate.approvalRequestId,
		);
		const tediId = identityValue(this.state.tediId);
		const orgId = identityValue(this.state.orgId);
		const decision = decideBrowserTakeoverGate({ gate, row, tediId, orgId });
		if (decision.action !== "allow") {
			if (decision.action === "close") {
				await this.getBrowserSession().close("takeover_closed");
				await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
				await logins.forget("session_lost");
			}
			throw new Error(
				decision.action === "wait"
					? `Browser session is paused for approval ${gate.approvalRequestId}.`
					: `Browser takeover continuation closed (${decision.reason}).`,
			);
		}
		const liveView = await this.getBrowserSession().liveView();
		// `allow` already implies a row and an identity; the guard narrows them.
		if (!row || !tediId || !orgId || liveView?.sessionId !== gate.sessionId) {
			await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
			throw new Error(
				"Approved browser takeover cannot resume because the original Browser Run session is no longer available.",
			);
		}
		// The person's sign-in now lives in this session; later turns reuse
		// it until it expires or someone ends it.
		await logins.record(
			browserLoginFromApproval({
				approvalRequestId: gate.approvalRequestId,
				sessionId: gate.sessionId,
				tediId,
				orgId,
				row,
				pageUrls: liveView.targets.map((target) => target.pageUrl),
			}),
		);
		await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
	},
};
