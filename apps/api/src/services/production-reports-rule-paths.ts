import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import { TenantToolPolicyBoundDescriptorSchema } from "@tedix/api-contract/schemas/tenant-tool-policy";
import {
	listMountPathApps,
	listRuleMountPaths,
} from "@tedix/db/queries/rule-mount-path-report";
import { resourceGenerationDigest } from "../rpc/routers/native-rpc-mount";
import { currentProbeProfile } from "../rpc/routers/profile-mount-identity";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

const MAX_ROWS = 200;

function appIds(...paths: unknown[]): string[] {
	return [
		...new Set(
			paths
				.flatMap((path) => (Array.isArray(path) ? path : []))
				.filter((id): id is string => typeof id === "string"),
		),
	];
}

/**
 * Which stored rules and profiles go through each app, and how many of them the
 * API no longer accepts: an app edit advances its generation, so the digest
 * saved at review differs from today's.
 */
export async function runRuleMountPaths(
	input: ProductionReportRunInput,
): Promise<ProductionReportRun> {
	const { context } = input;
	const found = await listRuleMountPaths(context.db, { limit: MAX_ROWS + 1 });
	let complete =
		found.rules.length <= MAX_ROWS && found.profiles.length <= MAX_ROWS;
	const total = {
		rules: 0,
		rulesNotMatching: 0,
		profiles: 0,
		profilesNotMatching: 0,
		withoutPath: 0,
	};
	const perApp = new Map<string, Omit<typeof total, "withoutPath">>();
	const add = (
		kind: "rules" | "profiles",
		path: string[],
		matches: boolean,
	) => {
		if (path.length === 0) total.withoutPath += 1;
		const counts = path.map((id) => {
			const existing = perApp.get(id) ?? {
				rules: 0,
				rulesNotMatching: 0,
				profiles: 0,
				profilesNotMatching: 0,
			};
			perApp.set(id, existing);
			return existing;
		});
		for (const count of [total, ...counts]) {
			count[kind] += 1;
			if (!matches) count[`${kind}NotMatching`] += 1;
		}
	};

	const profileMatches = async (organizationId: string, id: string) =>
		(await currentProbeProfile(context, organizationId, id)) !== null;
	for (const rule of found.rules.slice(0, MAX_ROWS)) {
		if (Date.now() >= input.deadline) {
			complete = false;
			break;
		}
		const parsed = TenantToolPolicyBoundDescriptorSchema.safeParse(
			rule.descriptor,
		);
		const matches =
			parsed.success &&
			(await resourceGenerationDigest(context, parsed.data.mount)) ===
				rule.generationDigest &&
			(!("profileId" in parsed.data) ||
				(await profileMatches(rule.organizationId, parsed.data.profileId)));
		add("rules", appIds(rule.path), matches);
	}
	for (const profile of found.profiles.slice(0, MAX_ROWS)) {
		if (Date.now() >= input.deadline) {
			complete = false;
			break;
		}
		add(
			"profiles",
			appIds(profile.path, profile.probePath),
			await profileMatches(profile.organizationId, profile.id),
		);
	}

	const apps = perApp.size
		? await listMountPathApps(context.db, [...perApp.keys()])
		: [];
	const byId = new Map(apps.map((app) => [app.id, app]));
	const rows: ProductionReportRow[] = [...perApp].map(([id, counts]) => ({
		check: "app",
		app: byId.get(id)?.slug ?? "(deleted app)",
		stillLabelled: byId.get(id)?.labelled ?? false,
		...counts,
	}));
	return {
		rows: [{ check: "total", ...total }, ...rows],
		complete,
		nextCursor: null,
		store: "postgres",
	};
}
