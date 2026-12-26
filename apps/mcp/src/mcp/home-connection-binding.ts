import { isRecord } from "@tedix/api-contract/utils/is-record";

export const HOME_CONNECTION_BINDING_META = "com.tedix/homeConnectionBinding";

/** The saved connection selector, without credential material or transport secrets. */
export function homeConnectionBinding(config: object | null | undefined) {
	if (!isRecord(config) || !isRecord(config.auth)) return undefined;
	const { auth } = config;
	if (auth.type !== "connection" || typeof auth.connectionId !== "string")
		return undefined;
	return JSON.stringify([
		config._sourceAppId ?? null,
		auth.connectionId,
		auth.connectionInstanceId ?? config._aggregateConnectionInstanceId ?? null,
		auth.credentialScope ?? auth.scope ?? "tenant",
		auth.credentialPreference ?? null,
		config._aggregateConnectionLabel ?? null,
		auth.scopes ?? [],
	]);
}
