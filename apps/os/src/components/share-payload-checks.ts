import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import type { GuestOpen, GuestShare } from "@/components/guest-app-state";
import type { SharePayload } from "@/components/shared-resource-page";
import { shareRequest } from "@/lib/share-session-refresh";

/**
 * Checks for the answers of the public share routes. They look only at what
 * the page cannot open without, so an answer with new fields still passes and
 * a broken one reads as an unavailable link instead of a blank page.
 */
export function isGuestShare(value: unknown): value is GuestShare {
	return isRecord(value) && isRecord(value.share);
}

export function isSharePayload(
	value: unknown,
): value is SharePayload & GuestShare {
	if (!isGuestShare(value)) return false;
	const resource = "resource" in value ? asRecord(value.resource) : null;
	switch (resource?.type) {
		case "review":
			return (
				typeof resource.title === "string" &&
				typeof resource.batchId === "string"
			);
		case "gadget":
			return isRecord(resource.gadget) && isRecord(resource.revision);
		case "workspace":
			return isRecord(resource.workspace) && Array.isArray(resource.gadgets);
		case "output":
			return isRecord(resource.output) && isRecord(resource.revision);
		default:
			return false;
	}
}

/** A share request whose answer must open the shared page. */
export async function sharePayloadRequest(
	path: string,
	body: unknown,
): Promise<SharePayload & GuestShare> {
	const payload = await shareRequest(path, body);
	if (!isSharePayload(payload)) throw new Error("Share unavailable");
	return payload;
}

export function isGuestOpen(value: unknown): value is GuestOpen {
	if (!isRecord(value) || !isRecord(value.app)) return false;
	return (
		typeof value.session === "string" &&
		typeof value.expiresAt === "number" &&
		typeof value.revisionId === "string" &&
		isRecord(value.app.files) &&
		isRecord(value.app.settings) &&
		Array.isArray(value.app.grants)
	);
}

function isOutputContent(value: unknown): value is OsOutputContent {
	return isRecord(value) && typeof value.kind === "string";
}

/** The file content in a `{ revision: { content } }` answer. */
export function sharedOutputContent(answer: unknown): OsOutputContent {
	const content = asRecord(asRecord(answer)?.revision)?.content;
	if (!isOutputContent(content)) throw new Error("Share unavailable");
	return content;
}
