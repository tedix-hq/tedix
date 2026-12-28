import { trimmedString, optionalString } from "@tedix/worker-kit/text";

export type WorkstationEgressEventParams = {
	attemptId?: string | null;
	allowedHosts?: string[];
	deniedHosts?: string[];
	invalidPolicyReason?: "legacy_host_policy_params";
	headerInjectionFailures?: WorkstationHeaderInjectionFailure[];
	injectedHeaders?: WorkstationInjectedHeader[];
	kernelRunId?: string | null;
	leaseId?: string | null;
	loggingMode?: WorkstationEgressLoggingMode;
	organizationId?: string | null;
	profileId?: string | null;
	tediId?: string | null;
	traceBundleId?: string | null;
	traceId?: string | null;
	workstationId?: string | null;
	workItemId?: string | null;
	proxyRequiredHosts?: string[];
	proxyRoutes?: WorkstationProxyEgressRoute[];
};

export type WorkstationInjectedHeader = {
	header: string;
	hosts: string[];
	secretRef?: string | null;
	value: string;
};

type WorkstationHeaderInjectionFailure = {
	header: string;
	hosts: string[];
	reason: "invalid_header_value" | "missing_secret";
	secretRef?: string | null;
};

export type WorkstationEgressLoggingMode = "all" | "deny_only";

export type WorkstationProxyEgressRoute = {
	credentialProvider: "github_app" | "artifacts_token";
	githubRepository?: string;
	githubRepositoryId?: number;
	githubInstallationId?: number;
	artifactsRepositoryPath?: string;
	hosts: string[];
	id: string;
	mode?: "forward";
	ports?: number[];
	proxyRef: string;
};

function optionalStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const strings = value
		.map((entry) => trimmedString(entry))
		.filter((entry): entry is string => Boolean(entry));
	return strings.length > 0 ? strings : undefined;
}

function optionalPositiveSafeInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: undefined;
}

function loggingModeParam(value: unknown): WorkstationEgressLoggingMode {
	return value === "deny_only" ? "deny_only" : "all";
}

function stringListParam(
	record: Record<string, unknown>,
	key: string,
): string[] | undefined {
	if (!(key in record)) return undefined;
	return optionalStringList(record[key]) ?? [];
}

function recordOf(value: unknown): Record<string, unknown> {
	return value && typeof value === "object"
		? (value as Record<string, unknown>)
		: {};
}

function injectedHeaderParam(value: unknown): WorkstationInjectedHeader | null {
	const record = recordOf(value);
	const header = trimmedString(record.header);
	const hosts = optionalStringList(record.hosts);
	const injectedValue = optionalString(record.value);
	if (!header || !hosts?.length || !injectedValue) return null;
	return {
		header,
		hosts,
		secretRef: trimmedString(record.secretRef) ?? null,
		value: injectedValue,
	};
}

function injectedHeaderListParam(value: unknown): WorkstationInjectedHeader[] {
	if (!Array.isArray(value)) return [];
	return value
		.map(injectedHeaderParam)
		.filter((entry): entry is WorkstationInjectedHeader => Boolean(entry));
}

function headerInjectionFailureParam(
	value: unknown,
): WorkstationHeaderInjectionFailure | null {
	const record = recordOf(value);
	const header = trimmedString(record.header);
	const hosts = optionalStringList(record.hosts);
	const reason = trimmedString(record.reason);
	if (
		!header ||
		!hosts?.length ||
		(reason !== "missing_secret" && reason !== "invalid_header_value")
	) {
		return null;
	}
	return {
		header,
		hosts,
		reason,
		secretRef: trimmedString(record.secretRef) ?? null,
	};
}

function headerInjectionFailureListParam(
	value: unknown,
): WorkstationHeaderInjectionFailure[] {
	if (!Array.isArray(value)) return [];
	return value
		.map(headerInjectionFailureParam)
		.filter((entry): entry is WorkstationHeaderInjectionFailure =>
			Boolean(entry),
		);
}

