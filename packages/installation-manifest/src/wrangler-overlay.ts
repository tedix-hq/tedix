import {
	certifyInstallationManifest,
	parseInstallationManifest,
	type InstallationManifest,
} from "./schema";
import { applyBindings, resolveCoordinate } from "./wrangler-overlay-bindings";
import {
	assertSecretFree,
	compareCodeUnits,
	readAuthoredRuntime,
	renderJsonDocument,
	WranglerOverlayError,
	type WranglerConfig,
	type WranglerOverlayMode,
	type WranglerOverlayOptions,
	type WranglerOverlayResult,
} from "./wrangler-overlay-config";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export {
	renderWranglerSecretNames,
	WranglerOverlayError,
} from "./wrangler-overlay-config";
export type {
	WranglerConfig,
	WranglerJsonValue,
	WranglerOverlayMode,
	WranglerOverlayOptions,
	WranglerOverlayResult,
} from "./wrangler-overlay-config";

const MANAGED_STRIPE_SECRETS = [
	"STRIPE_SECRET_KEY",
	"STRIPE_TEST_SECRET_KEY",
	"STRIPE_WEBHOOK_SECRET",
	"STRIPE_TEST_WEBHOOK_SECRET",
] as const;

function rejectUnresolved(value: unknown, path = "manifest"): void {
	if (Array.isArray(value)) {
		for (const [index, nested] of value.entries()) {
			rejectUnresolved(nested, `${path}[${index}]`);
		}
		return;
	}
	if (!isRecord(value)) return;
	if (value.state === "unresolved") {
		throw new WranglerOverlayError(
			"coordinate.unresolved",
			`${path} is unresolved (${String(value.key)})`,
		);
	}
	for (const [key, nested] of Object.entries(value)) {
		rejectUnresolved(nested, `${path}.${key}`);
	}
}

function validatedManifest(
	input: unknown,
	mode: WranglerOverlayMode,
): InstallationManifest {
	if (mode === "preview") {
		const manifest = parseInstallationManifest(input);
		rejectUnresolved(manifest);
		return manifest;
	}
	const certification = certifyInstallationManifest(input);
	if (!certification.success || !certification.manifest) {
		throw new WranglerOverlayError(
			"certification.invalid",
			`Deploy overlay requires a valid manifest: ${certification.issues.map((issue) => issue.code).join(", ")}`,
		);
	}
	if (
		!certification.certified ||
		(certification.manifest.certification.level !== "installation-ready" &&
			certification.manifest.certification.level !== "operational")
	) {
		throw new WranglerOverlayError(
			"certification.required",
			"Deploy overlay requires certified installation-ready or operational status",
		);
	}
	rejectUnresolved(certification.manifest);
	return certification.manifest;
}

function requiredSecrets(
	manifest: InstallationManifest,
	workerId: string,
): string[] {
	const mode = manifest.billingSettlement?.mode ?? "disabled";
	const secrets = [
		...new Set(
			manifest.secretRequirements
				.filter(
					(requirement) =>
						requirement.required &&
						(requirement.scope !== "worker" || requirement.target === workerId),
				)
				.map((requirement) => requirement.name),
		),
	];
	if (mode !== "managed" || manifest.fleetAuthority.mode === "disabled") {
		return secrets.filter((name) => !name.startsWith("STRIPE_")).sort();
	}
	const missing = MANAGED_STRIPE_SECRETS.filter(
		(name) => !secrets.includes(name),
	);
	if (missing.length > 0) {
		throw new WranglerOverlayError(
			"billing-settlement.secrets-missing",
			`Managed Stripe settlement requires secret names: ${missing.join(", ")}`,
		);
	}
	return secrets.sort();
}

export function createWranglerOverlay(
	options: WranglerOverlayOptions,
): WranglerOverlayResult {
	const mode = options.mode ?? "preview";
	const manifest = validatedManifest(options.manifest, mode);
	const worker = manifest.workers.find(({ id }) => id === options.workerId);
	if (!worker) {
		throw new WranglerOverlayError(
			"worker.not-found",
			`Worker ${options.workerId} is not declared`,
		);
	}
	const config = readAuthoredRuntime(options.sourceConfig);
	const account = manifest.cloudflare.accounts.find(
		({ key }) => key === worker.account,
	);
	if (!account) {
		throw new WranglerOverlayError(
			"account.not-found",
			`Worker account ${worker.account} is not declared`,
		);
	}
	const workerScriptName = resolveCoordinate(worker.scriptName, worker.id);
	config.account_id = resolveCoordinate(account.accountId, account.key);
	config.name = workerScriptName;
	config.compatibility_date = worker.compatibilityDate;
	config.routes = [...worker.routes]
		.sort((left, right) =>
			compareCodeUnits(JSON.stringify(left), JSON.stringify(right)),
		)
		.map((route): WranglerConfig => {
			const domain = manifest.cloudflare.domains.find(
				({ key }) => key === route.domain,
			);
			if (!domain) {
				throw new WranglerOverlayError(
					"route.domain-not-found",
					`Route domain ${route.domain} is not declared`,
				);
			}
			return route.kind === "custom-domain"
				? {
						custom_domain: true,
						pattern: route.hostname,
						zone_name: domain.hostname,
					}
				: { pattern: route.pattern, zone_name: domain.hostname };
		});
	config.workers_dev = worker.workersDev;
	config.vars = Object.fromEntries(
		Object.entries(worker.vars).sort(([left], [right]) =>
			compareCodeUnits(left, right),
		),
	) as WranglerConfig;
	const settlementMode = manifest.billingSettlement?.mode ?? "disabled";
	config.vars.TEDIX_BILLING_SETTLEMENT_MODE = settlementMode;
	config.vars.TEDIX_FLEET_AUTHORITY_MODE = manifest.fleetAuthority.mode;
	config.vars.TEDIX_RUNTIME_ENTITLEMENT_GRANTS = JSON.stringify(
		[...manifest.entitlements.grants].sort((left, right) =>
			compareCodeUnits(left.key, right.key),
		),
	);
	applyBindings(config, manifest, worker, workerScriptName);
	assertSecretFree(config);
	return {
		config,
		requiredSecrets: requiredSecrets(manifest, worker.id),
		text: renderJsonDocument(config),
	};
}
