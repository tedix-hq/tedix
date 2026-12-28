import { computer } from "./computer";
import {
	ListMcpAuthorizationsResultSchema,
	ListMcpSignInsResultSchema,
	type McpAuthorization,
	type McpSignIn,
} from "@tedix/api-contract/schemas/mcp-grant";
import {
	allowsTasks,
	type CliAuthStatus,
	type CliProfile,
	CONNECT_URL,
	hasStoredProfileLogin,
	parseAuthStatus,
	profileArgs,
	savedProfiles,
	sharedProfile,
} from "./cli-profiles";
import { readRunners } from "./runners-file";
import { finishLoginRecovery, loginAlerts } from "./setup-login-recovery";
import {
	cancelled,
	changed,
	safe,
	saveSettings,
	settings,
	steps,
	stops,
	tedix,
} from "./setup-runtime";
import { chatGptPlugin } from "./tool-connection";
import { findTedix, lastLine } from "./shell";

export let signedIn = false;
/** False when the person approved less than Run tasks for this sign-in. */
export let tasksAllowed = true;
export let loginIdentity = "";
export let profiles: CliProfile[] = [];
export let activeProfile: CliProfile | undefined;

export let serverGrants: McpAuthorization[] | undefined;
export let grantIdentity = "";
/** When the server last answered; a failed read keeps that answer this long. */
let grantsReadAt = 0;
const GRANTS_KEPT_MS = 5 * 60_000;
/** This Mac's own sign-in claims per agent host, from `setup agents --sign-ins`. */
type LocalSignIn = { revision: string; clientId: string; consentId: string };
export let localSignIns: Record<string, LocalSignIn[]> = {};

const osSlug = (host: string | undefined) =>
	/^([a-z0-9-]+)\.os\.tedix\.dev$/.exec(host ?? "")?.[1];

function authStatus(workspace?: string) {
	return tedix(
		[
			...(workspace ? ["--workspace", workspace] : []),
			"auth",
			"status",
			"--json",
		],
		{ timeoutMs: 20_000 },
	).then((result) => parseAuthStatus(result.output));
}

export async function readSignIn(
	workspace?: string,
	slug?: string,
): Promise<void> {
	const status = await authStatus(workspace);
	const runners = readRunners().filter((runner) => runner.enabled);
	const otherNames = workspace
		? []
		: [
				...new Set([
					...(status.workspaces ?? [])
						.filter(
							(row): row is { name: string; mcpUrl: string } =>
								typeof row.name === "string" &&
								row.name.length > 0 &&
								typeof row.mcpUrl === "string" &&
								row.name !== status.workspace &&
								sharedProfile({ mcpUrl: row.mcpUrl }),
						)
						.map((row) => row.name),
					...runners.flatMap((runner) =>
						runner.workspace && runner.workspace !== status.workspace
							? [runner.workspace]
							: [],
					),
				]),
			];
	const otherStatuses = await Promise.all(
		otherNames.map((name) => authStatus(name)),
	);
	const statuses = new Map<string, CliAuthStatus>([
		...(status.workspace ? [[status.workspace, status] as const] : []),
		...otherStatuses.flatMap((item) =>
			item.workspace ? [[item.workspace, item] as const] : [],
		),
	]);
	const available = [
		...savedProfiles(status),
		...otherStatuses.flatMap((item) =>
			savedProfiles(item).filter((profile) => sharedProfile(profile)),
		),
	];
	const byOrg = new Map<string, CliProfile>();
	const sharedByOrg = new Map<string, CliProfile>();
	for (const profile of available) {
		if (sharedProfile(profile) && !sharedByOrg.has(profile.org))
			sharedByOrg.set(profile.org, profile);
		const prior = byOrg.get(profile.org);
		if (
			!prior ||
			(!sharedProfile(profile) &&
				(sharedProfile(prior) ||
					profile.name === workspace ||
					profile.name === profile.org.replace(/^org_/, "")))
		)
			byOrg.set(profile.org, profile);
	}
	const { organization: preferred, host } = settings();
	const hostSlug = slug ?? osSlug(host);
	const fromHost = available.find(
		(profile) =>
			(!sharedProfile(profile) && profile.name === hostSlug) ||
			profile.org === `org_${hostSlug}`,
	);
	const current =
		available.find(
			(profile) =>
				profile.name === status.workspace &&
				hasStoredProfileLogin(status, profile),
		) ??
		available.find((profile) => {
			const known = statuses.get(profile.name);
			return Boolean(known && hasStoredProfileLogin(known, profile));
		}) ??
		available.find((profile) => profile.name === status.workspace);
	const target = workspace
		? current?.org
		: slug
			? fromHost?.org
			: preferred || fromHost?.org || current?.org;
	let selected = target ? byOrg.get(target) : undefined;
	let selectedStatus = selected
		? (statuses.get(selected.name) ?? (await authStatus(selected.name)))
		: status;
	if (
		selected &&
		target &&
		!sharedProfile(selected) &&
		!hasStoredProfileLogin(selectedStatus, selected)
	) {
		const fallback = sharedByOrg.get(target);
		const fallbackStatus = fallback ? statuses.get(fallback.name) : undefined;
		if (
			fallback &&
			fallbackStatus &&
			hasStoredProfileLogin(fallbackStatus, fallback)
		) {
			byOrg.set(target, fallback);
			selected = fallback;
			selectedStatus = fallbackStatus;
		}
	}
	const login = selectedStatus.storedLogin;
	if (!workspace) {
		if (selectedStatus.workspace)
			statuses.set(selectedStatus.workspace, selectedStatus);
		const relevant = new Set([
			...runners.map((runner) => runner.workspace ?? status.workspace),
			selected?.name ?? status.workspace,
		]);
		for (const name of loginAlerts.keys())
			if (status.workspace && !relevant.has(name)) loginAlerts.delete(name);
		for (const [name, item] of statuses) {
			if (!relevant.has(name)) continue;
			if (item.renewalInProgress) continue;
			const state = item.signInState;
			if (
				state === "expiring" ||
				(state === "needs-sign-in" && item.signInReason)
			) {
				loginAlerts.set(name, {
					workspace: name,
					state,
					expiresAt: item.signInExpiresAt,
				});
			} else if (state) {
				loginAlerts.delete(name);
			}
		}
	}
	profiles = [...byOrg.values()];
	activeProfile = selected;
	signedIn = selected ? hasStoredProfileLogin(selectedStatus, selected) : false;
	tasksAllowed = !signedIn || allowsTasks(selectedStatus);
	loginIdentity = signedIn
		? (login?.accessToken?.sub ?? login?.loginId ?? "")
		: "";
	const { repo, organizationRepos } = settings();
	if (signedIn && selected && repo !== undefined) {
		saveSettings({
			repo: undefined,
			organizationRepos: { [selected.org]: repo, ...organizationRepos },
		});
	}
}

