import { remoteD1QueryRest } from "../../../scripts/lib/remote-d1";
import type { CloudflareResource } from "./cloudflare-resource-schema";
import {
	type DescopeIdentityReadinessOptions,
	type IdentityReadinessReport,
	preflightDescopeIdentity,
	requiresInteractiveIdentityPreflight,
} from "./identity-readiness";
import {
	CLOUDFLARE_API_BASE_URL,
	type PreflightReport,
	preflightCloudflareAccount,
} from "./preflight";
import { createApiClient } from "./provision-client";
import { installationIdentityTarget } from "./provision-identity-target";
import { apiKindPlan, PROVISIONING_PATHS } from "./provision-resource-plans";
import { type InstallationManifest, parseInstallationManifest } from "./schema";

type ResourceKind = CloudflareResource["kind"];

export type ProvisionAction =
	| "created"
	| "adopted"
	| "planned-create"
	| "deploy-owned"
	| "capability"
	| "operator-required"
	| "failed";

export interface ProvisionEntry {
	id: string;
	kind: ResourceKind;
	requirement: "required" | "optional";
	action: ProvisionAction;
	/** Resource name or identifier the action addressed. */
	subject?: string;
	detail?: string;
	/** Unresolved-coordinate keys this action resolved, with their values. */
	resolved?: Array<{ key: string; value: string }>;
}

export interface ProvisionReport {
	ok: boolean;
	mode: ProvisionMode;
	preflight: PreflightReport;
	identity?: IdentityReadinessReport;
	entries: ProvisionEntry[];
	/** All coordinate resolutions from this run, keyed by coordinate key. */
	resolvedCoordinates: Record<string, string>;
}

export type ProvisionMode = "plan" | "apply";

export interface ProvisionOptions {
	manifest: unknown;
	apiToken: string;
	/**
	 * "plan" (default) stays strictly read-only: existence checks plus the
	 * actions an apply run would take. "apply" creates missing resources.
	 */
	mode?: ProvisionMode;
	apiBaseUrl?: string;
	fetchImplementation?: typeof fetch;
	/**
	 * Credentials for the manifest-owned identity target. The read-only provider
	 * check completes before any Cloudflare request during interactive apply.
	 */
	identity?: Pick<
		DescopeIdentityReadinessOptions,
		"managementKey" | "fetchImplementation"
	>;
}

export class ProvisioningRefusedError extends Error {
	readonly preflight: PreflightReport;

	constructor(preflight: PreflightReport) {
		super(
			"Refusing to provision: the account capability preflight failed and the manifest execution policy is fail-before-mutation",
		);
		this.name = "ProvisioningRefusedError";
		this.preflight = preflight;
	}
}

export class IdentityReadinessRefusedError extends Error {
	readonly report?: IdentityReadinessReport;

	constructor(report?: IdentityReadinessReport) {
		super(
			report
				? "Refusing to provision: the identity-provider readiness preflight failed"
				: "Refusing to provision: Descope readiness inputs are required for interactive surfaces",
		);
		this.name = "IdentityReadinessRefusedError";
		this.report = report;
	}
}

function resourceAccountKey(
	manifest: InstallationManifest,
	resource: CloudflareResource,
): string {
	if ("account" in resource) return resource.account;
	for (const worker of manifest.workers) {
		if (worker.bindings.some((entry) => entry.resource === resource.id)) {
			return worker.account;
		}
	}
	return manifest.cloudflare.primaryAccount;
}

/**
 * Materialize the manifest's account-level Cloudflare resources.
 *
 * Runs the applicable read-only identity and capability preflights before
 * mutation — the `execution.preflight: "fail-before-mutation"` contract.
 * "plan" mode never issues a write; "apply" creates missing API-creatable
 * resources idempotently (existing resources are adopted, never recreated).
 * Deploy-owned kinds (Durable Objects, Workflows, services, assets,
 * containers) are reported but deliberately untouched: deploying the Workers
 * that declare them is their provisioning path. Hyperdrive needs operator-held
 * origin credentials, so it is verified when resolved and reported as
 * operator-required otherwise.
 */
