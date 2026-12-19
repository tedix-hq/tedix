import { MANAGED_PLATFORM_ORIGINS } from "@tedix/worker-kit/platform-hosts";
import type { DescopeIdentityReadinessOptions } from "./identity-readiness";
import type { InstallationManifest } from "./schema";

export function installationIdentityTarget(
	manifest: InstallationManifest,
): Pick<DescopeIdentityReadinessOptions, "projectId" | "osUrl" | "baseUrl"> {
	const workerIds = new Set(
		manifest.surfaces
			.filter((surface) => surface.kind === "os")
			.map((surface) => surface.worker),
	);
	if (workerIds.size !== 1) {
		throw new Error(
			"Refusing to provision: identity preflight requires exactly one OS worker",
		);
	}
	const worker = manifest.workers.find((entry) => workerIds.has(entry.id));
	if (!worker) throw new Error("Refusing to provision: OS worker is missing");
	const vars = worker.vars;
	function configuration(name: string): string {
		const value = vars[name];
		if (typeof value !== "string" || !value || /\s/.test(value)) {
			throw new Error(
				`Refusing to provision: OS worker vars.${name} must be a nonempty string without whitespace`,
			);
		}
		return value;
	}
	function origin(name: string): string {
		const value = configuration(name);
		try {
			const url = new URL(value);
			if (url.protocol === "https:" && !url.port && value === url.origin)
				return value;
		} catch {
			// Never include a malformed configuration value in diagnostics.
		}
		throw new Error(
			`Refusing to provision: OS worker vars.${name} must be a canonical HTTPS origin without a port, credentials, path, query or fragment`,
		);
	}
	const osUrl = origin("OS_URL");
	const brokerUrl = origin("SESSION_BROKER_URL");
	const descopeBaseUrl = origin("DESCOPE_BASE_URL");
	if (
		(osUrl === MANAGED_PLATFORM_ORIGINS.os) !==
		(brokerUrl === MANAGED_PLATFORM_ORIGINS.auth)
	) {
		throw new Error(
			"Refusing to provision: an installation cannot mix managed Tedix origins",
		);
	}
	if (brokerUrl === osUrl || brokerUrl !== descopeBaseUrl) {
		throw new Error(
			"Refusing to provision: OS worker broker and Descope must share one auth host distinct from OS",
		);
	}
	const brokerWorkers = manifest.workers.filter(
		(entry) =>
			entry.sourceConfig === "apps/session-broker/cloudflare.config.ts" ||
			entry.sourceConfig === "apps/session-broker/wrangler.jsonc",
	);
	if (brokerWorkers.length !== 1) {
		throw new Error(
			"Refusing to provision: interactive OS requires exactly one session-broker Worker",
		);
	}
	const brokerVars = brokerWorkers[0]!.vars;
	for (const [name, expected] of Object.entries({
		OS_URL: osUrl,
		SESSION_BROKER_URL: brokerUrl,
		DESCOPE_BASE_URL: descopeBaseUrl,
		DESCOPE_PROJECT_ID: configuration("DESCOPE_PROJECT_ID"),
	})) {
		if (brokerVars[name] !== expected) {
			throw new Error(
				`Refusing to provision: session-broker Worker vars.${name} must equal OS worker vars.${name}`,
			);
		}
	}
	return {
		projectId: configuration("DESCOPE_PROJECT_ID"),
		osUrl,
		baseUrl: descopeBaseUrl,
	};
}
