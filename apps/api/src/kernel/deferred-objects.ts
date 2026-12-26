/**
 * The Agent-based Durable Object classes, as the Worker exports them. Their
 * SDKs are most of what a new isolate would evaluate at start, and few requests
 * need them, so each class loads with its first object.
 */
import { DurableObject } from "cloudflare:workers";
import type { KernelDOv4 as Kernel } from "./kernel-do";
import type { KernelVoiceDO as KernelVoice } from "./kernel-voice-do";
import type { KernelVoiceInputDO as KernelVoiceInput } from "./kernel-voice-input-do";

type ObjectClass<T> = new (ctx: DurableObjectState, env: CloudflareEnv) => T;

/**
 * The bundler turns each literal `require()` below into a synchronous module
 * initializer. The runtime receives the original instance, so its lifecycle
 * handlers, RPC methods and static options are the real class's own.
 */
function deferObject<T extends Rpc.DurableObjectBranded>(
	load: () => ObjectClass<T>,
): ObjectClass<T> {
	class DeferredObject extends DurableObject<CloudflareEnv> {
		constructor(ctx: DurableObjectState, env: CloudflareEnv) {
			super(ctx, env);
			const LoadedObject = load();
			return new LoadedObject(ctx, env) as unknown as DeferredObject;
		}
	}
	return DeferredObject as unknown as ObjectClass<T>;
}

export class KernelDOv4 extends deferObject<Kernel>(
	() => (require("./kernel-do") as typeof import("./kernel-do")).KernelDOv4,
) {}

export class KernelVoiceDO extends deferObject<KernelVoice>(
	() =>
		(require("./kernel-voice-do") as typeof import("./kernel-voice-do"))
			.KernelVoiceDO,
) {}

export class KernelVoiceInputDO extends deferObject<KernelVoiceInput>(
	() =>
		(
			require("./kernel-voice-input-do") as typeof import("./kernel-voice-input-do")
		).KernelVoiceInputDO,
) {}