export const organization = () => activeProfile?.org ?? "";

export function scopeArgs(): string[] {
	return signedIn && activeProfile ? profileArgs(activeProfile) : [];
}

/** This Mac's stored sign-in claims for one host, or every host when unset. */
export async function readLocalSignIns(
	filesOnly: boolean,
	host?: string,
): Promise<Record<string, LocalSignIn[]>> {
	if (!findTedix()) return {};
	const result = await tedix(
		[
			...scopeArgs(),
			"setup",
			"agents",
			"--sign-ins",
			"--json",
			...(filesOnly ? ["--files-only"] : []),
			...(host ? [`--${host}`] : []),
		],
		{ timeoutMs: 30_000 },
	);
	if (!result.ok) return {};
	try {
		const parsed = JSON.parse(result.output) as {
			hosts?: { host: string; signIns?: LocalSignIn[] }[];
		};
		return Object.fromEntries(
			(parsed.hosts ?? []).map((entry) => [entry.host, entry.signIns ?? []]),
		);
	} catch {
		return {};
	}
}

/** Finds the Connect code-mode callable for one reviewed endpoint. */
async function connectCallable(
	query: string,
	sourceRef: string,
): Promise<string | undefined> {
	const org = organization();
	if (!signedIn || !org) return;
	const discovery = await tedix(
		[
			...scopeArgs(),
			"code",
			`async () => await discover.search({query: ${JSON.stringify(query)}, limit: 5, includeMetadata: true})`,
			"--json",
		],
		{ timeoutMs: 30_000 },
	);
	if (!discovery.ok) return;
	const listed = JSON.parse(discovery.output);
	const rows = listed.results;
	const tool = rows?.find(
		(row: { authorized?: boolean; schemaFreshness?: { sourceRef?: string } }) =>
			row.authorized === true && row.schemaFreshness?.sourceRef === sourceRef,
	);
	if (!tool || !/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(tool.callable))
		return;
	return tool.callable;
}

/**
 * A Code Mode result without the run's own fields, such as
 * completionEvidence, which the tool's strict result schema does not know.
 */
function codeResult(output: string): unknown {
	const parsed = JSON.parse(output) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		return parsed;
	const { completionEvidence: _evidence, ...result } = parsed as Record<
		string,
		unknown
	>;
	return result;
}

