import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

const membersPath = "/api/rpc/members/listMembers";
const memberPath = "/api/rpc/members/getMember";
const scopesPath = "/api/rpc/members/listCapabilityScopes";
const statusPath = "/auth/session-broker/status";

const memberList = z.object({
	json: z.object({
		data: z.array(
			z.object({
				id: z.uuid(),
				email: z.string(),
				name: z.string().nullable(),
				role: z.string(),
				status: z.string().nullable(),
			}),
		),
	}),
});
const scopeList = z.object({
	json: z.object({
		data: z.array(
			z.object({
				scope: z.string(),
				label: z.string(),
				description: z.string(),
			}),
		),
	}),
});

/**
 * Opens Team as the agent, opens View access for one member, and checks that
 * member changes and another organization's members are refused.
 */
export async function checkTeam(
	page: Page,
	osUrl: string,
	authorization: string,
	agentSessionId: string,
	organizationId: string,
	screenshotDir: string,
	memberEmail?: string,
) {
	const url = new URL("/team", osUrl);
	const timeout = 50_000;
	const receipt = (response: Response) =>
		z.uuid().parse(response.headers()["x-tedix-gateway-execution-id"]);
	await page.route(
		(address) =>
			address.origin === url.origin &&
			[url.pathname, statusPath, membersPath, memberPath, scopesPath].includes(
				address.pathname,
			),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === url.pathname
					? request.isNavigationRequest() &&
						request.frame() === page.mainFrame() &&
						request.method() === "GET"
					: !request.isNavigationRequest() &&
						request.method() === (path === statusPath ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	await mkdir(screenshotDir, { recursive: true });
	const read = (path: string) =>
		page
			.waitForResponse(
				(response) => response.url() === new URL(path, url).href,
				{
					timeout,
				},
			)
			.catch(() => null);

	const listed = read(membersPath);
	const opened = await page.goto(url.href, { timeout });
	if (!opened?.ok())
		throw new Error(`Team document refused (HTTP ${opened?.status()}).`);
	const membersResponse = await listed;
	if (!membersResponse?.ok())
		throw new Error(
			`Team member list refused (HTTP ${membersResponse?.status()}).`,
		);
	const members = memberList.parse(await membersResponse.json()).json.data;
	const member = memberEmail
		? members.find((entry) => entry.email === memberEmail)
		: members.find((entry) => entry.status === "active");
	if (!member)
		throw new Error("No member to open View access for on the first page.");
	await page.getByRole("heading", { name: /^Members \(/ }).waitFor({ timeout });
	if ((await page.getByRole("button", { name: "Invite member" }).count()) > 0)
		throw new Error("Team showed Invite member to an agent.");
	const listScreenshot = join(screenshotDir, "team-members.png");
	await page.screenshot({ path: listScreenshot, fullPage: true });

	const access = read(memberPath);
	const described = read(scopesPath);
	await page
		.getByRole("button", { name: `Actions for ${member.email}` })
		.filter({ visible: true })
		.first()
		.click({ timeout });
	await page.getByRole("menuitem", { name: "View access" }).click({ timeout });
	const dialog = page.getByRole("dialog", {
		name: `Access for ${member.name || member.email}`,
	});
	await dialog.waitFor({ timeout });
	const [accessResponse, scopesResponse] = await Promise.all([
		access,
		described,
	]);
	if (!accessResponse?.ok() || !scopesResponse?.ok())
		throw new Error(
			`View access reads refused (HTTP ${accessResponse?.status()}, ${scopesResponse?.status()}).`,
		);
	const scopes = scopeList.parse(await scopesResponse.json()).json.data;
	const section = dialog.locator('section[aria-label="Capability scopes"]');
	await section.waitFor({ timeout });
	await page
		.waitForFunction(
			() =>
				!document
					.querySelector('section[aria-label="Capability scopes"]')
					?.textContent?.includes("Loading capability scopes"),
			undefined,
			{ timeout },
		)
		.catch(() => undefined);
	const shown = await section.locator("li").evaluateAll((items) =>
		items.map((item) => ({
			scope: item.querySelector("code")?.textContent?.trim() ?? "",
			text: item.textContent?.trim() ?? "",
		})),
	);
	const shownScopes = shown.map(({ scope, text }) => {
		const known = scopes.find((entry) => entry.scope === scope);
		if (!known || !text.includes(known.description))
			throw new Error(`View access showed ${scope} without its description.`);
		return known;
	});
	if (
		(await dialog.getByRole("button", { name: "Save permissions" }).count()) > 0
	)
		throw new Error("View access offered Save permissions to an agent.");
	const accessScreenshot = join(screenshotDir, "team-view-access.png");
	await page.screenshot({ path: accessScreenshot, fullPage: true });

	const post = (path: string, json: object) =>
		page.request.post(new URL(path, url).href, {
			headers: { Authorization: authorization },
			data: { json },
			maxRedirects: 0,
			timeout,
		});
	const writes = [
		["setMemberPermissions", { permissions: ["team:manage"] }],
		["updateMemberRole", { role: "admin" }],
		["removeMember", {}],
		["inviteMember", { email: "refused-invite@example.com" }],
	] as const;
	for (const [write, input] of writes) {
		const refusal = await post(`/api/rpc/members/${write}`, {
			organizationId,
			memberId: member.id,
			...input,
		});
		if (refusal.status() !== 403)
			throw new Error(
				`Member change ${write} was not refused (HTTP ${refusal.status()}).`,
			);
	}
	const otherOrganization = await post(membersPath, {
		organizationId: crypto.randomUUID(),
	});
	if (otherOrganization.status() !== 403)
		throw new Error(
			`Another organization's members were not refused (HTTP ${otherOrganization.status()}).`,
		);

	return {
		url: url.href,
		agentSessionId,
		documentExecutionId: receipt(opened),
		membersExecutionId: receipt(membersResponse),
		member: { id: member.id, email: member.email, role: member.role },
		accessExecutionId: receipt(accessResponse),
		scopesExecutionId: receipt(scopesResponse),
		shownScopes,
		screenshots: [listScreenshot, accessScreenshot],
		writesRefused: writes.map(([write]) => write),
		otherOrganizationRefused: true,
	};
}
