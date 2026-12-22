import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = join(
	fileURLToPath(new URL(".", import.meta.url)),
	"..",
);

export type ScanRoot = {
	readonly key: string;
	readonly dir: string;
	readonly extensions: readonly string[];
	readonly excludes: readonly RegExp[];
};

const COMMON_EXCLUDES = [
	/\/node_modules\//,
	/\/dist\//,
	/\.d\.ts$/,
	/\.stories\.[jt]sx?$/,
	/\.test\.(?:browser\.)?[jt]sx?$/,
] as const;

export const SCAN_ROOTS: readonly ScanRoot[] = [
	{
		key: "os",
		dir: join(REPO_ROOT, "apps/os/src"),
		extensions: [".ts", ".tsx"],
		excludes: COMMON_EXCLUDES,
	},
	{
		key: "cms-runtime",
		dir: join(REPO_ROOT, "apps/cms-runtime/src"),
		extensions: [".ts", ".tsx"],
		excludes: COMMON_EXCLUDES,
	},
];

/*
 * The Tailwind v4 palette family names. `black`, `white`, and `transparent` are
 * deliberately absent — they carry no palette step and `bg-white`, `text-black`,
 * and `ring-transparent` stay legal under Kumo's rule 1.
 */
export const TAILWIND_COLOR_FAMILIES = new Set([
	"amber",
	"blue",
	"cyan",
	"emerald",
	"fuchsia",
	"gray",
	"green",
	"indigo",
	"lime",
	"neutral",
	"orange",
	"pink",
	"purple",
	"red",
	"rose",
	"sky",
	"slate",
	"stone",
	"teal",
	"violet",
	"yellow",
	"zinc",
]);

export type Finding =
	| { kind: "palette"; line: number; text: string }
	| { kind: "invalid-token"; line: number; text: string };
