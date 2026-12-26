import { getDescopeManagement } from "../../../lib/descope-management";
import type { BaseContext } from "../../orpc";

type ListContext = Pick<BaseContext, "env" | "waitUntil">;

/** How long one edge location may show the saved list. */
const KEEP_SECONDS = 300;
/** A saved list older than this is still shown, and read again for the next page. */
const REFRESH_AFTER_MS = 30_000;

/** What pages show of a provider; anything else Descope returns is not saved. */
const SHOWN_FIELDS = [
	"id",
	"name",
	"description",
	"logo",
	"clientId",
	"discoveryUrl",
	"authorizationUrl",
	"authorizationUrlParams",
	"tokenUrl",
	"defaultScopes",
	"useDcr",
	"dcrUrl",
] as const;

const loadApps = (env: CloudflareEnv) =>
	getDescopeManagement(
		env,
		true,
	).management.outboundApplication.loadAllApplications();

type ProviderApps = Awaited<ReturnType<typeof loadApps>>;
type ProviderApp = NonNullable<ProviderApps["data"]>[number];

function savedList(env: CloudflareEnv) {
	const edge = typeof caches === "undefined" ? undefined : caches.default;
	const key = new Request(
		`https://connection-providers.invalid/${encodeURIComponent(env.DESCOPE_PROJECT_ID)}`,
	);
	return edge && { edge, key };
}

async function loadAndSave({ env, waitUntil }: ListContext) {
	const response = await loadApps(env);
	const saved = savedList(env);
	if (saved && waitUntil && response.ok && response.data) {
		const apps = response.data.map((app) =>
			Object.fromEntries(SHOWN_FIELDS.map((field) => [field, app[field]])),
		);
		waitUntil(
			saved.edge
				.put(
					saved.key,
					Response.json(
						{ readAt: Date.now(), apps },
						{ headers: { "Cache-Control": `max-age=${KEEP_SECONDS}` } },
					),
				)
				.catch(() => undefined),
		);
	}
	return response;
}

/**
 * Every provider of the sign-in project, for pages that only show them. The
 * list is the same for all organizations and Descope takes 0.3 to 3 seconds to
 * return it. `mustInclude` names providers the organization created itself: a
 * list saved before one of them existed is not used.
 */
export async function loadShownProviderApps(
	context: ListContext,
	mustInclude: Promise<readonly string[]>,
): Promise<Pick<ProviderApps, "ok" | "data">> {
	const saved = savedList(context.env);
	const [hit, ids] = await Promise.all([
		saved?.edge
			.match(saved.key)
			.then((found) => found?.json<{ readAt: number; apps: ProviderApp[] }>())
			.catch(() => undefined),
		mustInclude,
	]);
	const shown = new Set(hit?.apps.map((app) => app.id));
	if (!hit || ids.some((id) => !shown.has(id))) return loadAndSave(context);
	if (Date.now() - hit.readAt > REFRESH_AFTER_MS)
		context.waitUntil?.(loadAndSave(context).catch(() => undefined));
	return { ok: true, data: hit.apps };
}

/** Call after changing a provider, so the next page here reads the new list. */
export async function forgetShownProviderApps(env: CloudflareEnv) {
	const saved = savedList(env);
	await saved?.edge.delete(saved.key).catch(() => false);
}
