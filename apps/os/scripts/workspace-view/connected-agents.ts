import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Response } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

/**
 * Settings > Connected agents for a verification fixture: Active, Suspend,
 * Suspended, Reactivate, Active, with a screenshot and gateway receipt for
 * each step. The OS sends the page's list and status change to the
 * verification-fixture tools, so real agents are never listed or changed.
 */
export async function checkConnectedAgents(
	page: Page,
	osUrl: string,
	principalId: string,
	authorization: string,
	agentSessionId: string,
	organizationId: string,
	screenshotDir: string,
) {
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	const settings = "/account/settings/connected-agents";
	const status = "/auth/session-broker/status";
	const listPath = "/api/rpc/externalAgentIdentity/listPrincipalStatusPage";
	const changePath = "/api/rpc/externalAgentIdentity/setPrincipalStatus";
	const receipts = new Map<string, string[]>();
	page.on("response", (response) => {
		const url = new URL(response.url());
		const execution = z
			.uuid()
			.safeParse(response.headers()["x-tedix-gateway-execution-id"]);
		if (!response.ok() || url.origin !== origin || !execution.success) return;
		receipts.set(url.pathname, [
			...(receipts.get(url.pathname) ?? []),
			execution.data,
		]);
	});
	await page.route(
		(url) =>
			url.origin === origin &&
			!url.search &&
			[settings, status, listPath, changePath].includes(url.pathname),
		(route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const allowed =
				path === settings
					? request.method() === "GET" &&
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					: !request.isNavigationRequest() &&
						request.method() === (path === status ? "GET" : "POST");
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);

	const principal = z.object({
		id: z.uuid(),
		key: z.string(),
		displayName: z.string(),
		status: z.enum(["active", "suspended", "retired"]),
	});
	const listed = z.object({ json: z.object({ items: z.array(principal) }) });
	const changed = z.object({ json: principal });
	const fixtureIn = async (response: Response) => {
		if (!response.ok())
			throw new Error(`Agent list refused (HTTP ${response.status()}).`);
		const rows = listed.parse(await response.json()).json.items;
		const fixture = rows.find((row) => row.id === principalId);
		if (!fixture)
			throw new Error(
				`Principal ${principalId} is not a verification fixture of this organization.`,
			);
		return { fixture, listedIds: rows.map((row) => row.id) };
	};
	const waitForList = () =>
		page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === listPath &&
				response.request().method() === "POST",
			{ timeout },
		);

	await mkdir(screenshotDir, { recursive: true });
	const screenshots: Record<string, string> = {};
	const snap = async (name: string) => {
		const path = join(screenshotDir, `connected-agents-${name}.png`);
		await page.screenshot({ path, fullPage: true });
		screenshots[name] = path;
	};
	const section = page.getByRole("region", { name: "Agents" });
	// Status changes sit in each agent's row menu.
	const rowMenu = (name: string) =>
		section
			.getByRole("button", { name: `Actions for ${name}`, exact: true })
			.first();
	const openMenu = async (name: string) => {
		await rowMenu(name).click({ timeout });
		const menu = page.getByRole("menu");
		await menu.waitFor({ timeout });
		return menu;
	};
	const menuItem = async (label: string, name: string) => {
		const item = (await openMenu(name)).getByRole("menuitem", {
			name: label,
			exact: true,
		});
		await item.waitFor({ timeout });
		return item;
	};
	const expectMenuItem = async (label: string, name: string) => {
		await menuItem(label, name);
		await page.keyboard.press("Escape");
	};
	const change = async (
		label: "Suspend" | "Reactivate",
		name: string,
		expected: "active" | "suspended",
		step: string,
	) => {
		await (await menuItem(label, name)).click({ timeout });
		const dialog = page.getByRole("alertdialog");
		await dialog.waitFor({ timeout });
		await snap(`${step}-confirm`);
		const answered = page.waitForResponse(
			(response) => new URL(response.url()).pathname === changePath,
			{ timeout },
		);
		const refreshed = waitForList();
		await dialog.getByRole("button", { name: label, exact: true }).click();
		const response = await answered;
		if (!response.ok())
			throw new Error(
				`${label} refused (HTTP ${response.status()}): ${await response.text()}`,
			);
		const result = changed.parse(await response.json()).json;
		const { fixture } = await fixtureIn(await refreshed);
		if (result.status !== expected || fixture.status !== expected)
			throw new Error(`${label} did not leave the agent ${expected}.`);
		await expectMenuItem(
			expected === "active" ? "Suspend" : "Reactivate",
			name,
		);
		await section
			.getByText(expected === "active" ? "Active" : "Suspended", {
				exact: true,
			})
			.first()
			.waitFor({ timeout });
		await snap(`${step}-${expected}`);
		return result;
	};

	const firstList = waitForList();
	const document = await page.goto(new URL(settings, osUrl).href, { timeout });
	if (!document?.ok())
		throw new Error(`Connected agents refused (HTTP ${document?.status()}).`);
	const { fixture: start, listedIds } = await fixtureIn(await firstList);
	if (start.status === "retired")
		throw new Error("The verification fixture is retired; use another one.");
	await expectMenuItem(
		start.status === "active" ? "Suspend" : "Reactivate",
		start.displayName,
	);
	// A run that stopped midway can leave the fixture suspended.
	const recovered =
		start.status === "suspended"
			? await change("Reactivate", start.displayName, "active", "0")
			: null;
	await snap("1-active");
	await change("Suspend", start.displayName, "suspended", "2");
	await change("Reactivate", start.displayName, "active", "3");

	// The same page credential cannot retire the fixture or touch any other agent.
	const refused = async (input: Record<string, string>) =>
		(
			await page.request.post(new URL(changePath, osUrl).href, {
				headers: { Authorization: authorization },
				data: { json: { organizationId, ...input } },
				maxRedirects: 0,
				timeout,
			})
		).status();
	const retire = await refused({ principalId, status: "retired" });
	const other = await refused({
		principalId: crypto.randomUUID(),
		status: "suspended",
	});
	if (retire < 400 || other < 400)
		throw new Error(
			`Expected refusal to retire the fixture and to suspend another agent (HTTP ${retire}, ${other}).`,
		);

	for (const path of [settings, listPath, changePath])
		if (!receipts.has(path))
			throw new Error(`Missing gateway receipt for ${path}.`);
	return {
		agentSessionId,
		organizationId,
		principalId,
		principalKey: start.key,
		listedPrincipalIds: listedIds,
		startStatus: start.status,
		recoveredFromSuspended: recovered !== null,
		activeSuspendedActive: true,
		refused: { retire, otherPrincipal: other },
		screenshots,
		gatewayExecutionIds: Object.fromEntries(receipts),
	};
}
