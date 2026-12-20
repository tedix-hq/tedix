import { vertexUsageTokens } from "@tedix/worker-kit/vertex-governance";

export const VERTEX_FLASH_IMAGE_MODEL = "gemini-2.5-flash-image";

// Global online prediction list rates. This version is stored on each estimate:
// https://cloud.google.com/vertex-ai/generative-ai/pricing#gemini-2.5
const RATE_VERSION = "vertex-list:gemini-2.5-flash-image:global:2026-12-20";
// $0.30 input, $2.50 text output, $30 image output per million tokens.
const INPUT_TENTHS_OF_MICROUSD = 3;
const TEXT_OUTPUT_TENTHS_OF_MICROUSD = 25;
const IMAGE_OUTPUT_TENTHS_OF_MICROUSD = 300;

export function priceVertexFlashImage(metadata: unknown) {
	const { inputTokens, outputTokens, totalTokens } =
		vertexUsageTokens(metadata);
	if (
		inputTokens === null ||
		outputTokens === null ||
		totalTokens !== inputTokens + outputTokens
	)
		return null;
	const details = (metadata as { candidatesTokensDetails?: unknown })
		.candidatesTokensDetails;
	if (!Array.isArray(details)) return null;
	let text = 0;
	let image = 0;
	for (const detail of details) {
		if (
			!detail ||
			!Number.isSafeInteger(detail.tokenCount) ||
			detail.tokenCount <= 0
		)
			return null;
		if (detail.modality === "TEXT") text += detail.tokenCount;
		else if (detail.modality === "IMAGE") image += detail.tokenCount;
		else return null;
	}
	if (text + image !== outputTokens) return null;
	const tenths =
		inputTokens * INPUT_TENTHS_OF_MICROUSD +
		text * TEXT_OUTPUT_TENTHS_OF_MICROUSD +
		image * IMAGE_OUTPUT_TENTHS_OF_MICROUSD;
	if (!Number.isSafeInteger(tenths)) return null;
	const micros = Math.ceil(tenths / 10);
	return { costUsd: micros / 1_000_000, rateVersionId: RATE_VERSION };
}
