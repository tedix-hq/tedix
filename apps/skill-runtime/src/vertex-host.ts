/**
 * Exact Vertex AI host checks for the outbound proxy. The proxy attaches the
 * platform Google service-account token to these hosts, so they are matched by
 * an anchored pattern on the parsed hostname rather than a raw suffix check.
 */
const VERTEX_REGIONAL_HOST = /^[a-z0-9-]{1,63}-aiplatform\.googleapis\.com$/;

/** Regional Vertex AI host, e.g. `us-central1-aiplatform.googleapis.com`. */
export function isVertexRegionalHost(host: string): boolean {
	return VERTEX_REGIONAL_HOST.test(host.toLowerCase());
}

/**
 * Model inference calls: the only Vertex requests a skill may send with a
 * platform credential. The service-account token is scoped to the whole Google
 * Cloud API, so without this a skill could list, change or delete any resource
 * the account can reach.
 */
const VERTEX_INFERENCE_PATH =
	/^\/v1(?:beta1)?\/(?:projects\/([^/]+)\/locations\/[^/]+\/)?(?:publishers\/google\/)?models\/([A-Za-z0-9._@-]+):(generateContent|streamGenerateContent|countTokens|predict|embedContent)$/;

/** The same model calls on the Gemini API (Google AI Studio). */
const GEMINI_API_INFERENCE_PATH =
	/^\/v1(?:beta)?\/models\/([A-Za-z0-9._@-]+):(generateContent|streamGenerateContent|countTokens|predict|embedContent)$/;

/** The model and method of a model inference call. */
export type GoogleModelCall = { model: string; method: string };

/**
 * The model inference call a request makes, or null for any other request.
 * A Vertex path that names a project must name the platform's own.
 */
export function googleModelCall(
	method: string,
	pathname: string,
	isVertex: boolean,
	platformProjectId?: string | null,
): GoogleModelCall | null {
	if (method.toUpperCase() !== "POST") return null;
	if (!isVertex) {
		const match = GEMINI_API_INFERENCE_PATH.exec(pathname);
		return match ? { model: match[1]!, method: match[2]! } : null;
	}
	const match = VERTEX_INFERENCE_PATH.exec(pathname);
	if (!match) return null;
	const project = match[1];
	return !project || !platformProjectId || project === platformProjectId
		? { model: match[2]!, method: match[3]! }
		: null;
}

/**
 * Whether a request is a model inference call the platform credential may
 * sign. A path that names a project must name the platform's own.
 */
export function isVertexInferenceCall(
	method: string,
	pathname: string,
	platformProjectId?: string | null,
): boolean {
	return googleModelCall(method, pathname, true, platformProjectId) !== null;
}

/** Global, regional, or dotted-subdomain Vertex AI host. */
export function isVertexHost(host: string): boolean {
	const normalized = host.toLowerCase();
	return (
		normalized === "aiplatform.googleapis.com" ||
		normalized.endsWith(".aiplatform.googleapis.com") ||
		isVertexRegionalHost(normalized)
	);
}
