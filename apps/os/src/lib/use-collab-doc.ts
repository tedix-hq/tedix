import {
	type WorkspaceOutputRevisionNotice,
	workspaceRoomDocKey,
} from "@tedix/api-contract/utils/workspace-room";
import { useCallback, useEffect, useState } from "react";
import type { OtBlockedState } from "@/collab/ot/client-delegate";
import { MAX_FILE_TEXT_LENGTH } from "@/collab/ot/code-change-validation";
import type { CollabParticipant, CollabSelection } from "@/collab/presence";
import {
	COLLAB_DOC_PATH,
	TASK_DETAILS_ROOM_KEY,
	type CollabCanonicalStamp,
} from "@/collab/protocol";
import { publishOutputRevisionNotice } from "@/lib/output-revision-notices";
import {
	type OutputLiveNotice,
	publishOutputLive,
	registerOutputLiveChannel,
} from "@/lib/output-live-channel";
import {
	type PersonPlace,
	placeSelection,
	placesOf,
} from "@/lib/output-places";
import { canonicalFiles, collabSocketUrl } from "./collab-doc-helpers";
import type {
	CollabCommitBasis,
	CollabDocCanonical,
	CollabDocStatus,
	UseCollabDocInput,
	UseCollabDocResult,
} from "./collab-doc-types";
import { CollabSession } from "./collab-session";

/**
 * One collaboration session per (scope, scopeId, docKey) while enabled and a seed
 * is available. The session object is stable for the life of that tuple —
 * reconnects happen underneath it.
 */
