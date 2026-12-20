import {
	GATEWAY_HEADER_LIMIT,
	isReservedGatewayHeader,
	type RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";

export type RunnerProviderGateway = NonNullable<RunnerProvider["gateway"]>;

/** The organization secret that holds a gateway's key or token. */
export const gatewaySecretName = (providerId: string) =>
	`${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_KEY`;

/** The organization secret that holds one extra header's value of a gateway. */
export const gatewayHeaderSecretName = (providerId: string, header: string) =>
	`${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_HEADER_${header.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;

/**
 * Read `Name: value` lines. Returns the headers and the first bad line, so
 * the dialog can say what to fix.
 */
export function parseGatewayHeaderLines(text: string): {
	headers: Array<{ name: string; value: string }>;
	error?: string;
} {
	const headers: Array<{ name: string; value: string }> = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const colon = line.indexOf(":");
		const name = line.slice(0, colon).trim();
		const value = line.slice(colon + 1).trim();
		if (colon < 1 || !value || !/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(name))
			return {
				headers,
				error: `Write each header as Name: value (${line.trim().slice(0, 40)})`,
			};
		if (isReservedGatewayHeader(name))
			return {
				headers,
				error: `${name} is set by Tedix or carries the key; remove it`,
			};
		if (headers.some((h) => h.name.toLowerCase() === name.toLowerCase()))
			return { headers, error: `${name} appears twice` };
		if (headers.length >= GATEWAY_HEADER_LIMIT)
			return {
				headers,
				error: `Add at most ${GATEWAY_HEADER_LIMIT} headers`,
			};
		headers.push({ name, value });
	}
	return { headers };
}

/** The secret a gateway's settings name. */
export const gatewaySecretRef = (gateway: RunnerProviderGateway) =>
	gateway.type === "cloudflare-ai-gateway"
		? gateway.tokenSecretRef
		: gateway.keySecretRef;
