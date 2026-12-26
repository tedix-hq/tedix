import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import type { Page } from "playwright";
import * as z from "zod";
import { addressIn } from "../../../../scripts/chat-table-inspection";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { readGateway } from "./gateway";
import { parseOsLink } from "./open-link";

/**
 * What a run signed in as a test account may reach. The same limits hold for
 * every run; docs/public/agent-guide.md, "Limits for test sign-ins", is where
 * they are written down.
 */
export const testOsUrl = buildSurfaceUrl("os", "work-store-check-test")!;

const workspacePath =
	/^\/workspace\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/?$/i;

/**
 * The other test workspaces a Work names, as workspace ID to OS address. Only
 * a link written straight after "Test workspace:" counts, so a workspace that
 * a brief merely mentions stays closed.
 */
export function namedTestWorkspaces(brief: string) {
	const named = new Map<string, string>();
	for (const [, value] of brief.matchAll(
		/\btest workspace:\s*(?:\[[^\]\n]*\]\()?<?(https:\/\/[^\s<>)"'`]+)/gi,
	)) {
		const link = URL.parse(value!.replace(/[.,;]+$/, ""));
		const id = link?.pathname.match(workspacePath)?.[1];
		if (!link || !id) continue;
		const tenant = resolveSurfaceTenant(link.hostname, {
			expectedSurface: "os",
		});
		const osUrl =
			tenant.kind === "tenant" && buildSurfaceUrl("os", tenant.slug);
		if (osUrl && new URL(osUrl).origin === link.origin)
			named.set(id.toLowerCase(), osUrl);
	}
	return named;
}

/** The link to open, if it is in the test organization or a named workspace. */
export function parseTestLink(
	value: string | undefined,
	named: ReturnType<typeof namedTestWorkspaces>,
) {
	const link = URL.parse(value ?? "");
	const id = link?.pathname.match(workspacePath)?.[1]?.toLowerCase();
	const namedOsUrl = id && named.get(id);
	if (namedOsUrl && new URL(namedOsUrl).origin === link!.origin)
		return parseOsLink(value, namedOsUrl);
	try {
		return parseOsLink(value, testOsUrl);
	} catch (error) {
		throw new Error(
			`${(error as Error).message} Another organization opens only at a workspace that your Work names as "Test workspace: <link>".`,
		);
	}
}

/**
 * Confirms that this session holds a running Attempt on the Work named in
 * TEDIX_WORK_ITEM_ID, and returns that Work's own text. A Check also counts
 * the text of the Work it checks. Comments do not count: a run writes those.
 */
export async function readAdmittedBrief(
	gateway: AgentBrowserGateway,
	authorization: string,
) {
	const id = z
		.uuid({ error: "Set TEDIX_WORK_ITEM_ID to the ID of your own Work." })
		.safeParse(process.env.TEDIX_WORK_ITEM_ID);
	if (!id.success) throw new Error(id.error.issues[0]!.message);
	const { attempts, brief } = z
		.object({
			attempts: z.array(
				z.object({
					runtimeState: z.string(),
					externalSessionKey: z.string().nullish(),
				}),
			),
			brief: z.string(),
		})
		.parse(
			(
				await readGateway(
					gateway,
					authorization,
					`async () => {
						const id = ${JSON.stringify(id.data)};
						const read = async (id) => (await work.get_work_items_by_id({ id })).workItem;
						const own = await read(id);
						const checked = own.reviewOfWorkItemId ? await read(own.reviewOfWorkItemId) : null;
						const { data } = await work.list_work_item_attempts({ id, limit: 5 });
						return {
							attempts: data.map(({ runtimeState, externalSessionKey }) =>
								({ runtimeState, externalSessionKey })),
							brief: [own, checked].filter(Boolean).flatMap((item) =>
								[item.title, item.description, item.acceptanceContract?.doneLooksLike])
								.filter(Boolean).join("\\n"),
						};
					}`,
				)
			).value,
		);
	if (
		!attempts.some(
			({ runtimeState, externalSessionKey }) =>
				runtimeState === "running" &&
				externalSessionKey === process.env.TEDIX_AGENT_SESSION,
		)
	)
		throw new Error(
			"This session does not hold a running Attempt on that Work.",
		);
	return brief;
}

/**
 * Keeps a signed-in page on one organization's Tedix OS, and the account's
 * address out of its screenshots.
 */
export async function limitPage(page: Page, osUrl: string, email: string) {
	const { origin } = new URL(osUrl);
	await page.context().route(
		(url) =>
			url.origin !== origin &&
			resolveSurfaceTenant(url.hostname, { expectedSurface: "os" }).kind ===
				"tenant",
		(route) => route.abort(),
	);
	const screenshot = page.screenshot.bind(page);
	page.screenshot = (options) =>
		screenshot({
			...options,
			mask: [...(options?.mask ?? []), ...addressIn(page, email)],
		});
}

/** The same result with the account's address taken out of every text. */
export const withoutAddress = <T>(result: T, email: string): T =>
	JSON.parse(JSON.stringify(result ?? null), (_, value) =>
		typeof value === "string"
			? value.replaceAll(
					new RegExp(email.replace(/[^a-z0-9]/gi, "\\$&"), "gi"),
					"<test account>",
				)
			: value,
	) as T;