function routePortsParam(value: unknown): number[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const ports = value.filter(
		(entry): entry is number =>
			Number.isInteger(entry) && entry >= 1 && entry <= 65535,
	);
	return ports.length > 0 ? ports : undefined;
}

function proxyRouteParam(value: unknown): WorkstationProxyEgressRoute | null {
	const record = recordOf(value);
	const hosts = optionalStringList(record.hosts);
	const id = trimmedString(record.id);
	const ports = routePortsParam(record.ports);
	const proxyRef = trimmedString(record.proxyRef);
	const credentialProvider = trimmedString(record.credentialProvider);
	const artifactsRepositoryPath = trimmedString(record.artifactsRepositoryPath);
	if (credentialProvider === "artifacts_token") {
		if (
			id !== "artifacts-git-transport" ||
			proxyRef !== "workstation-egress-proxy" ||
			hosts?.length !== 1 ||
			!/^[a-f0-9]{32}\.artifacts\.cloudflare\.net$/.test(hosts[0] ?? "") ||
			!artifactsRepositoryPath ||
			!/^\/git\/[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9._-]*\.git$/.test(
				artifactsRepositoryPath,
			) ||
			!ports?.includes(443) ||
			ports.length !== 1
		)
			return null;
		return {
			credentialProvider,
			artifactsRepositoryPath,
			hosts,
			id,
			mode: "forward",
			ports,
			proxyRef,
		};
	}
	const githubRepository = trimmedString(record.githubRepository);
	const githubRepositoryId = optionalPositiveSafeInteger(
		record.githubRepositoryId,
	);
	const githubInstallationId = optionalPositiveSafeInteger(
		record.githubInstallationId,
	);
	if (
		!hosts?.length ||
		!id ||
		proxyRef !== "workstation-egress-proxy" ||
		credentialProvider !== "github_app" ||
		!githubRepository ||
		!githubRepositoryId ||
		!githubInstallationId ||
		!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(githubRepository)
	)
		return null;
	return {
		credentialProvider: "github_app",
		githubRepository,
		githubRepositoryId,
		githubInstallationId,
		hosts,
		id,
		mode: "forward",
		...(ports ? { ports } : {}),
		proxyRef,
	};
}

function proxyRouteListParam(value: unknown): WorkstationProxyEgressRoute[] {
	if (!Array.isArray(value)) return [];
	return value
		.map(proxyRouteParam)
		.filter((entry): entry is WorkstationProxyEgressRoute => Boolean(entry));
}

export function egressParams(value: unknown): WorkstationEgressEventParams {
	const record = recordOf(value);
	const hasLegacyHostPolicy =
		Object.hasOwn(record, "allowedHosts") ||
		Object.hasOwn(record, "deniedHosts");
	return {
		allowedHosts: stringListParam(record, "tedixAllowedHosts"),
		attemptId: trimmedString(record.attemptId),
		deniedHosts: stringListParam(record, "tedixDeniedHosts"),
		...(hasLegacyHostPolicy
			? { invalidPolicyReason: "legacy_host_policy_params" as const }
			: {}),
		headerInjectionFailures: [
			...headerInjectionFailureListParam(record.tedixHeaderInjectionFailures),
		],
		injectedHeaders: [...injectedHeaderListParam(record.tedixInjectedHeaders)],
		kernelRunId: trimmedString(record.kernelRunId),
		leaseId: trimmedString(record.leaseId),
		loggingMode: loggingModeParam(record.tedixEgressLoggingMode),
		organizationId: trimmedString(record.organizationId),
		profileId: trimmedString(record.profileId),
		tediId: trimmedString(record.tediId),
		traceBundleId: trimmedString(record.traceBundleId),
		traceId: trimmedString(record.traceId),
		workstationId: trimmedString(record.workstationId),
		workItemId: trimmedString(record.workItemId),
		proxyRequiredHosts: stringListParam(record, "tedixProxyRequiredHosts"),
		proxyRoutes: proxyRouteListParam(record.tedixProxyRoutes),
	};
}