async function callConnect(callable: string, input: unknown): Promise<unknown> {
	const org = organization();
	if (!signedIn || !org) return;
	const source = `async () => await ${callable}(${JSON.stringify(input)})`;
	const result = await tedix([...scopeArgs(), "code", source, "--json"], {
		timeoutMs: 30_000,
	});
	if (!result.ok) return;
	return codeResult(result.output);
}

/**
 * Ends the sign-ins a fresh Connect replaced: claims this host held before
 * sign-in whose revision the new token no longer carries.
 */
export async function revokeReplacedSignIns(
	claims: LocalSignIn[],
): Promise<number> {
	const [listCallable, revokeCallable] = await Promise.all([
		connectCallable("list_mcp_sign_ins", "organizations/listMcpSignIns"),
		connectCallable("revoke_mcp_sign_in", "organizations/revokeMcpSignIn"),
	]);
	if (!listCallable || !revokeCallable) return 0;
	const items: McpSignIn[] = [];
	const limit = 100;
	// Read before revoking so removals don't shift rows past the next offset.
	for (let offset = 0; offset <= 10_000; offset += limit) {
		const page = ListMcpSignInsResultSchema.parse(
			await callConnect(listCallable, { limit, offset }),
		);
		items.push(...page.items);
		if (!page.hasMore) break;
	}
	let revoked = 0;
	for (const claim of claims) {
		const item = items.find(
			(row) =>
				row.clientId === claim.clientId && row.revision === claim.revision,
		);
		if (!item) continue;
		try {
			await callConnect(revokeCallable, {
				mcpServerId: item.mcpServerId,
				clientId: item.clientId,
				revision: item.revision,
			});
			revoked += 1;
		} catch {
			/* A failed revoke leaves the old sign-in to expire on its own. */
		}
	}
	return revoked;
}

export function chatGptStatus() {
	const now = Date.now();
	if (
		!signedIn ||
		!serverGrants ||
		grantIdentity !== `${loginIdentity}:${organization()}` ||
		now - grantsReadAt > GRANTS_KEPT_MS
	)
		return { status: "ChatGPT sign-in unverified" };
	return {
		...chatGptPlugin(serverGrants, organization(), now),
		checkedAt: grantsReadAt,
	};
}

/**
 * Reads the server's sign-ins for this organization. The last answer stays
 * while the read runs (it can take 30 seconds) and through a failed read for
 * up to five minutes, so one brief outage does not flag every agent; after
 * that a stale grant is never reported as current.
 */
export async function readConnectionGrants(): Promise<true | undefined> {
	let read = false;
	const org = organization();
	const identity = `${loginIdentity}:${org}`;
	const selectors = scopeArgs();
	try {
		if (!signedIn || !org) return;
		const local = await readLocalSignIns(true);
		const discovery = await tedix(
			[
				...selectors,
				"code",
				'async () => await discover.search({query: "list_mcp_authorizations", limit: 5, includeMetadata: true})',
				"--json",
			],
			{ timeoutMs: 30_000 },
		);
		if (!discovery.ok) return;
		const listed = JSON.parse(discovery.output);
		const rows = listed.results;
		const tool = rows?.find(
			(row: {
				authorized?: boolean;
				schemaFreshness?: { sourceRef?: string };
			}) =>
				row.authorized === true &&
				row.schemaFreshness?.sourceRef ===
					"organizations/listMcpAuthorizations",
		);
		if (!tool || !/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(tool.callable))
			return;
		const source = `async () => await ${tool.callable}({resourceUrl: ${JSON.stringify(CONNECT_URL)}, limit: 50, offset: 0})`;
		const result = await tedix([...selectors, "code", source, "--json"], {
			timeoutMs: 30_000,
		});
		if (!result.ok) return;
		const data = ListMcpAuthorizationsResultSchema.parse(
			codeResult(result.output),
		);
		if (identity === `${loginIdentity}:${organization()}` && !data.hasMore) {
			serverGrants = data.items;
			grantIdentity = identity;
			localSignIns = local;
			grantsReadAt = Date.now();
			read = true;
			return true;
		}
	} catch {
		// Cleared below.
	} finally {
		if (!read && Date.now() - grantsReadAt > GRANTS_KEPT_MS) {
			serverGrants = undefined;
			localSignIns = {};
		}
	}
}

