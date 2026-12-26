import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { UserConnection } from "@tedix/api-contract/schemas/connections";
import type { Page } from "playwright";
import * as z from "zod";
import { readBrowserSession } from "../../dev/test-email-sign-in";
import { changesData, fetchSignedIn } from "./providers-page";

/** A test-only app with one long unbroken name; nothing saves it. */
const fixture = {
	id: "00000000-0000-4000-8000-000000000375",
	slug: "verification-fixture-375",
	name: "VerificationFixtureEnterpriseDocumentManagementProvider",
};
const viewport = { width: 375, height: 812 };

const missingAccount: ConnectionInventoryRow = {
	provider: {
		appId: fixture.slug,
		name: fixture.name,
		description: null,
		enabled: true,
		availableScopes: [],
		logoUrl: null,
		connectionType: "oauth",
		registrationMode: null,
		tokenScope: "tenant",
		supportedScopes: ["tenant"],
		recommendedScope: "tenant",
		accountMode: "single",
		availableAccountModes: ["single"],
		referencedByOrg: true,
	},
	scope: "tenant",
	accountState: "unknown",
	hasStoredGrant: false,
	accountLabel: null,
	connection: null,
	references: [{ appId: fixture.id, appSlug: fixture.slug, source: "app" }],
	capabilities: [],
	referencesComplete: true,
	access: "not_evaluated",
	health: "not_checked",
};
const connectedAccount: UserConnection = {
	appId: fixture.slug,
	providerName: fixture.name,
	status: "connected",
	connectedAt: null,
	tokenExpiresAt: null,
	scopes: [],
	tokenScope: "tenant",
};

const rows = z.array(z.record(z.string(), z.unknown()));
const withFixtureApp = (value: unknown) => {
	const real = rows.min(1).parse(value);
	return [{ ...real[0], ...fixture, developer: fixture.name }, ...real];
};
/** Adds the fixture to this browser's copy of each read the pages show. */
const fixtureReads: Record<string, (json: Record<string, unknown>) => void> = {
	"/api/rpc/apps/list": (json) => {
		json.data = withFixtureApp(json.data);
	},
	"/api/rpc/catalog/list": (json) => {
		json.apps = withFixtureApp(json.apps);
	},
	"/api/rpc/connections/getConnectionsOverview": (json) => {
		json.rows = [missingAccount, ...rows.parse(json.rows)];
	},
	"/api/rpc/connections/getUserConnections": (json) => {
		json.data = [connectedAccount, ...rows.parse(json.data)];
	},
};

/** Every visible place that prints the name, and whether it is cut off sideways. */
async function measureName(page: Page, view: string) {
	await page.evaluate(() => document.fonts.ready);
	const places = await page.evaluate((name) => {
		const found = [];
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_TEXT,
		);
		while (walker.nextNode()) {
			const text = walker.currentNode;
			const element = text.parentElement;
			if (!element || !text.textContent?.includes(name)) continue;
			if (!element.checkVisibility({ visibilityProperty: true })) continue;
			const range = document.createRange();
			range.selectNodeContents(text);
			let { left, right } = range.getBoundingClientRect();
			// Screen-reader-only text sits in a 1px box.
			if (right - left <= 1 || element.clientWidth === 1) continue;
			let truncated = false;
			let clipped = false;
			for (
				let node: Element | null = element;
				node;
				node = node.parentElement
			) {
				const style = getComputedStyle(node);
				if (style.display === "inline" || style.overflowX === "visible")
					continue;
				const box = node.getBoundingClientRect();
				if (left >= box.left - 1 && right <= box.right + 1) continue;
				if (style.textOverflow === "ellipsis") {
					// The name ends in "…" here; from now on this box must fit.
					truncated = true;
					({ left, right } = box);
				} else clipped = true;
			}
			if (left < -1 || right > innerWidth + 1) clipped = true;
			found.push({
				text: text.textContent.trim(),
				in:
					element.closest("[data-slot]")?.getAttribute("data-slot") ??
					element.tagName.toLowerCase(),
				left: Math.round(left),
				right: Math.round(right),
				truncated,
				clipped,
			});
		}
		return found;
	}, fixture.name);
	return places.map((place) => ({ view, ...place }));
}

/**
 * Opens Browse apps and Installed apps at phone size in a signed-in test
 * browser, with a long-named app added to this browser's copy of the lists.
 * Clipped names are reported, not thrown: the checker judges them.
 */
export async function checkSignedInApps(
	page: Page,
	osUrl: string,
	screenshotDir: string,
) {
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize(viewport);
	const blocked = new Set<string>();
	await page.route(
		(url) => url.origin === origin && url.pathname.startsWith("/api/rpc/"),
		async (route) => {
			const path = new URL(route.request().url()).pathname;
			if (changesData(path)) {
				blocked.add(path);
				return route.abort();
			}
			const addFixture = fixtureReads[path];
			if (!addFixture) return route.fallback();
			const response = await fetchSignedIn(route);
			if (!response) return route.abort();
			if (!response.ok()) return route.fulfill({ response });
			const body = await response.json();
			addFixture(body.json);
			return route.fulfill({ response, json: body });
		},
	);

	const screenshots: string[] = [];
	const names: Awaited<ReturnType<typeof measureName>> = [];
	const record = async (view: string) => {
		names.push(...(await measureName(page, view)));
		const path = join(screenshotDir, `${view}.png`);
		await page.screenshot({ path });
		screenshots.push(path);
	};
	const open = async (path: string) => {
		const url = new URL(path, osUrl);
		const document = await page.goto(url.href, { timeout });
		if (!document?.ok() || new URL(page.url()).pathname !== path)
			throw new Error(
				`${path} did not open signed in (HTTP ${document?.status()}).`,
			);
		return url.href;
	};

	const exploreUrl = await open("/explore/apps");
	await page
		.locator('[data-slot="card"]')
		.filter({ hasText: fixture.name })
		.first()
		.waitFor({ timeout });
	await record("explore-apps");

	const appsUrl = await open("/apps");
	await page
		.getByText(`${fixture.name} needs setup`, { exact: true })
		.waitFor({ timeout });
	await page.getByRole("button", { name: "Check accounts" }).click({ timeout });
	const account = page
		.getByRole("listitem")
		.filter({ hasText: fixture.name })
		.filter({ hasText: "org-shared credential" });
	await account.waitFor({ timeout });
	await record("apps-setup-banner");
	await account.scrollIntoViewIfNeeded();
	await record("apps-connected-account");
	await page
		.getByRole("button", { name: `Actions for ${fixture.name}` })
		.click({ timeout });
	await page
		.getByRole("menuitem", { name: "Technical details" })
		.click({ timeout });
	const dialog = page.getByRole("dialog");
	await dialog
		.getByText(`Technical details · ${fixture.name}`)
		.waitFor({ timeout });
	// The dialog fades and scales in; measure and capture it at rest.
	await page.waitForTimeout(300);
	await dialog.evaluate((node) =>
		Promise.allSettled(node.getAnimations().map(({ finished }) => finished)),
	);
	await record("apps-technical-details");

	const session = await readBrowserSession(page, origin);
	if (!session.authenticated)
		throw new Error("The apps pages were not open in a signed-in session.");
	return {
		exploreUrl,
		appsUrl,
		viewport,
		signedInSubject: session.subject,
		tenantId: session.tenantId,
		names,
		clipped: names.filter((place) => place.clipped).length,
		blockedChanges: [...blocked],
		screenshots,
	};
}
