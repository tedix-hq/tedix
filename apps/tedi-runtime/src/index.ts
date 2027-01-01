import {
	env as workerEnv,
	waitUntil,
	WorkflowEntrypoint,
} from "cloudflare:workers";
import {
	installCoreChangeSink,
	relayCoreChanges,
} from "@tedix/db/core-store/work-change";
import type { ChatTurnParams } from "./chat-turn-input";
import type { ChatTurnWorkflow as ChatTurnImplementation } from "./chat-turn-workflow";

export { BillingReadCounter } from "./billing-read-counter";
export { InertRuntimeDO } from "./inert-runtime-do";
export { WorkspaceServiceProxy } from "@cloudflare/computer";
export {
	WorkspaceAppCapability,
	WorkspaceAppTail,
} from "./workspace-app-capability";
export {
	AgentTediDO,
	CodemodeRuntime,
	ConversationFacet,
	JudgeSessionFacet,
	SynthesisSessionFacet,
	TediComputerWorkspaceDO,
	VoiceCallDO,
	VoiceInputDO,
	WorkspaceAppHostDO,
} from "./runtime-objects";

export class ChatTurnWorkflow extends WorkflowEntrypoint<
	Cloudflare.Env,
	ChatTurnParams
> {
	override async run(...args: Parameters<ChatTurnImplementation["run"]>) {
		const { ChatTurnWorkflow } = await import("./chat-turn-workflow");
		return new ChatTurnWorkflow(this.ctx, this.env).run(...args);
	}
}

installCoreChangeSink((changes) =>
	relayCoreChanges(workerEnv.API_SERVICE, changes, waitUntil),
);

export { PrivateScanEntrypoint } from "./private-scan-entrypoint";

export default {
	async email(
		message: ForwardableEmailMessage,
		env: CloudflareEnv,
		ctx: ExecutionContext,
	): Promise<void> {
		const { workerIngress } = await import("./worker-ingress");
		return workerIngress.email(message, env, ctx);
	},
	async fetch(inbound: Request, env: Cloudflare.Env): Promise<Response> {
		const { pathname } = new URL(inbound.url);
		// authz: public — liveness and release SHA require no tenant or store access.
		if (pathname === "/" || pathname === "/health") {
			return Response.json({
				status: "ok",
				service: "tedi-runtime",
				deployedSha: String(env.GIT_SHA || "unknown"),
				timestamp: new Date().toISOString(),
			});
		}
		const { workerIngress } = await import("./worker-ingress");
		return workerIngress.fetch(inbound, env, pathname);
	},
};
