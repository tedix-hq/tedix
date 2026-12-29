import type { LivePerson } from "../collab/live-document";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { createDocSessionCommands } from "./doc-session-commands";
import { createDocSessionContent } from "./doc-session-content";
import {
	createDocSessionPresence,
	type UnsentEdits,
} from "./doc-session-presence";
import { createDocSessionSync } from "./doc-session-sync";

export type Saved = {
	output: { id: string; title: string; workspaceId: string; kind: string };
	revision: { revision: number; content: DocumentContent; id?: string };
};
export type Draft = {
	revision: number;
	content: DocumentContent;
	unsent?: UnsentEdits;
	/** Saves of this copy made without a room. One may have arrived unanswered. */
	sent?: { basis: number; texts: string[] };
	/** Who suggests these changes, when they may do no more than that. */
	suggesting?: LivePerson;
};

export type DocSessionState = {
	// The saved copy the draft started from.
	loaded?: Saved;
	// Also carries parts the editor does not show, such as an attached file.
	draft?: DocumentContent;
	editor?: Editor;
	dirty: boolean;
	available: boolean;
	destroyed: boolean;
};

export function createDocSession({
	bridge,
	slot,
	workspaceId,
	editable,
	suggestOnly,
	page,
	toolbar,
	saveStatus,
	status,
	agentCaret,
	reason,
	controls,
	paint,
	showAppearance,
	scheduleOutline,
	slashSync,
	removeSkeleton,
}: {
	bridge: DocClientBridge;
	slot: string;
	workspaceId: string;
	editable: boolean;
	/** They cannot edit, but may be allowed to suggest changes. */
	suggestOnly: boolean;
	page: HTMLElement;
	toolbar: HTMLElement;
	saveStatus: HTMLElement;
	status: HTMLElement;
	agentCaret: HTMLElement;
	reason: (error: unknown, fallback: string) => string;
	controls: () => void;
	paint: () => void;
	showAppearance: () => void;
	scheduleOutline: () => void;
	slashSync: () => void;
	removeSkeleton: () => void;
}) {
	const session: DocSessionState = {
		dirty: false,
		available: false,
		destroyed: false,
	};
	const content = createDocSessionContent(
		page,
		() => session.editor,
		() => session.draft,
		controls,
	);
	const commands = createDocSessionCommands({
		session,
		content,
		editable,
		status,
		agentCaret,
		mark: () => sync.mark(),
		noteEdit: () => sync.noteEdit(),
		shareEdit: () => presence.live?.changed(),
		scheduleOutline,
	});
	const presence = createDocSessionPresence({
		session,
		content,
		bridge,
		slot,
		page,
		editable,
		controls,
		scheduleOutline,
		olderCopy: (revision) => sync.olderCopy(revision),
		catchUp: () => sync.catchUp(),
		mark: () => sync.mark(),
		saveRemoteChanges: () => sync.saveRemoteChanges(),
		keepDraft: () => sync.retain(),
		queueReconnect: (reconnect) => void sync.queue(reconnect),
	});
	const sync = createDocSessionSync({
		session,
		content,
		commands,
		presence,
		bridge,
		slot,
		workspaceId,
		editable,
		suggestOnly,
		page,
		toolbar,
		saveStatus,
		reason,
		controls,
		paint,
		showAppearance,
		scheduleOutline,
		slashSync,
		removeSkeleton,
	});

	return {
		get editor() {
			return session.editor;
		},
		get draft() {
			return session.draft;
		},
		get loaded() {
			return session.loaded;
		},
		get dirty() {
			return session.dirty;
		},
		get available() {
			return session.available;
		},
		get destroyed() {
			return session.destroyed;
		},
		get offering() {
			return commands.offering;
		},
		setDraft(content: DocumentContent) {
			session.draft = content;
		},
		changed: commands.changed,
		mark: sync.mark,
		say: commands.say,
		save: sync.save,
		undoLanded: commands.undoLanded,
		beforeUnload: sync.beforeUnload,
		flush: sync.flush,
		onMessage(event: MessageEvent) {
			if (
				event.source === window.parent &&
				event.data?.jsonrpc === "2.0" &&
				event.data.method === "tedix/output-live" &&
				event.data.params &&
				typeof event.data.params === "object"
			)
				return presence.onLive(event.data.params);
			sync.onSavedMessage(event);
		},
		onOnline: sync.onOnline,
		start: sync.start,
		followAgentCaret: commands.followAgentCaret,
		stop() {
			session.destroyed = true;
			presence.stop();
			sync.stop();
			commands.stop();
		},
	};
}
