import type {
	LiveSavedFile,
	LiveSteps,
	LiveView,
} from "../collab/live-document";
import type { DocClientBridge } from "./doc-client-types";

export interface LiveTransport {
	join(
		offer: LiveSavedFile,
		at?: { epoch: string; version: number },
	): Promise<LiveView>;
	/** Whether the room took them, and the version it then had. */
	steps(
		input: LiveSteps & { epoch: string },
	): Promise<{ ok: boolean; version: number }>;
	/** Report a revision that was saved without the room. */
	saved(input: LiveSavedFile): Promise<unknown>;
	stamp(input: { revision: number; revisionId: string; seq: number }): void;
}

export function createDocLiveTransport(
	bridge: DocClientBridge,
	slot: string,
): LiveTransport & { leave(): void } {
	const call = <T>(action: string, input: object = {}) =>
		bridge.call<T>("outputs.live", { slot, action, ...input });
	return {
		join: (offer, at) => call("join", { offer, ...(at ? { at } : {}) }),
		steps: (input) => call("steps", input),
		saved: (input) => call("saved", input),
		stamp: (input) => void call("stamp", input).catch(() => undefined),
		leave: () => void call("leave").catch(() => undefined),
	};
}
