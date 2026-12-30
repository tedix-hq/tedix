import {
	broadcast,
	announceOutside,
	type CollabRoomContext,
	stampLive,
} from "./collab-room-presence";
import { parseCollabVerifiedIdentity } from "./presence";
import {
	isOversizedMessage,
	parseAppStateNotice,
	parseOutputCommentsNotice,
	parseClientFrame,
	parseOutputRevisionNotice,
	type CollabServerFrame,
} from "./protocol";

const MAX_NOTICE_BYTES = 1_024;

/** The API tells a workspace's room that one of its files has a new revision. */
export function outputRevisionRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	return noticeRequest(room, request, async (body) => {
		const notice = parseOutputRevisionNotice(body);
		if (!notice) return null;
		const { liveSeq, ...saved } = notice;
		// First what the revision means for the room's live copy, then the
		// notice that makes tabs fetch it: they need the first to place it.
		if (liveSeq !== undefined)
			await stampLive(room, notice.outputId, { ...saved, seq: liveSeq }, "api");
		// Saved without a live copy, or from another one than this room holds.
		if (
			liveSeq === undefined ||
			((await room.live.revision(notice.outputId)) ?? 0) < notice.revision
		)
			announceOutside(room, notice.outputId, notice.revision);
		return { t: "output", ...saved };
	});
}

/** The API tells a workspace's room that an app changed its own state. */
export function appStateRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	return noticeRequest(room, request, async (body) => {
		const notice = parseAppStateNotice(body);
		return notice && { t: "app", ...notice };
	});
}

/** The API tells a workspace's room that the comments on a file changed. */
export function outputCommentsRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	return noticeRequest(room, request, async (body) => {
		const notice = parseOutputCommentsNotice(body);
		return notice && { t: "comments", ...notice };
	});
}

async function noticeRequest(
	room: CollabRoomContext,
	request: Request,
	toFrame: (body: unknown) => Promise<CollabServerFrame | null>,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (Number(request.headers.get("Content-Length")) > MAX_NOTICE_BYTES)
		return new Response(null, { status: 413 });
	const text = await request.text();
	if (text.length > MAX_NOTICE_BYTES)
		return new Response(null, { status: 413 });
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return new Response(null, { status: 400 });
	}
	const frame = await toFrame(body);
	if (!frame) return new Response(null, { status: 400 });
	broadcast(room, frame);
	return new Response(null, { status: 204 });
}

export async function appDraftRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (isOversizedMessage(Number(request.headers.get("Content-Length"))))
		return new Response(null, { status: 413 });
	const text = await request.text();
	if (isOversizedMessage(new TextEncoder().encode(text).byteLength))
		return new Response(null, { status: 413 });
	let input: { actor?: unknown; canonical?: unknown; submission?: unknown };
	try {
		input = JSON.parse(text);
	} catch {
		return new Response(null, { status: 400 });
	}
	if (!input || typeof input !== "object")
		return new Response(null, { status: 400 });
	const identity = parseCollabVerifiedIdentity(input.actor);
	const base = parseClientFrame(
		JSON.stringify({ t: "base", id: 0, seed: input.canonical }),
	);
	const submit =
		input.submission === undefined
			? null
			: parseClientFrame(
					JSON.stringify({
						t: "submit",
						id: 0,
						submission: input.submission,
					}),
				);
	if (
		!identity ||
		identity.role !== "build" ||
		base?.t !== "base" ||
		!base.seed ||
		(input.submission !== undefined && submit?.t !== "submit")
	)
		return new Response(null, { status: 400 });
	const canonical = {
		revision: base.seed.revision,
		revisionId: base.seed.revisionId,
	};
	await room.authority.seed(new Map(base.seed.files), canonical);
	const before = await room.authority.snapshot();
	if (
		before.canonical.revisionId !== canonical.revisionId ||
		before.canonical.revision > canonical.revision
	)
		return new Response(null, { status: 409 });
	if (before.canonical.revision < canonical.revision) {
		const adopted = await room.authority.adoptCanonical({
			canonical,
			files: new Map(base.seed.files),
			author: identity,
			force: false,
		});
		if (!adopted.ok) return new Response(null, { status: 409 });
		if (adopted.effect !== "current")
			broadcast(room, { t: "canonical", canonical: adopted.canonical });
	}
	const result =
		submit?.t === "submit"
			? await room.authority.submit(submit.submission, identity)
			: undefined;
	const snapshot = await room.authority.snapshot();
	return Response.json({
		...(result ? { result } : {}),
		snapshot: {
			position: snapshot.position,
			canonical: snapshot.canonical,
			files: Object.fromEntries(snapshot.content),
		},
	});
}
