/**
 * Where a skill's Google model call goes once Providers admission chose who
 * pays it (apps/api `admitSkillMediaProvider`):
 *
 *  - `tedix`: Tedix's Vertex AI project, signed with the platform credential
 *    and held to the platform Vertex budget and ledger.
 *  - `tenant`: the Gemini API, signed with the organization's own Google key
 *    and recorded against that key. The platform credential and Vertex budget
 *    never apply.
 */
export type GoogleRoute =
	| { payer: "tedix" }
	| { payer: "tenant"; providerKeyId: string; apiKey: string };

export type TenantGoogleRoute = Extract<GoogleRoute, { payer: "tenant" }>;

export const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";

/** A Gemini API model call, e.g. `.../v1beta/models/veo-3.0:predictLongRunning`. */
export function geminiModelUrl(model: string, method: string): string {
	return `${GEMINI_API_ORIGIN}/v1beta/models/${encodeURIComponent(model)}:${method}`;
}

const GEMINI_OPERATION =
	/^models\/[A-Za-z0-9._-]{1,128}\/operations\/[A-Za-z0-9_-]{1,200}$/;
const PINNED_OPERATION = /^tedix-key:([A-Za-z0-9/_.-]{1,100}):(.+)$/;

/**
 * The operation name a skill gets back from a submit. An operation an own
 * key started carries that key's provider id, so its poll and import go back
 * to the same key and never to another key or to Tedix's project.
 */
export function pinOperation(route: GoogleRoute, name: string): string {
	return route.payer === "tenant"
		? `tedix-key:${route.providerKeyId}:${name}`
		: name;
}

/**
 * Read an operation name a skill sent back. Unpinned names are Tedix's
 * Vertex operations; null when a pinned name is malformed.
 */
export function readOperation(
	value: string,
): { pin: string; name: string } | { pin: null; name: string } | null {
	const pinned = PINNED_OPERATION.exec(value);
	if (pinned)
		return GEMINI_OPERATION.test(pinned[2]!)
			? { pin: pinned[1]!, name: pinned[2]! }
			: null;
	return value.startsWith("tedix-key:") ? null : { pin: null, name: value };
}

/** The video a finished Gemini API Veo operation produced. */
export function geminiOperationVideoUri(body: unknown): string | null {
	const uri = (
		body as {
			response?: {
				generateVideoResponse?: {
					generatedSamples?: Array<{ video?: { uri?: unknown } }>;
				};
			};
		} | null
	)?.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
	if (typeof uri !== "string") return null;
	try {
		const url = new URL(uri);
		// The own key is sent only to the Gemini API itself.
		return url.origin === GEMINI_API_ORIGIN ? url.toString() : null;
	} catch {
		return null;
	}
}
