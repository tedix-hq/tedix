import type {
	CollabLiveClientFrame,
	CollabLiveServerFrame,
} from "@/collab/protocol";

/**
 * Live document editing travels over the workspace room connection every
 * open workspace tab already holds (`useWorkspacePresence`). That connection
 * registers itself here; an open document editor sends its edits
 * through it and hears about other people's.
 */
export type OutputLiveRequest =
	| Omit<Extract<CollabLiveClientFrame, { t: "live.join" }>, "id">
	| Omit<Extract<CollabLiveClientFrame, { t: "live.steps" }>, "id">
	| Omit<Extract<CollabLiveClientFrame, { t: "live.saved" }>, "id">;
export type OutputLiveReply = Extract<
	CollabLiveServerFrame,
	{ t: "live.state" } | { t: "live.result" }
>;
export type OutputLiveNotice =
	| Exclude<CollabLiveServerFrame, OutputLiveReply>
	| { t: "live.connection"; outputId?: undefined; connected: boolean }
	/** An app of this workspace changed its own state. */
	| { t: "app"; outputId?: undefined; appId: string }
	/** Someone commented on a file, or answered or resolved a comment. */
	| { t: "comments"; outputId: string };

export interface OutputLiveChannel {
	readonly connected: boolean;
	request(frame: OutputLiveRequest): Promise<OutputLiveReply>;
	send(
		frame: Extract<CollabLiveClientFrame, { t: "live.stamp" | "live.leave" }>,
	): boolean;
}

type Listener = (notice: OutputLiveNotice) => void;
const channels = new Map<string, OutputLiveChannel>();
const listeners = new Map<string, Set<Listener>>();

export function registerOutputLiveChannel(
	workspaceId: string,
	channel: OutputLiveChannel,
): () => void {
	channels.set(workspaceId, channel);
	return () => {
		if (channels.get(workspaceId) !== channel) return;
		channels.delete(workspaceId);
		publishOutputLive(workspaceId, { t: "live.connection", connected: false });
	};
}

export function outputLiveChannel(
	workspaceId: string,
): OutputLiveChannel | undefined {
	return channels.get(workspaceId);
}

export function subscribeOutputLive(
	workspaceId: string,
	listener: Listener,
): () => void {
	const set = listeners.get(workspaceId) ?? new Set<Listener>();
	listeners.set(workspaceId, set);
	set.add(listener);
	return () => {
		set.delete(listener);
		if (set.size === 0) listeners.delete(workspaceId);
	};
}

export function publishOutputLive(
	workspaceId: string,
	notice: OutputLiveNotice,
): void {
	for (const listener of [...(listeners.get(workspaceId) ?? [])])
		listener(notice);
}