function classifySignIn(output: string): string {
	const reason = lastLine(safe(output));
	// The command-line tool reached Tedix and refused what came back. Earlier
	// output lines may still mention a network problem it recovered from.
	if (/Credentials were not saved/i.test(reason))
		return `Tedix did not accept this sign-in. (${reason})`;
	if (
		/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|offline/i.test(
			output,
		)
	)
		return `Tedix could not be reached. Check your internet connection. (${reason})`;
	if (/denied|refused|rejected|cancel/i.test(output))
		return `The sign-in was not approved in the browser. (${reason})`;
	return reason || "The sign-in did not finish.";
}

/**
 * Chosen permissions the latest Tedix sign-in on this Mac went on without,
 * one sentence per organization. The command-line tool prints them while the
 * browser is open; they stay here, whichever button started the sign-in and
 * however the rest of it ends, until the next sign-in starts.
 */
export let signInLeftOut = "";

function noteLeftOut(text: string): void {
	const notices = safe(text).match(/^.+? does not offer .*?\)\./gm);
	if (!notices) return;
	const fresh = notices.filter((notice) => !signInLeftOut.includes(notice));
	if (!fresh.length) return;
	signInLeftOut = [signInLeftOut, ...new Set(fresh)].filter(Boolean).join(" ");
	changed();
}

export async function signInOnMac(
	key: string,
	say: (line: string) => void,
	target?: { org?: string; slug?: string; workspace?: string },
): Promise<string> {
	signInLeftOut = "";
	say(`Finish authorizing this ${computer} in your browser…`);
	const recovering =
		target?.workspace &&
		loginAlerts.get(target.workspace)?.state === "needs-sign-in";
	const result = await tedix(
		target?.workspace ? ["login", "--workspace", target.workspace] : ["login"],
		{
			env: {
				TEDIX_DESKTOP_APP: "1",
				TEDIX_DESKTOP_RECONNECT: target?.workspace ? "1" : "",
			},
			onLine: (line) => {
				noteLeftOut(line);
				say(line);
			},
			onStart: (stop) => {
				stops[key] = stop;
			},
			timeoutMs: 15 * 60_000,
		},
	);
	noteLeftOut(result.output);
	if (!result.ok) throw new Error(classifySignIn(result.output));
	if (cancelled.has(key)) throw new Error("Authorization cancelled.");
	if (target?.workspace) {
		const updated = await authStatus(target.workspace);
		if (
			updated.wouldUse !== "stored-login" ||
			updated.signInState === "needs-sign-in"
		)
			throw new Error(
				`This ${computer} could not confirm the new sign-in. Try again.`,
			);
		finishLoginRecovery(target.workspace, Boolean(recovering));
		delete stops[key];
		delete steps[key]!.address;
		return `This ${computer} is signed in again.`;
	}
	const workspace = / to workspace "([^"\r\n]+)" \(/.exec(result.output)?.[1];
	if (!workspace)
		throw new Error(
			"The command-line tool did not report a saved sign-in. Try again.",
		);
	await readSignIn(workspace);
	const profile = activeProfile;
	if (
		!signedIn ||
		!profile ||
		sharedProfile(profile) ||
		(target?.org && profile.org !== target.org) ||
		(target?.slug && profile.name !== target.slug)
	) {
		await readSignIn();
		throw new Error(
			`This ${computer} needs a sign-in for the chosen organization. Update the command-line tool if the problem continues.`,
		);
	}
	saveSettings({ organization: profile.org });
	delete stops[key];
	delete steps[key]!.address;
	changed();
	const noTasks = tasksAllowed
		? ""
		: " It can't do tasks yet, because the access you approved doesn't include Run tasks. To change that, turn on tasks for an agent here and choose Run tasks on both pages in your browser.";
	return `This ${computer} is authorized for ${profile.name}.${noTasks}`;
}

/**
 * Reuse a saved CLI grant for a one-time Desktop sign-in code sealed to `key`.
 * The CLI credential stays in the CLI.
 */
export async function appSignInCode(
	origin: string,
	key: string,
): Promise<string> {
	const slug = osSlug(new URL(origin).host);
	await readSignIn(undefined, slug);
	if (!signedIn || !activeProfile)
		throw new Error("the command-line tool is not signed in");
	const workspace = activeProfile.name;
	const result = await tedix(
		["--workspace", workspace, "auth", "--", "app-sign-in", origin, key],
		{ timeoutMs: 60_000 },
	);
	const code = result.output
		.split("\n")
		.map((line) => line.trim())
		.findLast((line) => /^[A-Za-z0-9_-]{78,}$/.test(line));
	if (!result.ok || !code)
		throw new Error(lastLine(safe(result.output)) || "no code");
	return code;
}