export async function provisionCloudflareResources(
	options: ProvisionOptions,
): Promise<ProvisionReport> {
	const manifest = parseInstallationManifest(options.manifest);
	const mode = options.mode ?? "plan";
	const apiBaseUrl = options.apiBaseUrl ?? CLOUDFLARE_API_BASE_URL;
	const fetchImplementation =
		options.fetchImplementation ?? globalThis.fetch.bind(globalThis);
	let identity: IdentityReadinessReport | undefined;
	if (mode === "apply" && requiresInteractiveIdentityPreflight(manifest)) {
		if (!options.identity) throw new IdentityReadinessRefusedError();
		identity = await preflightDescopeIdentity({
			...installationIdentityTarget(manifest),
			managementKey: options.identity.managementKey,
			fetchImplementation: options.identity.fetchImplementation,
		});
		if (!identity.ok) throw new IdentityReadinessRefusedError(identity);
	}

	const preflight = await preflightCloudflareAccount({
		manifest: options.manifest,
		apiToken: options.apiToken,
		apiBaseUrl,
		fetchImplementation,
	});
	if (!preflight.ok) throw new ProvisioningRefusedError(preflight);

	const accountIds = new Map<string, string>();
	for (const { key, accountId } of manifest.cloudflare.accounts) {
		if (accountId.state === "resolved" && accountId.value) {
			accountIds.set(key, accountId.value);
		}
	}

	const entries: ProvisionEntry[] = [];
	const resolvedCoordinates: Record<string, string> = {};

	for (const resource of manifest.resources) {
		const path = PROVISIONING_PATHS[resource.kind];
		const base = {
			id: resource.id,
			kind: resource.kind,
			requirement: resource.requirement,
		};
		if (path === "deploy-owned") {
			entries.push({
				...base,
				action: "deploy-owned",
				detail: "materialized by deploying the declaring Worker",
			});
			continue;
		}
		if (path === "capability") {
			entries.push({
				...base,
				action: "capability",
				detail: "account-level product; availability proven by preflight",
			});
			continue;
		}
		if (path === "operator-required") {
			entries.push({
				...base,
				action: "operator-required",
				detail:
					"creation requires operator-held origin credentials; supply a resolved configuration id",
			});
			continue;
		}

		const accountKey = resourceAccountKey(manifest, resource);
		const accountId = accountIds.get(accountKey);
		if (!accountId) {
			entries.push({
				...base,
				action: "failed",
				detail: `account ${accountKey} has no resolved account id`,
			});
			continue;
		}
		const api = createApiClient(
			`${apiBaseUrl}/accounts/${accountId}`,
			options.apiToken,
			fetchImplementation,
		);
		const plan = apiKindPlan(manifest, resource);
		const existing = await plan.exists(api);
		if (existing.foundId) {
			const resolved = plan.resolutions(existing.foundId);
			for (const entry of resolved) {
				resolvedCoordinates[entry.key] = entry.value;
			}
			entries.push({
				...base,
				action: "adopted",
				subject: plan.subject,
				...(resolved.length > 0 ? { resolved } : {}),
			});
			continue;
		}
		if (resource.provisioning === "adopt") {
			entries.push({
				...base,
				action: "failed",
				subject: plan.subject,
				detail: existing.detail ?? "adopt-provisioned resource was not found",
			});
			continue;
		}
		if (mode === "plan") {
			entries.push({
				...base,
				action: "planned-create",
				subject: plan.subject,
			});
			continue;
		}
		const created = await plan.create(api);
		if (!created.ok || !created.createdId) {
			entries.push({
				...base,
				action: "failed",
				subject: plan.subject,
				detail: created.detail ?? `create failed with status ${created.status}`,
			});
			continue;
		}
		const resolved = plan.resolutions(created.createdId);
		for (const entry of resolved) {
			resolvedCoordinates[entry.key] = entry.value;
		}
		entries.push({
			...base,
			action: "created",
			subject: plan.subject,
			...(resolved.length > 0 ? { resolved } : {}),
		});
	}

	entries.sort((left, right) => left.id.localeCompare(right.id));
	// A failed optional resource degrades the installation, it does not block.
	const ok = entries.every(
		(entry) => entry.action !== "failed" || entry.requirement === "optional",
	);
	return {
		ok,
		mode,
		preflight,
		...(identity ? { identity } : {}),
		entries,
		resolvedCoordinates,
	};
}

/**
 * Execute SQL statements against a provisioned D1 database through the REST
 * API, in order, stopping at the first failure. This is the sanctioned
 * bootstrap path for migrations and sanitized seed data: the SQL itself comes
 * from the caller (the tracked migration files and a sanitized seed), never
 * from this package, so no tenant data can ship inside the provisioner.
 */
export async function executeD1Statements(options: {
	accountId: string;
	databaseId: string;
	statements: string[];
	apiToken: string;
	apiBaseUrl?: string;
	fetchImplementation?: typeof fetch;
}): Promise<{ ok: boolean; executed: number; detail?: string }> {
	let executed = 0;
	for (const sql of options.statements) {
		const result = await remoteD1QueryRest({
			accountId: options.accountId,
			databaseId: options.databaseId,
			sql,
			apiToken: options.apiToken,
			apiBaseUrl: options.apiBaseUrl,
			fetchImplementation: options.fetchImplementation,
		});
		if (!result.ok) {
			return {
				ok: false,
				executed,
				detail:
					result.detail ?? `statement failed with status ${result.status}`,
			};
		}
		executed++;
	}
	return { ok: true, executed };
}

/**
 * The sanitized bootstrap plan derived from the manifest: which seed profile
 * to load, the operator/generated inputs (already secret-free by schema), and
 * the D1 resources bootstrap SQL must target. Callers pair this with their
 * tracked migration files and a seed matching `seed`.
 */
export function bootstrapPlan(manifestInput: unknown): {
	seed: InstallationManifest["bootstrap"]["seed"];
	inputs: InstallationManifest["bootstrap"]["inputs"];
	databaseResourceIds: string[];
} {
	const manifest = parseInstallationManifest(manifestInput);
	return {
		seed: manifest.bootstrap.seed,
		inputs: manifest.bootstrap.inputs,
		databaseResourceIds: manifest.resources
			.filter((resource) => resource.kind === "d1")
			.map((resource) => resource.id)
			.sort(),
	};
}

export function renderProvisionReport(report: ProvisionReport): string {
	const lines = report.entries.map((entry) => {
		const action = entry.action.toUpperCase().padEnd(18);
		const subject = entry.subject ? ` ${entry.subject}` : "";
		const requirement = entry.requirement === "optional" ? " (optional)" : "";
		const detail = entry.detail ? ` — ${entry.detail}` : "";
		return `${action}${entry.id} [${entry.kind}]${subject}${requirement}${detail}`;
	});
	lines.push(
		report.ok
			? `PASS (${report.mode}): all required resources are materialized or planned`
			: `FAIL (${report.mode}): required resources failed to materialize`,
	);
	return `${lines.join("\n")}\n`;
}
