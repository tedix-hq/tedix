#!/usr/bin/env bun
/** Import an installation-owned provider manifest. Dry run first; never ships a vendor selection. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import * as z from "zod";
import {
	ConnectionProviderTemplateSchema,
	type ConnectionProviderTemplate,
} from "@tedix/api-contract/schemas/connection-provider-templates";
import { type CoreQuery, withCorePostgres } from "../lib/core-postgres.ts";

const ManifestSchema = z.strictObject({
	version: z.literal(1),
	providers: z.array(ConnectionProviderTemplateSchema).max(500),
});
type ProviderRow = ReturnType<typeof providerRow>;
const FIELDS = [
	"id",
	"name",
	"description",
	"icon",
	"category",
	"type",
	"descope_app_id",
	"descope_app_aliases",
	"sort_order",
	"recommended_scope",
	"supported_scopes",
	"required_scopes",
	"credential_profile",
	"oauth_config",
] as const;
const JSON_FIELDS: ReadonlySet<string> = new Set([
	"descope_app_aliases",
	"supported_scopes",
	"required_scopes",
	"credential_profile",
	"oauth_config",
]);

export function parseProviderManifest(
	text: string,
	assetsUrl?: string,
): ConnectionProviderTemplate[] {
	if (text.includes("{ASSETS_URL}")) {
		if (!assetsUrl) throw new Error("Manifest requires ASSETS_URL");
		const url = new URL(assetsUrl);
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			throw new Error(
				"ASSETS_URL must be an HTTPS assets origin without credentials, query or fragment",
			);
		text = text.replaceAll("{ASSETS_URL}", assetsUrl.replace(/\/$/, ""));
	}
	const { providers } = ManifestSchema.parse(JSON.parse(text));
	if (
		new Set(providers.map((provider) => provider.id)).size !== providers.length
	)
		throw new Error("Provider ids must be unique");
	return providers;
}

/** JSON text with sorted keys, because `jsonb` does not keep their order. */
function canonicalJson(value: unknown): string | null {
	if (value === undefined || value === null) return null;
	return JSON.stringify(value, (_key, entry: unknown) =>
		entry && typeof entry === "object" && !Array.isArray(entry)
			? Object.fromEntries(
					Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : 1)),
				)
			: entry,
	);
}

function providerRow(provider: ConnectionProviderTemplate, sortOrder: number) {
	return {
		id: provider.id,
		name: provider.name,
		description: provider.description,
		icon: provider.icon,
		category: provider.category,
		type: provider.type,
		descope_app_id: provider.descopeAppId ?? null,
		descope_app_aliases: canonicalJson(provider.descopeAppAliases),
		sort_order: sortOrder,
		recommended_scope: provider.recommendedScope,
		supported_scopes: canonicalJson(provider.supportedScopes),
		required_scopes: canonicalJson(provider.requiredScopes),
		credential_profile: canonicalJson(provider.credentialProfile),
		oauth_config: canonicalJson(provider.oauthConfig),
	};
}
function shape(row: ProviderRow) {
	return FIELDS.map((field) => row[field]);
}
function providerSnapshot(ids: string[], existing: ProviderRow[]): string {
	const byId = new Map(existing.map((row) => [row.id, row]));
	return createHash("sha256")
		.update(
			JSON.stringify(
				[...ids]
					.sort()
					.map((id) => [id, byId.has(id) ? shape(byId.get(id)!) : null]),
			),
		)
		.digest("hex");
}
export function planProviderReconciliation(
	providers: ConnectionProviderTemplate[],
	existing: ProviderRow[],
	only?: Set<string>,
) {
	const desired = providers
		.map(providerRow)
		.filter((row) => !only || only.has(row.id));
	if (
		only &&
		[...only].some((id) => !providers.some((provider) => provider.id === id))
	)
		throw new Error("--only contains an id absent from the manifest");
	const byId = new Map(existing.map((row) => [row.id, row]));
	const changes = desired.flatMap((row) => {
		const previous = byId.get(row.id);
		if (
			previous &&
			JSON.stringify(shape(previous)) === JSON.stringify(shape(row))
		)
			return [];
		const params = shape(row);
		const value = (field: string, index: number) =>
			JSON_FIELDS.has(field) ? `$${index}::text::jsonb` : `$${index}`;
		if (!previous)
			return [
				{
					id: row.id,
					kind: "insert",
					sql: `INSERT INTO connection_providers (${FIELDS.join(",")}) VALUES (${FIELDS.map((field, i) => value(field, i + 1)).join(",")}) ON CONFLICT DO NOTHING RETURNING id`,
					params,
				},
			];
		// Every field must still hold the value the dry run showed.
		return [
			{
				id: row.id,
				kind: "update",
				sql: `UPDATE connection_providers SET ${FIELDS.map((field, i) => `${field}=${value(field, i + 1)}`).join(",")},updated_at=to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') WHERE ${FIELDS.map((field, i) => `${field} IS NOT DISTINCT FROM ${value(field, FIELDS.length + i + 1)}`).join(" AND ")} RETURNING id`,
				params: [...params, ...shape(previous)],
			},
		];
	});
	return {
		snapshot: createHash("sha256")
			.update(
				JSON.stringify({
					before: providerSnapshot(
						desired.map((row) => row.id),
						existing,
					),
					desired: desired.map(shape),
				}),
			)
			.digest("hex"),
		changes,
	};
}
/** The stored rows, with each JSON column in the importer's own text form. */
async function readProviders(query: CoreQuery): Promise<ProviderRow[]> {
	const columns = FIELDS.map((field) =>
		JSON_FIELDS.has(field)
			? `${field}::text AS ${field}`
			: field === "sort_order"
				? "sort_order::integer AS sort_order"
				: field,
	);
	const rows = await query<ProviderRow>(
		`SELECT ${columns.join(",")} FROM connection_providers`,
	);
	return rows.map((row) => {
		const entries = FIELDS.map((field) => {
			const value = row[field];
			return JSON_FIELDS.has(field) && value !== null
				? [field, canonicalJson(JSON.parse(String(value)))]
				: [field, value];
		});
		return Object.fromEntries(entries) as ProviderRow;
	});
}