export function useCollabDoc(input: UseCollabDocInput): UseCollabDocResult {
	const { docKey, enabled, canonical, location, paused = false } = input;
	const documentOutputId = input.document?.outputId;
	const documentChannelKey = input.document?.channelKey;
	const scope = input.workItemId !== undefined ? "work" : "workspace";
	const scopeId = input.workItemId ?? input.workspaceId;
	const taskPresence = scope === "work" && docKey === TASK_DETAILS_ROOM_KEY;
	const [session, setSession] = useState<CollabSession | null>(null);
	// An enabled room still waiting for its document is connecting, not
	// disconnected: the first paint must not flash a red "Changes paused".
	const [status, setStatus] = useState<CollabDocStatus>(
		enabled ? "connecting" : "disconnected",
	);
	const [full, setFull] = useState(false);
	const [participants, setParticipants] = useState<CollabParticipant[]>([]);
	const [blocked, setBlocked] = useState<OtBlockedState | null>(null);
	const [unsynced, setUnsynced] = useState(false);
	const [unacknowledged, setUnacknowledged] = useState(false);
	const [discarded, setDiscarded] = useState(0);
	const [recoverableFiles, setRecoverableFiles] = useState<Record<
		string,
		string
	> | null>(null);
	const [roomCanonical, setRoomCanonical] =
		useState<CollabCanonicalStamp | null>(null);
	const [recoveryRequired, setRecoveryRequired] = useState(false);
	// Read at handshake time, not at connect time: the surface may load canonical
	// truth after the socket is up, and a later value must not recreate the
	// session (which would discard the user's in-flight edits).
	const [canonicalBox] = useState<{
		value: CollabDocCanonical | null;
		paused: boolean;
	}>({
		value: canonical,
		paused,
	});
	canonicalBox.value = canonical;
	canonicalBox.paused = paused;
	const hasCanonical = canonical !== null;
	const tooLarge =
		canonical !== null &&
		canonicalFiles(canonical, COLLAB_DOC_PATH).some(
			([, text]) => text.length > MAX_FILE_TEXT_LENGTH,
		);
	const canonicalRevision = canonical?.revision ?? null;
	const canonicalRevisionId = canonical?.revisionId ?? null;
	const locationSurface = location?.surface;
	const locationArtifactKind = location?.artifactKind;
	const locationArtifactId = location?.artifactId;
	const locationArtifactLabel = location?.artifactLabel;
	const locationSelectionLabel = location?.selectionLabel;
	const locationDecisionAt = location?.decisionAt;
	const locationChatAt = location?.chatAt;

	useEffect(() => {
		if (
			!enabled ||
			scopeId === "" ||
			docKey === "" ||
			(!hasCanonical && !documentOutputId && !taskPresence) ||
			tooLarge
		) {
			return;
		}
		let active = true;
		const wholeWorkspace =
			scope === "workspace" && docKey === workspaceRoomDocKey(scopeId);
		const liveKey =
			documentChannelKey ?? (wholeWorkspace ? scopeId : undefined);
		let people: PersonPlace[] = [];
		let placedIn: string | null = null;
		const showPlaces = (next: PersonPlace[]) => {
			if (JSON.stringify(next) === JSON.stringify(people)) return;
			people = next;
			if (liveKey) publishOutputLive(liveKey, { t: "live.people", people });
		};
		const guard =
			<T>(apply: (value: T) => void) =>
			(value: T) => {
				if (active) apply(value);
			};
		const next = new CollabSession(
			collabSocketUrl(window.location, scopeId, docKey, scope),
			() => canonicalBox.value,
			COLLAB_DOC_PATH,
			{
				onStatus: guard((value: CollabDocStatus) => {
					setStatus(value);
					if (liveKey)
						publishOutputLive(liveKey, {
							t: "live.connection",
							connected: value === "connected",
						});
				}),
				onFull: guard(setFull),
				onParticipants: guard((value: CollabParticipant[]) => {
					if (liveKey) showPlaces(placesOf(value));
					if (!liveKey) return setParticipants(value);
					const present = value.map((person) => ({
						...person,
						selection: null,
						otherSelections: undefined,
					}));
					setParticipants((current) =>
						JSON.stringify(current) === JSON.stringify(present)
							? current
							: present,
					);
				}),
				...(wholeWorkspace
					? {
							onOutputRevision: guard((notice: WorkspaceOutputRevisionNotice) =>
								publishOutputRevisionNotice({
									type: "revision",
									workspaceId: scopeId,
									...notice,
								}),
							),
						}
					: {}),
				onLive: liveKey
					? guard((notice: OutputLiveNotice) =>
							publishOutputLive(liveKey, notice),
						)
					: undefined,
				onBlocked: guard(setBlocked),
				onDirty: guard(setUnsynced),
				onUnacknowledged: guard(setUnacknowledged),
				onCanonical: guard(setRoomCanonical),
				onRecoveryRequired: guard(setRecoveryRequired),
				onRecoverableFiles: guard(setRecoverableFiles),
				onDiscarded: () => {
					if (active) setDiscarded((count) => count + 1);
				},
			},
			canonicalBox.paused,
			Boolean(documentOutputId) || taskPresence,
		);
		setSession(next);
		const unregisterLive = liveKey
			? registerOutputLiveChannel(liveKey, {
					get connected() {
						return next.connected;
					},
					get people() {
						return people;
					},
					place(outputId, place) {
						if (documentOutputId && outputId !== documentOutputId) return;
						// A file left behind cannot take back the place in the next one.
						if (!place && placedIn !== outputId) return;
						placedIn = place && outputId;
						next.setSelection(place && placeSelection(outputId, place));
					},
					request: (frame) => next.requestLive(frame),
					send: (frame) => next.sendLive(frame),
				})
			: undefined;
		setStatus(canonicalBox.paused ? "disconnected" : "connecting");
		// Every derived signal is reset here, `discarded` included. It describes one
		// document's session, so carrying it into the next document would put a
		// "your edits were discarded" warning over a document that never had any --
		// and until now the only thing preventing that was a `key` on the consuming
		// surface, in another file, which nothing in this module could enforce.
		return () => {
			active = false;
			unregisterLive?.();
			next.dispose();
			setSession(null);
			setStatus("disconnected");
			setFull(false);
			setParticipants([]);
			setBlocked(null);
			setUnsynced(false);
			setUnacknowledged(false);
			setDiscarded(0);
			setRoomCanonical(null);
			setRecoveryRequired(false);
			setRecoverableFiles(null);
		};
	}, [
		scopeId,
		scope,
		docKey,
		enabled,
		hasCanonical,
		tooLarge,
		canonicalBox,
		documentOutputId,
		documentChannelKey,
		taskPresence,
	]);

	useEffect(() => {
		session?.setPaused(paused);
	}, [session, paused]);

	// A refetch that carried a newer canonical revision must reach the room: the
	// session reads the box at offer time, but nothing else would tell it to look.
	useEffect(() => {
		session?.canonicalChanged();
	}, [session, canonicalRevision, canonicalRevisionId]);

	useEffect(() => {
		session?.setLocation(
			locationSurface
				? {
						surface: locationSurface,
						...(locationArtifactKind
							? { artifactKind: locationArtifactKind }
							: {}),
						...(locationArtifactId ? { artifactId: locationArtifactId } : {}),
						...(locationArtifactLabel
							? { artifactLabel: locationArtifactLabel }
							: {}),
						...(locationDecisionAt ? { decisionAt: locationDecisionAt } : {}),
						...(locationChatAt ? { chatAt: locationChatAt } : {}),
						...(locationSelectionLabel
							? { selectionLabel: locationSelectionLabel }
							: {}),
					}
				: null,
		);
	}, [
		locationArtifactId,
		locationArtifactKind,
		locationArtifactLabel,
		locationChatAt,
		locationDecisionAt,
		locationSelectionLabel,
		locationSurface,
		session,
	]);

	const replaceWithCanonical = useCallback(() => {
		return (
			session?.replaceWithCanonical() ??
			Promise.resolve({
				ok: false as const,
				message: "Reconnect before restoring the saved version.",
			})
		);
	}, [session]);

	const commitBasis = useCallback(
		() => session?.commitBasis() ?? null,
		[session],
	);

	const groundCommit = useCallback(
		(basis: CollabCommitBasis, revision: number, revisionId: string | null) => {
			session?.groundCommit(basis, revision, revisionId);
		},
		[session],
	);

	const retry = useCallback(() => session?.retry(), [session]);
	const clearRecoverableFiles = useCallback(
		() => session?.clearRecoverableFiles(),
		[session],
	);

	const setSelection = useCallback(
		(selection: CollabSelection | null) => session?.setSelection(selection),
		[session],
	);

	return {
		// Not gated on `status`: see `UseCollabDocResult.session`.
		// A transient disconnect must not unmount the editor and destroy its view.
		session,
		status: tooLarge ? "disconnected" : status,
		full,
		tooLarge,
		retry,
		participants,
		peers: status === "connected" ? participants.length + 1 : 0,
		blocked,
		unsynced,
		unacknowledged,
		discarded,
		recoverableFiles,
		clearRecoverableFiles,
		canonical: roomCanonical,
		recoveryRequired,
		replaceWithCanonical,
		commitBasis,
		groundCommit,
		setSelection,
	};
}
