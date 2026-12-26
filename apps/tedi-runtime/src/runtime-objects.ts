import { DurableObject } from "cloudflare:workers";

type ObjectClass<T, Env> = new (ctx: DurableObjectState, env: Env) => T;

// Wrangler bundles each literal require() below as a synchronous module
// initializer. Workerd receives the original instance, including its Agent
// lifecycle handlers, RPC prototype and any inert receiver it returns.
function deferObject<T extends Rpc.DurableObjectBranded, Env>(
	load: () => ObjectClass<T, Env>,
): ObjectClass<T, Env> {
	class DeferredObject extends DurableObject<Env> {
		constructor(ctx: DurableObjectState, env: Env) {
			super(ctx, env);
			const RuntimeObject = load();
			return new RuntimeObject(ctx, env) as unknown as DeferredObject;
		}
	}
	return DeferredObject as unknown as ObjectClass<T, Env>;
}

export class AgentTediDO extends deferObject(
	() => (require("./do") as typeof import("./do")).AgentTediDO,
) {}

export class ConversationFacet extends deferObject(
	() =>
		(require("./conversation-facet") as typeof import("./conversation-facet"))
			.ConversationFacet,
) {}

export class JudgeSessionFacet extends deferObject(
	() =>
		(require("./judge-session-facet") as typeof import("./judge-session-facet"))
			.JudgeSessionFacet,
) {}

export class SynthesisSessionFacet extends deferObject(
	() =>
		(
			require("./synthesis-session-facet") as typeof import("./synthesis-session-facet")
		).SynthesisSessionFacet,
) {}

export class CodemodeRuntime extends deferObject(
	() =>
		(
			require("./durable-codemode-runtime") as typeof import("./durable-codemode-runtime")
		).TedixCodemodeRuntime,
) {}

export class TediComputerWorkspaceDO extends deferObject(
	() =>
		(
			require("./computer-workspace-do") as typeof import("./computer-workspace-do")
		).TediComputerWorkspaceDO,
) {}

export class WorkspaceAppHostDO extends deferObject(
	() =>
		(
			require("./workspace-app-host-do") as typeof import("./workspace-app-host-do")
		).WorkspaceAppHostDO,
) {}

export class VoiceCallDO extends deferObject(
	() =>
		(require("./voice-call-do") as typeof import("./voice-call-do"))
			.VoiceCallDO,
) {}

export class VoiceInputDO extends deferObject(
	() =>
		(require("./voice-input-do") as typeof import("./voice-input-do"))
			.VoiceInputDO,
) {}
