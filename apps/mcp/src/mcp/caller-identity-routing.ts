import type { CallerIdentity } from "./caller-identity";

export function shouldBypassCodeModeForCaller(
	caller:
		| Pick<CallerIdentity, "authType" | "credentialMode" | "forceCodeMode">
		| undefined,
	requestedToolName?: string,
	configuredTools: ReadonlyArray<{
		toolId: string;
		enabled?: boolean | null;
		config?: Record<string, unknown> | null;
	}> = [],
): boolean {
	if (caller?.forceCodeMode) return false;
	if (
		!caller ||
		![
			"user",
			"m2m",
			"tedi",
			"service",
			"apiKey",
			"oauth",
			"external_agent",
		].includes(caller.authType)
	)
		return false;
	const isProgrammaticCaller =
		caller?.authType === "service" || caller?.credentialMode === "aih-m2m";
	if (!isProgrammaticCaller) {
		if (!caller || caller.authType === "anonymous" || !requestedToolName)
			return false;
		const matches = configuredTools.filter(
			(tool) => tool.toolId === requestedToolName,
		);
		return (
			requestedToolName !== "code" &&
			matches.length === 1 &&
			matches[0]?.enabled === true &&
			matches[0]?.config?.nativeDirect === true
		);
	}

	// Programmatic callers should only bypass the compact Code Mode surface when
	// they are making a known direct tool call. Session init/tools/list on large
	// aggregate apps must stay compact, and outer Code Mode tools must stay
	// routable even when the caller arrived through a service-binding bridge.
	if (!requestedToolName) return false;
	return requestedToolName !== "code";
}

/**
 * True when a direct tool call reaches only the Home/kernel surface, so the
 * aggregate-app and tedi fan-out (a multi-second catalog build) can be skipped.
 * `home__*`/`kernel__*` tools are mounted from the Home surface, never from the
 * aggregate. Programmatic callers may call any of them directly; a signed-in
 * human's compact Code Mode surface exposes only the session-native `ask`, so
 * that is the one human direct call that skips the fan-out.
 */
export function isDirectHomeKernelCall(
	caller:
		| Pick<CallerIdentity, "authType" | "credentialMode" | "forceCodeMode">
		| undefined,
	requestedToolName: string | undefined,
): boolean {
	if (!requestedToolName) return false;
	if (
		requestedToolName !== "ask" &&
		!requestedToolName.startsWith("home__") &&
		!requestedToolName.startsWith("kernel__")
	)
		return false;
	if (shouldBypassCodeModeForCaller(caller, requestedToolName)) return true;
	return (
		requestedToolName === "ask" &&
		!!caller &&
		!caller.forceCodeMode &&
		caller.authType !== "anonymous"
	);
}
