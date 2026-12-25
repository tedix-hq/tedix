import { utcDateSlug } from "./workspace";
import type { RuntimeRequestHost } from "./runtime-request-host";

export async function readDailyLog(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "state" | "env">,
	url: URL,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	// Ops probe: read a daily-log file straight from the per-tedi CF
	// Artifacts repo. The log holds chat text, so `/debug/*` is refused
	// above for anyone but a service-binding caller.
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	await host.ensureIdentity(hints);
	const { tediId, slug } = host.state;
	if (!tediId) return new Response("no tediId", { status: 412 });
	const artifacts = host.env.ARTIFACTS;
	if (!artifacts) return new Response("no ARTIFACTS binding", { status: 412 });
	const date = url.searchParams.get("date") ?? utcDateSlug(Date.now());
	const { readFileFromExistingRepo } = await import("./artifacts-git-read");
	const path = `workspace/daily/${date}.md`;
	const content = await readFileFromExistingRepo(
		artifacts,
		host.env.CF_ACCOUNT_ID,
		"tedix-prod",
		tediId,
		path,
	);
	if (content == null)
		return Response.json(
			{ ok: false, path, error: "not_found" },
			{ status: 404 },
		);
	return Response.json({ ok: true, tediId, slug, path, content });
}

export async function flushDailyLog(
	host: Pick<RuntimeRequestHost, "ensureIdentity" | "onDailyLogFlush" | "ctx">,
	hints: ReturnType<RuntimeRequestHost["hintsFromHeaders"]>,
	adminAuthorized: () => Promise<boolean>,
): Promise<Response> {
	if (!(await adminAuthorized()))
		return new Response("Forbidden", { status: 403 });
	await host.ensureIdentity(hints);
	await host.onDailyLogFlush();
	return Response.json({
		ok: true,
		pending: [...host.ctx.storage.kv.list({ prefix: "memory:daily:entry:" })]
			.length,
	});
}
