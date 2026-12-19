import { readFile } from "node:fs/promises";
import {
	canonicalizeDeclaredAccess,
	capabilitiesToDeclaredAccess,
	type DeclaredAccess,
} from "@emdash-cms/plugin-types";
import {
	extractPluginDescriptors,
	extractSnapshotFile,
	HOMEPAGE_POLICY_PLUGIN_ID,
	type PluginDescriptor,
	TEMPLATE_SNAPSHOT,
} from "./plugin-trust-extract.ts";

type Check = {
	detail: string;
	name: string;
	ok: boolean;
};

type PluginContract = {
	capabilities: readonly string[];
	declaredAccess: DeclaredAccess;
	format: "native" | "standard";
	id: string;
	settings: readonly string[];
	storage: readonly string[];
};

const TEMPLATE_ASTRO_CONFIG = "apps/cms/templates/tedix/astro.config.mjs";
// The marketing starter takes its platform plugins from cms.config.mjs.
const MARKETING_TEMPLATE_PLATFORM_CONFIG =
	"apps/cms/templates/marketing/cms.config.mjs";
const CMS_DOC = "docs/engineering/emdash/cms.md";
const SHARED_LOCKED_PLUGIN_FILES = [
	"src/plugins/tedix-seo-aeo/index.ts",
	"src/plugins/tedix-homepage-policy/index.ts",
	"src/lib/tedix-home-validation.ts",
	"src/lib/tedix-home-fields.json",
	"src/lib/tedix-home-copy-keys.json",
	"src/plugins/tedix-tedi-bridge/index.ts",
	"src/plugins/emdash-newsletter/index.ts",
	"src/plugins/tedix-site-builder/index.ts",
	"src/plugins/tedix-site-builder/admin.tsx",
] as const;

// The Landing site keeps its publication checks after moving starters.
const HOMEPAGE_POLICY_PLUGIN: PluginContract = {
	id: HOMEPAGE_POLICY_PLUGIN_ID,
	format: "standard",
	capabilities: ["hooks.content-policy:register"],
	declaredAccess: { content: { policy: {} } },
	settings: [],
	storage: [],
};

const LOCKED_PLUGIN_CONTRACTS: readonly PluginContract[] = [
	HOMEPAGE_POLICY_PLUGIN,
	{
		id: "tedix-seo-aeo",
		format: "standard",
		capabilities: ["content:read"],
		declaredAccess: { content: { read: {} } },
		settings: [],
		storage: [],
	},
	{
		id: "tedix-tedi-bridge",
		format: "standard",
		capabilities: [
			"content:read",
			"taxonomies:read",
			"network:request:unrestricted",
		],
		declaredAccess: {
			content: { read: {} },
			network: { request: {} },
			taxonomies: { read: {} },
		},
		storage: ["deliveries"],
		settings: [
			"tedi.platformApiUrl",
			"tedi.platformApiKey",
			"tedi.id",
			"tedi.domain",
			"tedi.collections",
			"tedi.bridgeDisabled",
		],
	},
	{
		id: "emdash-newsletter",
		format: "standard",
		capabilities: ["content:read", "network:request:unrestricted"],
		declaredAccess: {
			content: { read: {} },
			network: { request: {} },
		},
		storage: ["deliveries", "subscribers"],
		settings: [
			"newsletter.platformApiUrl",
			"newsletter.platformApiKey",
			"newsletter.orgSlug",
			"newsletter.disabled",
			"newsletter.digestCollections",
			"newsletter.digestPageSize",
		],
	},
	{
		id: "tedix-site-builder",
		format: "native",
		capabilities: [],
		declaredAccess: {},
		settings: [],
		storage: [],
	},
] as const;

async function read(path: string): Promise<string> {
	return readFile(path, "utf8");
}

function normalized(values: readonly string[]): string[] {
	return Array.from(new Set(values)).sort();
}

function sameValues(
	actual: readonly string[],
	expected: readonly string[],
): boolean {
	return (
		JSON.stringify(normalized(actual)) === JSON.stringify(normalized(expected))
	);
}

