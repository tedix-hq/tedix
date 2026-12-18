import type { SkillRuntimeEnv } from "./env";
import type { OutboundProxyProps } from "./outbound-proxy";
import { getGoogleAccessToken } from "./outbound-google-auth";
import { isVertexRegionalHost } from "./vertex-host";
import {
	geminiModelUrl,
	type GoogleRoute,
	type TenantGoogleRoute,
} from "./google-provider-route";

export interface VertexCallMeta {
	source: string;
	model: string;
	usageKind?: string;
	usageUnit?: string;
	usageQuantity?: number;
	extractUsageTokens?: boolean;
	/** Reads an operation's state: an own key's ledger leaves it out. */
	operationRead?: boolean;
}

export interface OutboundProviderHost {
	props: OutboundProxyProps;
	env: Pick<SkillRuntimeEnv, "VIDEO_BUCKET">;
	callVertex(request: Request, meta: VertexCallMeta): Promise<Response>;
	assertVertexDailyBudget(surface: string): Promise<void>;
	/**
	 * Who pays this Google model call, from the organization's Providers. A
	 * pin keeps a poll or import on the key its operation started on. A
	 * refusal comes back as the Response to return.
	 */
	admitGoogle(
		model: string,
		pin?: string | null,
	): Promise<GoogleRoute | Response>;
	/** Send a call the organization's own Google key pays and record it. */
	callOwnKey(
		route: TenantGoogleRoute,
		request: Request,
		meta: VertexCallMeta,
	): Promise<Response>;
}

export const vertexUnavailable = () =>
	Response.json(
		{ error: "configured Vertex credentials required" },
		{ status: 503 },
	);

/** Whether Tedix's Vertex project can run a Tedix-paid media call. */
export function vertexReady(props: OutboundProxyProps): boolean {
	return Boolean(props.googleServiceAccountKey && props.vertexVideoEndpoint);
}

/** The same, for a call that must reach a regional Vertex host. */
export function regionalVertexReady(
	props: OutboundProxyProps,
	url: string,
): boolean {
	try {
		return vertexReady(props) && isVertexRegionalHost(new URL(url).hostname);
	} catch {
		return false;
	}
}

/**
 * Send one media model call the way admission chose: on Tedix's Vertex
 * project at `vertexUrl`, or on the Gemini API with the organization's key.
 */
export async function sendGoogleModel(
	host: OutboundProviderHost,
	route: GoogleRoute,
	call: { model: string; method: string; body: unknown; vertexUrl: string },
	meta: VertexCallMeta,
): Promise<Response> {
	if (route.payer === "tenant")
		return host.callOwnKey(
			route,
			new Request(geminiModelUrl(call.model, call.method), {
				method: "POST",
				headers: {
					"x-goog-api-key": route.apiKey,
					"content-type": "application/json",
				},
				body: JSON.stringify(call.body),
				redirect: "manual",
			}),
			meta,
		);
	return host.callVertex(
		new Request(call.vertexUrl, {
			method: "POST",
			headers: {
				authorization: `Bearer ${await getGoogleAccessToken(host.props.googleServiceAccountKey!)}`,
				"content-type": "application/json",
			},
			body: JSON.stringify(call.body),
			redirect: "manual",
		}),
		meta,
	);
}

/** The Vertex model collection of the configured media endpoint. */
export const vertexModels = (props: OutboundProxyProps) =>
	(props.vertexVideoEndpoint ?? "").replace(/\/models\/?$/, "/models");

/** The same collection on Vertex's global location, where image models run. */
export const vertexGlobalModels = (props: OutboundProxyProps) =>
	vertexModels(props)
		.replace(
			"https://us-central1-aiplatform.googleapis.com",
			"https://aiplatform.googleapis.com",
		)
		.replace("/locations/us-central1/", "/locations/global/");
