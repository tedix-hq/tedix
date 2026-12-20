import { broadcast, type CollabRoomContext } from "./collab-room-presence";
import { parseCollabVerifiedIdentity } from "./presence";
import {
	isOversizedMessage,
	parseClientFrame,
	parseOutputRevisionNotice,
} from "./protocol";

const MAX_OUTPUT_REVISION_BYTES = 1_024;

/** The API tells a workspace's room that one of its files has a new revision. */
export async function outputRevisionRequest(
	room: CollabRoomContext,
	request: Request,
): Promise<Response> {
	if (request.method !== "POST") return new Response(null, { status: 405 });
	if (Number(request.headers.get("Content-Length")) > MAX_OUTPUT_REVISION_BYTES)
		return new Response(null, { status: 413 });
	const text = await request.text();
	if (text.length > MAX_OUTPUT_REVISION_BYTES)
		return new Response(null, { status: 413 });
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return new Response(null, { status: 400 });
	}
	const notice = parseOutputRevisionNotice(body);
	if (!notice) return new Response(null, { status: 400 });
	broadcast(room, { t: "output", ...notice });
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
