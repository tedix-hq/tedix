import {
	type WorkspaceGeneratedImage,
	WorkspaceImageGenerationSchema,
} from "@tedix/api-contract/schemas/workspace-image";
import {
	sendGoogleModel,
	vertexGlobalModels,
	vertexReady,
	vertexUnavailable,
	type OutboundProviderHost,
} from "./outbound-provider-google-host";

/** Where the outbound proxy takes a workspace picture request. */
export const WORKSPACE_IMAGE_PATH = "/generate-workspace-image";

/** The Gemini model that makes workspace pictures. */
export const WORKSPACE_IMAGE_MODEL = "gemini-2.5-flash-image";

/**
 * Generate one picture from a prompt on the Google route admission chose: the
 * organization's own Google key, else Tedix's Vertex project. The call is
 * recorded as one image of usage.
 */
export async function generateWorkspaceImage(
	host: OutboundProviderHost,
	request: Request,
): Promise<Response> {
	const parsed = WorkspaceImageGenerationSchema.omit({
		organizationId: true,
		runId: true,
	}).safeParse(await request.json().catch(() => null));
	if (!parsed.success)
		return Response.json(
			{ error: "invalid_request", message: parsed.error.message },
			{ status: 400 },
		);
	const route = await host.admitGoogle(WORKSPACE_IMAGE_MODEL);
	if (route instanceof Response) return route;
	if (route.payer === "tedix" && !vertexReady(host.props))
		return vertexUnavailable();
	const upstream = await sendGoogleModel(
		host,
		route,
		{
			model: WORKSPACE_IMAGE_MODEL,
			method: "generateContent",
			body: {
				contents: [{ role: "user", parts: [{ text: parsed.data.prompt }] }],
				generationConfig: {
					responseModalities: ["TEXT", "IMAGE"],
					candidateCount: 1,
					imageConfig: { aspectRatio: parsed.data.aspectRatio },
				},
			},
			vertexUrl: `${vertexGlobalModels(host.props)}/${WORKSPACE_IMAGE_MODEL}:generateContent`,
		},
		{
			source: "workspace-image",
			model: WORKSPACE_IMAGE_MODEL,
			usageKind: "image_generation",
			usageUnit: "images",
			usageQuantity: 1,
			extractUsageTokens: true,
		},
	);
	const body = (await upstream.json().catch(() => null)) as {
		candidates?: Array<{
			finishReason?: string;
			content?: {
				parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
			};
		}>;
		promptFeedback?: { blockReason?: string };
	} | null;
	if (!upstream.ok || !body)
		return Response.json(
			{
				error: "image_generation_failed",
				message: `The image model failed (${upstream.status}).`,
			},
			{ status: 502 },
		);
	const candidate = body.candidates?.[0];
	const image = candidate?.content?.parts?.find(
		(part) => part.inlineData?.data,
	)?.inlineData;
	if (!image?.data || !image.mimeType) {
		const reason =
			body.promptFeedback?.blockReason ?? candidate?.finishReason ?? null;
		return Response.json(
			{
				error: "image_generation_empty",
				message: reason
					? `The image model returned no picture (${reason}). Try a different description.`
					: "The image model returned no picture. Try a different description.",
			},
			{ status: 422 },
		);
	}
	return Response.json({
		mimeType: image.mimeType,
		dataBase64: image.data,
		model: WORKSPACE_IMAGE_MODEL,
	} satisfies WorkspaceGeneratedImage);
}
