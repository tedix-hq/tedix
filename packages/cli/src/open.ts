import { spawnSync } from "node:child_process";
import { DEFAULT_OS_ORIGIN } from "./os-config";
import { looksLikeUuid } from "./shared";

export function openUsage(): string {
	return `Tedix Open

Open a Work Item or run in Tedix OS. The Tedix app opens the page when it is
installed; otherwise your browser does.

Usage:
  tedix open <work-item-id>
  tedix open work <work-item-id>
  tedix open run <run-id>

Options:
  --print                     Print the page address instead of opening it
  --organization <org>        Open the page in this organization
  -h, --help                  Show this help

The organization comes from --organization or TEDIX_ORGANIZATION. Without
one, os.tedix.dev opens the page in the organization you used last.
TEDIX_OS_URL points at another Tedix OS, such as http://localhost:3030.
`;
}

export type OpenTarget = { kind: "work" | "run"; id: string };

const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `tedix open <uuid>`, `tedix open work <uuid>` or `tedix open run <id>`. */
export function parseOpenTarget(args: readonly string[]): OpenTarget {
	const named = args[0] === "work" || args[0] === "run";
	const kind: OpenTarget["kind"] = args[0] === "run" ? "run" : "work";
	const [id, ...extra] = named ? args.slice(1) : args;
	if (!id || extra.length) throw new Error("Usage: tedix open [work|run] <id>");
	if (kind === "work" && !looksLikeUuid(id))
		throw new Error(`"${id}" is not a Work Item id; pass its full UUID`);
	if (kind === "run" && !RUN_ID.test(id))
		throw new Error(`"${id}" is not a run id`);
	return { kind, id };
}

/** The organization's slug from a slug or an `org_<slug>` id. */
export function organizationSlug(
	value: string | undefined,
): string | undefined {
	const slug = value?.trim().replace(/^org_/, "");
	return slug && SLUG.test(slug) ? slug : undefined;
}

/**
 * Tedix OS lives at `<slug>.os.tedix.dev`; `os.tedix.dev` opens the
 * organization used last. TEDIX_OS_URL wins, for a local or other Tedix OS.
 */
export function osOrigin(
	organization: string | undefined,
	env: NodeJS.ProcessEnv,
): string {
	const slug = organizationSlug(organization);
	const override = env.TEDIX_OS_URL?.trim();
	if (slug && !override) return `https://${slug}.os.tedix.dev`;
	const url = URL.parse(override || DEFAULT_OS_ORIGIN);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
		url?.hostname ?? "",
	);
	if (
		!url ||
		url.username ||
		url.password ||
		!(url.protocol === "https:" || (url.protocol === "http:" && loopback))
	)
		throw new Error(
			"TEDIX_OS_URL must be an https:// address, or http:// on localhost",
		);
	return url.origin;
}

export function osPageUrl(target: OpenTarget, origin: string): string {
	const section = target.kind === "work" ? "items" : "runs";
	return new URL(`/work/${section}/${encodeURIComponent(target.id)}`, origin)
		.href;
}

/**
 * The Tedix app's link for the same page, read by `workLinkPage` in
 * apps/desktop/src/navigation.ts. Only Tedix Cloud pages have one: the app
 * never loads another site in its main window.
 */
export function desktopLink(
	target: OpenTarget,
	origin: string,
): string | undefined {
	const host = URL.parse(origin)?.host ?? "";
	const match = /^(?:([a-z0-9-]+)\.)?os\.tedix\.dev$/.exec(host);
	if (!match || !origin.startsWith("https://")) return undefined;
	const link = new URL("tedix://work");
	link.searchParams.set(target.kind === "work" ? "item" : "run", target.id);
	if (match[1]) link.searchParams.set("org", match[1]);
	return link.href;
}

type Run = (
	command: string,
	args: string[],
) => { status: number | null; stdout?: string };

// A launcher that stays in the foreground (some xdg-open setups) must not
// block the caller, such as a login waiting for its browser callback.
const LAUNCH_TIMEOUT_MS = 5_000;

const run: Run = (command, args) => {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		timeout: LAUNCH_TIMEOUT_MS,
	});
	return { status: result.status, stdout: result.stdout };
};

/** Whether this computer has the Tedix app registered for `tedix://` links. */
export function hasDesktopApp(
	platform: NodeJS.Platform = process.platform,
	exec: Run = run,
): boolean {
	try {
		if (platform === "darwin")
			return exec("open", ["-Ra", "Tedix"]).status === 0;
		if (platform === "win32")
			return (
				exec("reg", ["query", "HKCU\\Software\\Classes\\tedix"]).status === 0
			);
		const handler = exec("xdg-mime", [
			"query",
			"default",
			"x-scheme-handler/tedix",
		]);
		return handler.status === 0 && Boolean(handler.stdout?.trim());
	} catch {
		return false;
	}
}

/** Hands the address to the system without a shell, so `&` stays in it. */
export function openWithSystem(
	url: string,
	platform: NodeJS.Platform = process.platform,
	exec: Run = run,
): boolean {
	try {
		const [command, args] =
			platform === "darwin"
				? ["open", [url]]
				: platform === "win32"
					? ["rundll32", ["url.dll,FileProtocolHandler", url]]
					: ["xdg-open", [url]];
		return exec(command, args).status === 0;
	} catch {
		return false;
	}
}

export interface OpenDeps {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	exec?: Run;
	write?: (line: string) => void;
	error?: (line: string) => void;
}

/** Runs `tedix open`; returns the exit code. */
export function runOpen(
	args: readonly string[],
	options: { organization?: string; print?: boolean },
	deps: OpenDeps = {},
): number {
	const env = deps.env ?? process.env;
	const write = deps.write ?? ((line) => console.log(line));
	const error = deps.error ?? ((line) => console.error(line));
	const target = parseOpenTarget(args);
	if (
		options.organization !== undefined &&
		!organizationSlug(options.organization)
	) {
		error("--organization must be an organization slug or org_<slug> id");
		return 1;
	}
	const origin = osOrigin(options.organization ?? env.TEDIX_ORGANIZATION, env);
	const page = osPageUrl(target, origin);
	if (options.print) {
		write(page);
		return 0;
	}
	const link = desktopLink(target, origin);
	if (link && hasDesktopApp(deps.platform, deps.exec)) {
		if (openWithSystem(link, deps.platform, deps.exec)) {
			write(`Opened ${page} in the Tedix app.`);
			return 0;
		}
	}
	if (openWithSystem(page, deps.platform, deps.exec)) {
		write(`Opened ${page} in your browser.`);
		return 0;
	}
	error(`Could not open a browser. Open this address:\n${page}`);
	return 1;
}
