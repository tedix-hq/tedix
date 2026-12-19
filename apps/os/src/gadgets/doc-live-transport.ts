import type {
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
} from "@tedix/api-contract/utils/live-document-types";
import type { DocClientBridge } from "./doc-client-types";

export interface LiveTransport {
	join(offer: {
		revision: number;
		revisionId: string | null;
		nodes: LiveNode[];
	}): Promise<LiveDocumentView>;
	ops(ops: LiveOp[]): Promise<{ seq: number; results: LiveOpResult[] }>;
	stamp(input: { revision: number; revisionId: string; seq: number }): void;
}

export function createDocLiveTransport(
	bridge: DocClientBridge,
	slot: string,
): LiveTransport & { leave(): void } {
	const call = <T>(action: string, input: Record<string, unknown> = {}) =>
		bridge.call<T>("outputs.live", { slot, action, ...input });
	return {
		join: (offer) => call("join", { offer }),
		ops: (ops) => call("ops", { ops }),
		stamp: (input) => void call("stamp", input).catch(() => undefined),
		leave: () => void call("leave").catch(() => undefined),
	};
}