export async function reconcileProviders(
	query: CoreQuery,
	providers: ConnectionProviderTemplate[],
	options: { only?: Set<string>; apply: boolean; expectedSnapshot?: string },
) {
	const { only } = options;
	const plan = planProviderReconciliation(
		providers,
		await readProviders(query),
		only,
	);
	const summary = {
		snapshot: plan.snapshot,
		changes: plan.changes.map(({ id, kind }) => ({ id, kind })),
	};
	console.log(JSON.stringify(summary, null, 2));
	if (!options.apply) return summary;
	if (options.expectedSnapshot !== plan.snapshot)
		throw new Error(
			"Provider configuration changed or --expected-snapshot is missing; review a fresh dry run before applying",
		);
	for (const change of plan.changes) {
		const rows = await query<{ id: string }>(change.sql, change.params);
		if (rows.length !== 1 || rows[0]?.id !== change.id)
			throw new Error(
				`Provider ${change.id} changed concurrently; remaining changes were not applied. Review a fresh dry run.`,
			);
	}
	const final = await readProviders(query);
	if (planProviderReconciliation(providers, final, only).changes.length)
		throw new Error(
			"Provider readback differs from manifest; review before retrying",
		);
	console.log(`Verified ${plan.changes.length} provider changes`);
	return summary;
}

function option(name: string): string | undefined {
	const index = process.argv.indexOf(name);
	if (index < 0) return undefined;
	const value = process.argv[index + 1];
	if (!value || value.startsWith("--"))
		throw new Error(`${name} requires a value`);
	return value;
}
async function main() {
	const manifest = option("--manifest");
	if (!manifest)
		throw new Error(
			"Pass --manifest <private installation manifest.json>; dry run prints the snapshot required by --apply",
		);
	const providers = parseProviderManifest(
		await readFile(manifest, "utf8"),
		process.env.ASSETS_URL,
	);
	const onlyText = option("--only");
	const only = onlyText
		? new Set(
				onlyText
					.split(",")
					.map((id) => id.trim())
					.filter(Boolean),
			)
		: undefined;
	if (only && !only.size)
		throw new Error("--only requires at least one provider id");
	const apply = process.argv.includes("--apply");
	const expectedSnapshot = option("--expected-snapshot");
	await withCorePostgres({ write: apply }, (query, target) => {
		console.log(`${apply ? "APPLY" : "DRY RUN"}: database ${target}`);
		return reconcileProviders(query, providers, {
			only,
			apply,
			expectedSnapshot,
		});
	});
}
if (import.meta.main)
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