function stable(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
	if (value && typeof value === "object") {
		const object = value as Record<string, unknown>;
		return `{${Object.keys(object)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${stable(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value);
}

function compareDescriptor(
	descriptors: Map<string, PluginDescriptor>,
	contract: PluginContract,
): string[] {
	const { id } = contract;
	const descriptor = descriptors.get(id);
	if (!descriptor) return [`missing ${id}`];

	const failures: string[] = [];
	if (descriptor.format !== contract.format) {
		failures.push(`${id} format=${descriptor.format ?? "<missing>"}`);
	}
	if (!sameValues(descriptor.capabilities, contract.capabilities)) {
		failures.push(
			`${id} capabilities=${JSON.stringify(normalized(descriptor.capabilities))}`,
		);
	}
	if (!sameValues(descriptor.storage, contract.storage)) {
		failures.push(
			`${id} storage=${JSON.stringify(normalized(descriptor.storage))}`,
		);
	}
	if (!sameValues(descriptor.settings, contract.settings)) {
		failures.push(
			`${id} settings=${JSON.stringify(normalized(descriptor.settings))}`,
		);
	}
	return failures;
}

export async function validatePluginTrust() {
	const [starterSource, marketingSource, snapshotSource, cmsDoc] =
		await Promise.all([
			read(TEMPLATE_ASTRO_CONFIG),
			read(MARKETING_TEMPLATE_PLATFORM_CONFIG),
			read(TEMPLATE_SNAPSHOT),
			read(CMS_DOC),
		]);

	const starterDescriptors = extractPluginDescriptors(
		TEMPLATE_ASTRO_CONFIG,
		starterSource,
	);
	const marketingDescriptors = extractPluginDescriptors(
		MARKETING_TEMPLATE_PLATFORM_CONFIG,
		marketingSource,
	);
	const snapshotDescriptors = extractPluginDescriptors(
		"snapshot:astro.config.mjs",
		extractSnapshotFile(snapshotSource, "tedix", "astro.config.mjs"),
	);
	const marketingSnapshotDescriptors = extractPluginDescriptors(
		"snapshot:marketing:cms.config.mjs",
		extractSnapshotFile(snapshotSource, "marketing", "cms.config.mjs"),
	);
	const missingMarketingSnapshotPlugins = SHARED_LOCKED_PLUGIN_FILES.filter(
		(path) => {
			try {
				extractSnapshotFile(snapshotSource, "marketing", path);
				return false;
			} catch {
				return true;
			}
		},
	);
	const starterFailures = LOCKED_PLUGIN_CONTRACTS.flatMap((contract) =>
		compareDescriptor(starterDescriptors, contract),
	);
	const marketingFailures = LOCKED_PLUGIN_CONTRACTS.flatMap((contract) =>
		compareDescriptor(marketingDescriptors, contract),
	);
	const snapshotFailures = LOCKED_PLUGIN_CONTRACTS.flatMap((contract) =>
		compareDescriptor(snapshotDescriptors, contract),
	);
	const marketingSnapshotFailures = LOCKED_PLUGIN_CONTRACTS.flatMap(
		(contract) => compareDescriptor(marketingSnapshotDescriptors, contract),
	);
	const declaredAccessFailures = LOCKED_PLUGIN_CONTRACTS.flatMap((contract) => {
		const derived = capabilitiesToDeclaredAccess(contract.capabilities, []);
		return stable(canonicalizeDeclaredAccess(derived)) ===
			stable(canonicalizeDeclaredAccess(contract.declaredAccess))
			? []
			: [`${contract.id} derives ${stable(derived)}`];
	});

	const checks: Check[] = [
		{
			name: "starter locked plugin grants",
			ok: starterFailures.length === 0 && marketingFailures.length === 0,
			detail:
				starterFailures.length === 0 && marketingFailures.length === 0
					? "both starter configs match the reviewed Tedix plugin trust contract."
					: [...starterFailures, ...marketingFailures].join("; "),
		},
		{
			name: "snapshot locked plugin grants",
			ok:
				snapshotFailures.length === 0 && marketingSnapshotFailures.length === 0,
			detail:
				snapshotFailures.length === 0 && marketingSnapshotFailures.length === 0
					? `${TEMPLATE_SNAPSHOT} embeds the same plugin trust contract for both starters.`
					: [...snapshotFailures, ...marketingSnapshotFailures].join("; "),
		},
		{
			name: "marketing snapshot plugin sources",
			ok: missingMarketingSnapshotPlugins.length === 0,
			detail:
				missingMarketingSnapshotPlugins.length === 0
					? "the marketing snapshot materializes every shared locked-plugin source file."
					: `missing marketing snapshot files: ${missingMarketingSnapshotPlugins.join(", ")}`,
		},
		{
			name: "declaredAccess derivation",
			ok: declaredAccessFailures.length === 0,
			detail:
				declaredAccessFailures.length === 0
					? "Expected structured declaredAccess matches the capabilities Emdash currently accepts in plugin definitions."
					: declaredAccessFailures.join("; "),
		},
		{
			name: "operator docs",
			ok:
				cmsDoc.includes("cms:plugin-trust:validate") &&
				cmsDoc.includes("declaredAccess"),
			detail:
				"docs/engineering/emdash/cms.md should document the plugin trust release gate.",
		},
	];

	return {
		checks,
		ok: checks.every((check) => check.ok),
		plugins: [...LOCKED_PLUGIN_CONTRACTS, HOMEPAGE_POLICY_PLUGIN].map(
			(contract) => ({
				id: contract.id,
				capabilities: contract.capabilities,
				declaredAccess: contract.declaredAccess,
				storage: contract.storage,
			}),
		),
	};
}
