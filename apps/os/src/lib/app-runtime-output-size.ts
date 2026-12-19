import { OS_OUTPUT_CONTENT_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";

export function outputPayloadTooLarge(content: unknown): boolean {
	return (
		new TextEncoder().encode(JSON.stringify(content) ?? "").length >
		OS_OUTPUT_CONTENT_MAX_BYTES
	);
}
