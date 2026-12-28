import { decodeTokenUnsafe } from "@tedix/auth/jwt";
import { TEDIX_CLI_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { buildSurfaceUrl, resolveSurfaceTenant } from "@tedix/tenant-directory";
import type { Page, Request } from "playwright";
import * as z from "zod";
import { addressIn } from "../../../../scripts/chat-table-inspection";
import { readBrowserSession } from "../../dev/test-email-sign-in";
import { trustedInboundConsentAuthorizationUrl } from "../../src/account/inbound-consent-urls";
import type { AgentBrowserGateway } from "../../src/auth/agent-browser-gateway";
import { readGateway } from "./gateway";
import { parseOsLink } from "./open-link";

/**
 * What a run signed in as a test account may reach. The same limits hold for
 * every run; docs/public/live-checks.md, "Limits for test sign-ins", is where
 * they are written down.
 */
export const testOsUrl = buildSurfaceUrl("os", "work-store-check-test")!;

/** That organization's name, as Tedix's permission page shows it. */
export const testOrganizationName = "Work store check (test)";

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
 * TEDIX_WORK_ITEM_ID, and returns that Work with its own text. A Check also
 * counts the text of the Work it checks. Comments do not count: a run writes those.
 */
export async function readAdmittedRun(
	gateway: AgentBrowserGateway,
	authorization: string,
) {
	const id = z
		.uuid({ error: "Set TEDIX_WORK_ITEM_ID to the ID of your own Work." })
		.safeParse(process.env.TEDIX_WORK_ITEM_ID);
	if (!id.success) throw new Error(id.error.issues[0]!.message);
	const { attempts, ...run } = z
		.object({
			attempts: z.array(
				z.object({
					runtimeState: z.string(),
					externalSessionKey: z.string().nullish(),
				}),
			),
			id: z.uuid(),
			isCheck: z.boolean(),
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
							id: own.id,
							isCheck: Boolean(own.reviewOfWorkItemId),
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
	return run;
}

const loginStaysWithAPerson = "Approving `tedix login` stays with a person.";

/**
 * An application's request for access to Tedix, which leads to Tedix's own
 * permission page. Another provider's page and `tedix login` are refused.
 */
export function parsePermissionLink(value: string | undefined) {
	const link = URL.parse(
		trustedInboundConsentAuthorizationUrl(value ?? "") ?? "",
	);
	if (!link?.searchParams.get("redirect_uri"))
		throw new Error(
			"Only an application's request for access to Tedix can be approved.",
		);
	if (link.searchParams.get("client_id") === TEDIX_CLI_OAUTH_CLIENT_ID)
		throw new Error(loginStaysWithAPerson);
	return link;
}

/** The requests that approve access on Tedix's two permission pages. */
const approvesAccess = /\/(?:stageMultiOrgMcpConsent|decideConsent)\/?$/;

/** Why a test sign-in may not approve this access, or undefined if it may. */
export function approvalRefusal(
	request: { subject?: string; clientId?: unknown; organizations: unknown[] },
	test: { subject?: string; organizations: (string | undefined)[] },
) {
	if (!request.subject || request.subject !== test.subject)
		return "The permission page is not signed in as the test account.";
	if (request.clientId === TEDIX_CLI_OAUTH_CLIENT_ID)
		return loginStaysWithAPerson;
	const [organization, ...others] = request.organizations;
	if (
		others.length ||
		typeof organization !== "string" ||
		!test.organizations.includes(organization)
	)
		return `A test sign-in may approve access to ${testOrganizationName} only.`;
	return;
}

/** Reads one approval from the browser and judges it against the limits. */
async function judgeApproval(page: Page, request: Request, email: string) {
	const { origin } = new URL(testOsUrl);
	const session = await readBrowserSession(page, origin);
	if (session.user?.email?.toLowerCase() !== email)
		return "The browser is not signed in as the test account.";
	const input = request.postDataJSON()?.json ?? {};
	// An application's request carries its own sign-in and names tenants; a
	// personal agent's uses the shared host's session and names the organization.
	const bearer = (await request.allHeaders()).authorization?.split(" ")[1];
	if (bearer)
		return approvalRefusal(
			{
				subject: decodeTokenUnsafe(bearer)?.sub,
				clientId: input.clientId,
				organizations: input.selectedTenantIds ?? [],
			},
			{ subject: session.subject, organizations: [session.tenantId] },
		);
	const listed = await page.request.post(
		`${origin}/api/rpc/directory/listMyWorkspaces`,
		{ data: { json: { limit: 100 } }, headers: { Origin: origin } },
	);
	const organizations = z
		.object({
			json: z.object({
				data: z.array(
					z.object({
						org: z.object({
							organizationId: z.string(),
							descopeTenantId: z.string().nullish(),
						}),
					}),
				),
			}),
		})
		.parse(await listed.json())
		.json.data.filter(({ org }) => org.descopeTenantId === session.tenantId)
		.map(({ org }) => org.organizationId);
	return approvalRefusal(
		{
			subject: (await readBrowserSession(page, new URL(request.url()).origin))
				.subject,
			organizations: [input.organizationId],
		},
		{ subject: session.subject, organizations },
	);
}

/**
 * Keeps a signed-in page on one organization's Tedix OS, lets it approve
 * access to the test organization only, and keeps the account's address out of
 * its screenshots.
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
	await page.context().route(
		(url) => approvesAccess.test(url.pathname),
		async (route) => {
			const refusal =
				osUrl === testOsUrl
					? await judgeApproval(page, route.request(), email).catch(
							() => "Could not confirm who approves which organization.",
						)
					: `Permission pages may be answered only in ${testOrganizationName}.`;
			if (!refusal) return route.fallback();
			console.error(`Access was not approved. ${refusal}`);
			return route.abort();
		},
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
