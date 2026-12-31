import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type ComputerLimits,
	ComputerLimitsSchema,
	DEFAULT_COMPUTER_LIMITS,
} from "@tedix/api-contract/schemas/computer-limits";

export function tedixConfigDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

/** A copy that no runner refreshed for this long belongs to an organization that left. */
const STALE_MS = 7 * 24 * 60 * 60_000;

/** One store per OS account: runners with different config folders share the limits. */
const machineStore = () =>
	process.env.TEDIX_TEST_MACHINE_ADMISSION_DIR ??
	join(homedir(), ".tedix", "machine-admission");
const limitsDir = (store: string) => join(store, "computer-limits");

/**
 * Keeps the limits last read from an organization's runner policy, one file
 * per organization this computer works for, for the time the policy cannot be
 * read. Every policy read refreshes it.
 */
export function saveComputerLimits(
	scope: { workspace: string; organization: string },
	limits: ComputerLimits | null | undefined,
	store = machineStore(),
) {
	const name = createHash("sha256")
		.update(JSON.stringify([scope.workspace, scope.organization]))
		.digest("hex")
		.slice(0, 32);
	const path = join(limitsDir(store), `${name}.json`);
	mkdirSync(limitsDir(store), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(limits ?? {})}\n`, {
		mode: 0o600,
	});
	renameSync(temporary, path);
}

function savedLimits(store: string): ComputerLimits[] {
	let names: string[];
	try {
		names = readdirSync(limitsDir(store));
	} catch {
		return [];
	}
	return names.flatMap((name) => {
		if (!name.endsWith(".json")) return [];
		const path = join(limitsDir(store), name);
		try {
			if (Date.now() - statSync(path).mtimeMs > STALE_MS) return [];
			const parsed = ComputerLimitsSchema.safeParse(
				JSON.parse(readFileSync(path, "utf8")),
			);
			return parsed.success ? [parsed.data] : [];
		} catch {
			return [];
		}
	});
}

type Limits = Required<Omit<ComputerLimits, "cleanup">> & {
	cleanup: Required<NonNullable<ComputerLimits["cleanup"]>>;
};

/**
 * The limits for this computer. When it works for several organizations the
 * most careful value set by any of them counts.
 */
export function readComputerLimits(store = machineStore()): Limits {
	const saved = savedLimits(store);
	const pick = <T extends object>(
		rows: readonly T[],
		defaults: { readonly [K in keyof T]-?: number },
		lowest: readonly (keyof T)[],
	) =>
		Object.fromEntries(
			Object.entries(defaults).map(([key, fallback]) => {
				const set = rows.flatMap((row) => {
					const value = row[key as keyof T];
					return typeof value === "number" ? [value] : [];
				});
				if (!set.length) return [key, fallback];
				return [
					key,
					lowest.includes(key as keyof T) ? Math.min(...set) : Math.max(...set),
				];
			}),
		) as { [K in keyof T]-?: number };
	const { cleanup, ...defaults } = DEFAULT_COMPUTER_LIMITS;
	const limits = pick<Omit<ComputerLimits, "cleanup">>(saved, defaults, [
		"maxRuns",
	]);
	const cleaning = pick<NonNullable<ComputerLimits["cleanup"]>>(
		saved.flatMap((row) => (row.cleanup ? [row.cleanup] : [])),
		cleanup,
		["spareDependenciesGB", "maxItemsPerPass"],
	);
	// Cleaning up only after new Work is already held would start too late.
	const startBelowGB = Math.max(cleaning.startBelowGB, limits.minFreeDiskGB);
	return {
		...limits,
		cleanup: {
			...cleaning,
			startBelowGB,
			stopAboveGB: Math.max(cleaning.stopAboveGB, startBelowGB),
		},
	};
}

/** Free disk in bytes below which this computer takes no new Work. */
export const minFreeDiskBytes = () => readComputerLimits().minFreeDiskGB * 1e9;
