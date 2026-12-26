import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Request, Route } from "playwright";
import * as z from "zod";

const policyPath = "/api/rpc/dispatcherHealth/getRunnerPolicy";
const secretsPath = "/api/rpc/secrets/list";
const contextPath = "/api/rpc/userSettings/getContext";
const routingPath = "/api/rpc/routingMode/get";

/** A provider that exists only in this browser; nothing saves it. */
export const fixtureProviderId = "key/verification-fixture";
const fixtureSecret = "TEDIX_VERIFICATION_FIXTURE_KEY";
const fixtureProvider = {
	name: "Verification fixture",
	kind: "api_key",
	enabled: false,
	billing: "Test only: never saved or called",
	apiKey: {
		vendor: "aws-bedrock",
		region: "us-east-1",
		accountId: "000000000000",
		secretRef: fixtureSecret,
	},
	efforts: [],
	models: {},
};

const changing =
	/^(set|create|update|delete|remove|replace|rotate|save|restore|import|publish|activate|upsert|add|patch|issue|run|test|verify|refresh|start|stop|cancel|retry)([A-Z]|$)/;
/** Any procedure that could change something. The signed-in checks only read. */
export const changesData = (path: string) =>
	changing.test(path.split("/").pop() ?? "");

/**
 * Reads a routed request in the signed-in browser. Playwright's fetch error
 * lists the request's cookies, so it must never reach the output.
 */
export const fetchSignedIn = (route: Route) => route.fetch().catch(() => null);

const policyResponse = z.object({
	json: z.object({
		current: z
			.object({
				revision: z.number(),
				policy: z.looseObject({ providers: z.record(z.string(), z.unknown()) }),
			})
			.nullish(),
	}),
});
const secretsResponse = z.object({
	json: z.object({ data: z.array(z.object({ name: z.string() })) }),
});
const contextResponse = z.object({
	json: z.object({
		organization: z.object({ id: z.string() }).nullish(),
		authority: z.object({ role: z.string().nullish() }).nullish(),
	}),
});
const routingResponse = z.object({ json: z.object({ canEdit: z.boolean() }) });

/**
 * Opens Settings → Providers in a signed-in test browser with a test-only
 * provider whose key secret does not exist. The provider is added to this
 * browser's copy of the runner policy; the organization's saved policy,
 * secrets and real providers are only read. Admins hold the secrets read open
 * to see the loading state, then see the missing key; members never request
 * secrets and see why the hint is hidden. Only owners are offered Replace key,
 * so for an admin the page is opened once more with this browser's copy of the
 * edit flag switched on. That shows the owner's Key row; the account gains no
 * access, and every change stays blocked.
 */
