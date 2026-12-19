import { withDynamicWorkerLoaderDiagnostics } from "@tedix/tedi-codemode-core/model-authored-code-loader";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	browserLoginRuntimeEvent,
	browserLoginSessions,
} from "./browser-login-session";
import {
	browserSessionRuntimeEvent,
	browserSessionSignature,
	createTediBrowserSession,
	type TediBrowserSession,
} from "./browser-session";
import { BROWSER_TAKEOVER_GATE_KEY } from "./browser-takeover-gate";
import { identityValue } from "./facet-turn-context";
import type { RuntimeToolAuthorityHost } from "./runtime-tool-authority";

/** The tedi's recorded human login, scoped to this Durable Object. */
export function browserLogins(host: RuntimeToolAuthorityHost) {
	return browserLoginSessions({
		storage: host.ctx.storage,
		owner: () => ({
			tediId: identityValue(host.state.tediId),
			orgId: identityValue(host.state.orgId),
		}),
		currentSessionId: () => host.getBrowserSession().currentSessionId(),
		closeBrowser: (reason) => host.getBrowserSession().close(reason),
		emit: async (event) => {
			try {
				const turn = await host.resolveTurnTelemetry({
					warnLabel: "browser-login",
				});
				if (turn)
					await host.eventOutbox.publish(browserLoginRuntimeEvent(event, turn));
			} catch (error) {
				console.warn("[browser-login] runtime event failed", {
					exception: exceptionTopology(error),
				});
			}
		},
	});
}

export const runtimeBrowserSession = {
	browserHostnamePolicies(this: RuntimeToolAuthorityHost) {
		return [
			this.state.organizationBrowserEgress,
			this.state.toolPolicy?.browserEgress,
		];
	},
	getBrowserSession(this: RuntimeToolAuthorityHost): TediBrowserSession {
		const policy = this.state.toolPolicy?.browserSession;
		const hostnamePolicies = this.browserHostnamePolicies();
		if (
			this.browserSession?.signature ===
			browserSessionSignature(policy, hostnamePolicies)
		) {
			return this.browserSession;
		}
		const loader = this.env.LOADER;
		this.browserSession = createTediBrowserSession({
			ctx: this.ctx,
			browser: this.env.BROWSER,
			namedBrowser: this.tediBrowser,
			loader: loader
				? withDynamicWorkerLoaderDiagnostics(loader, {
						surface: "tedi_browser_code",
						reason: "tedi_browser_authored_invocation",
					})
				: loader,
			policy,
			hostnamePolicies,
			onWindow: (event) => {
				const store = this.getBrowserBudgetStore();
				if (event.kind === "closed") {
					store.endPersistentWindow(event.sessionId, new Date(event.endedAt));
				} else {
					store.observePersistentWindow(
						{
							sessionId: event.sessionId,
							startedAt: event.startedAt,
							keepAliveMs: event.keepAliveMs,
						},
						new Date(event.lastSeenAt),
					);
				}
			},
			onLifecycle: async (event) => {
				const turn = await this.resolveTurnTelemetry({
					warnLabel: "browser-session",
				});
				if (turn) {
					await this.eventOutbox.publish(
						browserSessionRuntimeEvent(event, turn),
					);
				}
			},
		});
		return this.browserSession;
	},
	/** Operator read or end of the tedi's recorded human login. */
	async browserLoginSession(
		this: RuntimeToolAuthorityHost,
		action: "status" | "end",
	): Promise<unknown> {
		await this.ensureIdentity();
		const logins = browserLogins(this);
		if (action === "end") {
			await this.ctx.storage.delete(BROWSER_TAKEOVER_GATE_KEY);
			return logins.end();
		}
		return { login: await logins.status() };
	},
};
