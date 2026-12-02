import { isRecord } from "@tedix/api-contract/utils/is-record";

/** Tool-level declarations describe invocation, independently of discovery. */
export function readMcpToolSignInRequired(meta: unknown): boolean | null {
	const schemes = isRecord(meta) ? meta.securitySchemes : undefined;
	if (!Array.isArray(schemes) || schemes.length === 0) return null;

	const types = schemes.map((scheme) =>
		isRecord(scheme) ? scheme.type : undefined,
	);
	if (types.includes("noauth")) return false;
	return types.every((type) => type === "oauth2") ? true : null;
}