export async function checkSignedInProviders(
	page: Page,
	osUrl: string,
	screenshotDir: string,
	expected: "admin" | "member",
) {
	const label = expected;
	const timeout = 50_000;
	const origin = new URL(osUrl).origin;
	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize({ width: 1440, height: 900 });

	const refused: string[] = [];
	let secretsRequests = 0;
	let previewOwner = false;
	let releaseSecrets!: () => void;
	const secretsHeld = new Promise<void>((resolve) => {
		releaseSecrets = resolve;
	});
	const seen: {
		revision?: number;
		role?: string | null;
		canEdit?: boolean;
		fixtureSecretExists?: boolean;
	} = {};
	const procedure = (request: Request) => {
		const url = new URL(request.url());
		return url.origin === origin && url.pathname.startsWith("/api/rpc/")
			? url.pathname
			: null;
	};
	await page.route(
		(url) => url.origin === origin && url.pathname.startsWith("/api/rpc/"),
		async (route: Route) => {
			const path = procedure(route.request())!;
			if (changesData(path)) {
				refused.push(path);
				return route.abort();
			}
			if (path === secretsPath) {
				secretsRequests += 1;
				await secretsHeld;
				const response = await fetchSignedIn(route);
				if (!response) return route.abort();
				const body = await response.json();
				seen.fixtureSecretExists = secretsResponse
					.parse(body)
					.json.data.some((secret) => secret.name === fixtureSecret);
				return route.fulfill({ response, json: body });
			}
			if (path === routingPath && previewOwner) {
				const response = await fetchSignedIn(route);
				if (!response) return route.abort();
				const body = await response.json();
				routingResponse.parse(body);
				body.json.canEdit = true;
				return route.fulfill({ response, json: body });
			}
			if (path !== policyPath) return route.fallback();
			const response = await fetchSignedIn(route);
			if (!response) return route.abort();
			const body = await response.json();
			const current = policyResponse.parse(body).json.current;
			if (!current)
				throw new Error("The organization has no saved runner policy.");
			seen.revision = current.revision;
			body.json.current.policy.providers = {
				...current.policy.providers,
				[fixtureProviderId]: fixtureProvider,
			};
			return route.fulfill({ response, json: body });
		},
	);
	page.on("response", (response) => {
		const path = procedure(response.request());
		if (previewOwner || (path !== contextPath && path !== routingPath)) return;
		// Members may not read routing settings; the page then allows no edits.
		if (path === routingPath && response.status() === 403) {
			seen.canEdit = false;
			return;
		}
		if (!response.ok()) return;
		void response
			.json()
			.then((body) => {
				if (path === contextPath)
					seen.role = contextResponse.parse(body).json.authority?.role;
				else seen.canEdit = routingResponse.parse(body).json.canEdit;
			})
			.catch(() => {});
	});

	const url = new URL("/account/settings/models", osUrl);
	url.searchParams.set("provider", fixtureProviderId);
	await page.goto(url.href, { timeout });
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("tab", { name: "Overview" }).click({ timeout });
	const key = dialog.locator('dt:text-is("Key") + dd');
	await key.waitFor({ timeout });
	const until = async (ready: () => boolean, what: string) => {
		const deadline = Date.now() + timeout;
		while (!ready()) {
			if (Date.now() > deadline)
				throw new Error(`Timed out waiting for ${what}.`);
			await page.waitForTimeout(200);
		}
	};
	await until(
		() => seen.role !== undefined && seen.canEdit !== undefined,
		"the viewer's role",
	);
	const admin = seen.role === "admin" || seen.role === "owner";
	if (admin !== (expected === "admin"))
		throw new Error(`Expected an ${expected}; the account is ${seen.role}.`);
	const screenshots: string[] = [];
	const shot = async (name: string) => {
		const path = join(screenshotDir, `${label}-${name}.png`);
		await page.screenshot({ path });
		screenshots.push(path);
	};

	const states: string[] = [];
	if (admin) {
		await key
			.getByRole("status", { name: "Loading the key" })
			.waitFor({ timeout });
		await until(() => secretsRequests > 0, "the secrets read");
		if (secretsRequests !== 1)
			throw new Error("Expected one held secrets read while loading.");
		states.push("pending: Loading the key");
		await shot("pending");
		releaseSecrets();
		await key.getByText("Missing", { exact: true }).waitFor({ timeout });
		if (seen.fixtureSecretExists !== false)
			throw new Error("The fixture's key secret must not exist.");
		const replace = key.getByRole("button", { name: "Replace key" });
		// Replace key is shown to whoever may change saved providers (owners).
		if ((await replace.count()) !== (seen.canEdit ? 1 : 0))
			throw new Error("Replace key did not match the viewer's edit access.");
		const ownerFix = "Calls fail until you replace the key.";
		const fix = seen.canEdit
			? ownerFix
			: "Calls fail until an owner replaces the key.";
		await key.getByText(fix, { exact: true }).waitFor({ timeout });
		states.push(
			`missing: Missing badge, "${fix}", Replace key ${seen.canEdit ? "shown" : "not shown (owners only)"}`,
		);
		await shot("missing");
		if (!seen.canEdit) {
			previewOwner = true;
			await page.reload({ timeout });
			await dialog.getByRole("tab", { name: "Overview" }).click({ timeout });
			await key.getByText("Missing", { exact: true }).waitFor({ timeout });
			await replace.waitFor({ timeout });
			if (!(await replace.isEnabled()))
				throw new Error("Replace key was shown but could not be used.");
			await key.getByText(ownerFix, { exact: true }).waitFor({ timeout });
			states.push(
				`missing, simulated owner view: Missing badge, "${ownerFix}", Replace key shown`,
			);
			await shot("missing-owner-view");
		}
	} else {
		await key
			.getByText("Only owners and admins see the hint", { exact: true })
			.waitFor({ timeout });
		if (secretsRequests !== 0)
			throw new Error("A member's browser requested secret hints.");
		if (await key.getByRole("button", { name: "Replace key" }).count())
			throw new Error("A member was offered Replace key.");
		states.push("member: Only owners and admins see the hint, no secrets read");
		await shot("member");
	}
	releaseSecrets();
	// The app shell's own background changes are blocked too, but only a
	// provider, key or policy change means the page acted on its own.
	const providerChanges = refused.filter((path) =>
		/^\/api\/rpc\/(secrets|dispatcherHealth|routingMode|modelCatalog)\//.test(
			path,
		),
	);
	if (providerChanges.length)
		throw new Error(`The page tried to change: ${providerChanges.join(", ")}`);
	return {
		providersUrl: url.href,
		role: seen.role ?? null,
		canEditProviders: seen.canEdit ?? null,
		runnerPolicyRevision: seen.revision ?? null,
		secretsRequests,
		blockedChanges: [...new Set(refused)],
		states,
		screenshots,
	};
}
