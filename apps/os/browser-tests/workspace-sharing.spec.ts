import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Page } from "playwright";
import { startFixtureServer } from "./fixture-server";

/**
 * Workspace sharing at phone and desktop widths: the Share dialog (invite,
 * removal impact with keep-user re-rooting, one-time link), the page a
 * collaborator opens, and the access-denied page that reveals nothing.
 */
const path = "/browser-tests/workspace-sharing.html";
const WORKSPACE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const KEY = "AbCdEfGhIjKlMnOpQrStUv";
const PUBLIC_TOKEN = "PublicTokenPublicTokenPublicToken12";
const PUBLIC_ID = "PublicLinkPublicLink12";
const server = await startFixtureServer(path);
const browser = await chromium.launch({ headless: true });
const directory =
	process.env.TEDIX_BROWSER_ARTIFACTS_DIR ?? "/tmp/tedix-workspace-sharing";
await mkdir(directory, { recursive: true });

const kai = {
	userId: "member-kai",
	email: "kai@example.test",
	name: "Kai Fictional",
	role: "build",
	addedBy: ["Robin"],
	canRemove: true,
	canChangeRole: true,
	lastOpenedAt: null,
};
const zoe = {
	userId: "member-zoe",
	email: "zoe@example.test",
	name: "Zoe Fictional",
	role: "use",
	addedBy: ["Kai Fictional"],
	canRemove: true,
	canChangeRole: true,
	lastOpenedAt: null,
};

type Calls = Record<string, unknown[]>;

async function mockApi(
	page: Page,
	options: {
		denied?: boolean;
		runtime?: "use" | "build";
		clientDenied?: boolean;
		recipientAccounts?: string[];
	} = {},
) {
	const calls: Calls = {};
	const publicLinks: unknown[] = [];
	// The workspace event stream: a change to the mocked permissions is the
	// one thing that happens behind this fixture, so it is the one hint sent.
	const accessState = () => `${options.runtime}:${options.denied}`;
	let eventCursor = 0;
	let eventState = accessState();
	await page.route("**/api/**", async (route) => {
		const request = route.request();
		const pathname = new URL(request.url()).pathname;
		const publicShares = pathname.includes("/osShares/");
		const endpoint =
			(publicShares ? "public:" : "") + (pathname.split("/").pop() ?? "");
		const raw =
			request.method() === "GET"
				? JSON.parse(new URL(request.url()).searchParams.get("data") ?? "{}")
				: request.postDataJSON();
		const input = raw?.json ?? raw;
		(calls[endpoint] ??= []).push(input);
		let json: unknown;
		if (pathname.includes("/osAppRuntime/")) {
			assert(!JSON.stringify(input).includes("shareKey"));
			const session = {
				session: "host-only-capability",
				expiresAt: Math.floor(Date.now() / 1000) + 300,
				role: options.runtime,
				revisionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
			};
			if (endpoint === "client") {
				if (options.clientDenied)
					return route.fulfill({
						status: 403,
						json: { json: { code: "FORBIDDEN", message: "App unavailable" } },
					});
				json = {
					...session,
					revision: 1,
					settings: { label: "Shared content" },
					grants: [{ slot: "sheet", operations: ["outputs.read"] }],
					client: `
const context = await tedix.call('context');
const content = await tedix.call('outputs.read', {slot:'sheet'});
document.getElementById('app').innerHTML = '<p id="role"></p><p id="content"></p><button>Run app</button><p role="status"></p>';
document.getElementById('role').textContent = context.role;
document.getElementById('content').textContent = context.settings.label + ': ' + content.blocks[0].text;
document.querySelector('button').onclick = async () => { const result = await tedix.call('app.call', {method:'count',args:[]}); document.querySelector('[role=status]').textContent = 'Count: ' + result.count; };
`,
				};
			} else if (endpoint === "readOutput") {
				assert.equal(input.session, session.session);
				assert.equal(input.slot, "sheet");
				json = {
					kind: "document",
					blocks: [{ type: "paragraph", text: "Granted document" }],
				};
			} else if (endpoint === "open") json = session;
			else if (endpoint === "call") {
				assert.equal(input.session, session.session);
				assert.equal(input.method, "count");
				json = { result: { count: 1 } };
			} else throw new Error(`Unexpected runtime endpoint ${endpoint}`);
			return route.fulfill({ json: { json } });
		}
		assert(
			!pathname.includes("/osWorkspaces/"),
			`Org-scoped read: ${pathname}`,
		);
		if (endpoint === "public:list" && input.resourceType === "gadget")
			json = {
				items: [],
				recipientAccounts: options.recipientAccounts,
				guestRefusal: options.recipientAccounts?.length
					? { reason: "connection_grant" }
					: null,
			};
		else if (endpoint === "public:list")
			json = {
				items: publicLinks,
				guestLimits: { hiddenFiles: 1, appsNeedingSignIn: 0 },
				connectedData: [
					{
						id: "99999999-9999-4999-8999-999999999999",
						name: "Community inbox with a rather long source name",
						providerId: "gmail",
						personal: false,
						files: 1,
						apps: 1,
					},
				],
			};
		else if (endpoint === "public:create") {
			const share = {
				id: "ffffffff-ffff-4fff-8fff-ffffffffffff",
				publicId: PUBLIC_ID,
				url: `${server.origin}/s/${PUBLIC_ID}`,
				access: input.access,
				organizationId: "org-fictional",
				resourceType: "workspace",
				resourceId: WORKSPACE_ID,
				role: input.role,
				revisionMode: "living",
				pinnedRevisionId: null,
				note: null,
				policyMaxRole: null,
				policyReason: null,
				policyRestrictedAt: null,
				createdByKind: "user",
				createdById: "member-robin",
				createdAt: "2026-10-25T11:00:00.000Z",
				expiresAt: null,
				revokedAt: null,
			};
			publicLinks.push(share);
			json = { share, token: PUBLIC_TOKEN };
		} else if (endpoint === "list")
			json = {
				role: "build",
				isOwner: true,
				ownerName: "Robin Fictional",
				collaborators: [kai, zoe],
				links: [
					{
						id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
						role: "use",
						label: "Reviewers with a rather long link name",
						createdBy: { userId: "member-robin", email: null, name: "Robin" },
						createdAt: "2026-10-25T10:00:00.000Z",
						canRevoke: true,
						canEdit: true,
					},
				],
			};
		else if (endpoint === "presence")
			json = {
				workspaceId: WORKSPACE_ID,
				userId: "member-kai",
				displayName: "Kai Fictional",
				role: "build",
			};
		else if (endpoint === "setRole") json = { affected: [] };
		else if (endpoint === "updateLink")
			json = {
				link: {
					id: input.linkId,
					role: input.role,
					label: input.label,
					createdBy: { userId: "member-robin", email: null, name: "Robin" },
					createdAt: "2026-10-25T10:00:00.000Z",
					canRevoke: true,
					canEdit: true,
				},
				affected: [],
			};
		else if (endpoint === "add")
			json = {
				collaborator: {
					...zoe,
					userId: `member-${input.email}`,
					email: input.email,
					name: null,
				},
			};
		else if (endpoint === "previewRemove" || endpoint === "remove")
			json = {
				affected: [
					{ ...kai, oldRole: "build", newRole: null },
					{ ...zoe, oldRole: "use", newRole: null },
				].map(({ userId, email, name, oldRole, newRole }) => ({
					userId,
					email,
					name,
					oldRole,
					newRole,
				})),
			};
		else if (endpoint === "createLink")
			json = {
				key: KEY,
				link: {
					id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
					role: input.role,
					label: input.label ?? null,
					createdBy: { userId: "member-robin", email: null, name: "Robin" },
					createdAt: "2026-10-25T11:00:00.000Z",
					canRevoke: true,
					canEdit: true,
				},
			};
		else if (endpoint === "events")
			return route.fulfill({
				status: 503,
				json: {
					json: {
						code: "INTERNAL_SERVER_ERROR",
						message: "Event stream unavailable",
					},
				},
			});
		else if (endpoint === "access") {
			if (options.denied)
				return route.fulfill({
					status: 403,
					json: { json: { code: "FORBIDDEN", message: "Access changed" } },
				});
			json = { role: options.runtime ?? "use" };
		} else if (endpoint === "open") {
			if (options.denied) {
				await route.fulfill({
					status: 403,
					contentType: "application/json",
					body: JSON.stringify({
						json: {
							defined: false,
							code: "FORBIDDEN",
							status: 403,
							message: "You don't have access to this workspace",
						},
					}),
				});
				return;
			}
			json = {
				workspace: {
					id: WORKSPACE_ID,
					title: "Reddit research",
					ownerName: "Robin Fictional",
				},
				role: options.runtime ?? "use",
				isOwner: false,
				capability: {
					workspaceId: WORKSPACE_ID,
					appId: null,
					role: "use",
					operations: [
						"app.connect",
						"app.render",
						"metadata.read",
						"presence.read",
					],
					actingUserId: "member-zoe",
					openedAt: "2026-10-25T11:00:00.000Z",
				},
				apps: [
					{
						id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
						name: "Thread finder",
						description: "Finds threads worth answering",
						entry: options.runtime ? "tedix:runtime/v1" : null,
					},
				],
			};
		} else if (endpoint === "events") {
			// Like the server's long poll: answer at once without `after`, else
			// hold until access changes or the wait runs out. Losing access
			// refuses the stream, like every workspace read.
			const deadline =
				input.after === undefined
					? 0
					: Date.now() + Math.min(Number(input.waitMs ?? 0), 20_000);
			while (
				!options.denied &&
				accessState() === eventState &&
				Date.now() < deadline &&
				!page.isClosed()
			)
				await new Promise((resolve) => setTimeout(resolve, 50));
			if (page.isClosed()) return;
			if (options.denied)
				return route
					.fulfill({
						status: 403,
						json: { json: { code: "FORBIDDEN", message: "Access changed" } },
					})
					.catch(() => {});
			const kinds: string[] = [];
			if (input.after !== undefined && accessState() !== eventState) {
				eventState = accessState();
				eventCursor += 1;
				kinds.push("access");
			}
			return route
				.fulfill({
					contentType: "application/json",
					body: JSON.stringify({ json: { cursor: eventCursor, kinds } }),
				})
				.catch(() => {});
		} else if (endpoint === "listShared") json = { items: [] };
		// Only an organization workspace asks which organization this is.
		else if (endpoint === "getContext")
			json = {
				organization: { name: "Fictional Org" },
				// The app share panel reads the signed-in person's permissions.
				authority: { role: "member", permissions: ["os:author"] },
			};
		// Typing in the invite field looks colleagues up by name; none match here.
		else if (endpoint === "suggestPeople") json = { people: [] };
		else throw new Error(`Unexpected request ${endpoint}`);
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json }),
		});
	});
	return calls;
}

async function expectCall(calls: Calls, endpoint: string, expected: unknown) {
	for (let attempt = 0; attempt < 50 && !calls[endpoint]; attempt++)
		await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(calls[endpoint]?.[0], expected);
}

async function assertFits(page: Page, width: number, label: string) {
	const metrics = await page.evaluate(() => ({
		overflow: document.documentElement.scrollWidth - innerWidth,
		dialog: (() => {
			const dialog = document.querySelector('[role="dialog"]');
			if (!dialog) return null;
			const { x, width } = dialog.getBoundingClientRect();
			return { x, right: x + width };
		})(),
	}));
	assert(metrics.overflow <= 1, `${label}: ${JSON.stringify(metrics)}`);
	if (metrics.dialog)
		assert(
			metrics.dialog.x >= 0 && metrics.dialog.right <= width + 1,
			`${label}: ${JSON.stringify(metrics)}`,
		);
}

const started = performance.now();
let cases = 0;
try {
	for (const recipientAccounts of [[], ["Calendar Service", "Mail Service"]]) {
		const page = await browser.newPage();
		await mockApi(page, { recipientAccounts });
		await page.goto(`${server.origin}${path}?view=app-share`);
		await page.getByRole("button", { name: "Share", exact: true }).click();
		const accounts = page.getByRole("region", { name: "Connected accounts" });
		await accounts.waitFor();
		assert.deepEqual(
			await accounts.getByRole("listitem").allTextContents(),
			recipientAccounts,
		);
		const create = page.getByRole("button", { name: "Create link" });
		await accounts
			.getByText(
				recipientAccounts.length
					? "need to connect their own"
					: "People don't need to connect any accounts of their own.",
				{ exact: false },
			)
			.waitFor();
		// A colleague can connect their own account, so sharing stays possible.
		assert(await create.isEnabled());
		await page.close();
		cases++;
	}
	{
		const page = await browser.newPage({
			viewport: { width: 1280, height: 900 },
		});
		const permissions: { runtime: "build" | "use"; denied: boolean } = {
			runtime: "build",
			denied: false,
		};
		const calls = await mockApi(page, permissions);
		await page.goto(`${server.origin}${path}?view=workspace`);
		await page.locator("[data-live-workspace]").waitFor();
		permissions.runtime = "use";
		const downgradeAt = performance.now();
		await page
			.getByText("Can use", { exact: true })
			.waitFor({ timeout: 6_000 });
		assert.equal(await page.locator("[data-live-workspace]").count(), 0);
		await page.locator("[data-app-runtime-frame]").waitFor();
		const downgradeMs = Math.round(performance.now() - downgradeAt);
		permissions.denied = true;
		const removalAt = performance.now();
		await page.locator("[data-access-denied]").waitFor({ timeout: 6_000 });
		assert.equal(await page.locator("[data-app-runtime-frame]").count(), 0);
		assert(!(await page.textContent("body"))?.includes("Reddit research"));
		assert.equal(calls.open?.length, 1);
		const removalMs = Math.round(performance.now() - removalAt);
		await page.screenshot({
			path: `${directory}/live-access-revoked.png`,
			fullPage: true,
		});
		console.log(
			`PASS open workspace downgrade ${downgradeMs}ms, removal ${removalMs}ms; no reload`,
		);
		await page.close();
		cases++;
	}
	for (const [width, theme] of [
		[1280, "light"],
		[375, "dark"],
	] as const) {
		const viewport = { width, height: 900 };
		// The Share dialog.
		{
			const page = await browser.newPage({ viewport, colorScheme: theme });
			const calls = await mockApi(page);
			await page.goto(`${server.origin}${path}?theme=${theme}`);
			const dialog = page.getByRole("dialog");
			await dialog
				.getByRole("heading", { name: "Share “Reddit research”" })
				.waitFor();
			await dialog.getByText("Invite people or share a link.").waitFor();
			// The person looking at the dialog is marked on their own row.
			await dialog.getByText("Kai Fictional (you)", { exact: true }).waitFor();
			// What the workspace draws on is named before anyone is invited.
			const connected = dialog.getByRole("region", {
				name: "Connected data in this workspace",
			});
			await connected
				.getByText("Community inbox with a rather long source name")
				.waitFor();
			await connected
				.getByText(
					"Gmail · shared organization account · used by 1 file and 1 app",
				)
				.waitFor();
			await assertFits(page, width, `dialog ${width} ${theme}`);

			// Several addresses go in at once; each is added on its own.
			await dialog
				.getByLabel("Names or email addresses")
				.fill("lee@example.test, sam@example.test");
			await dialog
				.getByRole("button", { name: "Invite 2 people", exact: true })
				.click();
			const invited = dialog.locator("[data-invited-link]");
			await invited
				.getByText(
					"Added lee@example.test and sam@example.test. Tedix tells them; you can also send this link",
				)
				.waitFor();
			assert.equal(
				await invited.locator("[data-share-url]").textContent(),
				`${server.origin}/shared/workspace/${WORKSPACE_ID}`,
			);
			await invited.getByRole("button", { name: "Copy link" }).waitFor();
			assert.equal(
				await dialog.getByLabel("Names or email addresses").inputValue(),
				"",
			);
			assert.deepEqual(calls.add, [
				{
					workspaceId: WORKSPACE_ID,
					email: "lee@example.test",
					role: "use",
				},
				{
					workspaceId: WORKSPACE_ID,
					email: "sam@example.test",
					role: "use",
				},
			]);
			await assertFits(page, width, `invited ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/dialog-invited-${width}-${theme}.png`,
				fullPage: true,
			});

			// Owners change a person's role in place from their row.
			await dialog
				.getByRole("combobox", { name: "Role for Zoe Fictional" })
				.click();
			await page.getByRole("option", { name: "Can build" }).click();
			await dialog
				.getByRole("combobox", { name: "Role for Kai Fictional" })
				.waitFor();
			await expectCall(calls, "setRole", {
				workspaceId: WORKSPACE_ID,
				userId: "member-zoe",
				role: "build",
			});

			// A link's settings change without minting or showing its URL.
			await dialog
				.getByRole("button", {
					name: "Options for Reviewers with a rather long link name",
				})
				.click();
			await page.getByRole("menuitem", { name: "Edit settings" }).click();
			const settings = dialog.locator("[data-link-settings]");
			await settings.getByLabel("Link name").fill("Reviewers");
			await assertFits(page, width, `link settings ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/dialog-link-settings-${width}-${theme}.png`,
				fullPage: true,
			});
			await settings.getByRole("button", { name: "Save" }).click();
			await settings.waitFor({ state: "detached" });
			await expectCall(calls, "updateLink", {
				workspaceId: WORKSPACE_ID,
				linkId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
				role: "use",
				label: "Reviewers",
			});
			assert.equal(await dialog.locator("[data-fresh-link]").count(), 0);
			assert.equal(calls.copyLink, undefined);

			await dialog
				.getByRole("button", { name: "Options for Kai Fictional" })
				.click();
			await page
				.getByRole("menuitem", { name: "Remove Kai Fictional" })
				.click();
			const confirm = dialog.locator("[data-removal-confirm]");
			await confirm.getByText("This also removes Zoe Fictional.").waitFor();
			await confirm.getByText("Keep Zoe Fictional at can use").click();
			await assertFits(page, width, `confirm ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/dialog-confirm-${width}-${theme}.png`,
				fullPage: true,
			});
			await confirm
				.getByRole("button", { name: "Remove", exact: true })
				.click();
			await confirm.waitFor({ state: "detached" });
			assert.deepEqual(calls.remove?.[0], {
				workspaceId: WORKSPACE_ID,
				target: { kind: "user", userId: "member-kai" },
				keepUserIds: ["member-zoe"],
			});

			// General access is one dropdown: a sign-in link at a role, or the
			// no-sign-in link. Each new link is shown once, with Copy link.
			const access = dialog.getByRole("combobox", {
				name: "General access",
			});
			assert.equal(
				(await access.textContent())?.trim(),
				"Anyone with the link can use",
				"the existing link sets the shown access",
			);
			await access.click();
			await page
				.getByRole("option", { name: "Anyone with the link can build" })
				.click();
			// Choosing a role gives the person their own link at once, unnamed.
			const fresh = dialog.locator("[data-fresh-link]");
			await fresh.waitFor();
			const text = await fresh.textContent();
			assert(
				text?.includes(`/shared/workspace/${WORKSPACE_ID}#share=${KEY}`),
				text ?? "",
			);
			await fresh.getByRole("button", { name: "Copy link" }).waitFor();
			assert.deepEqual(calls.createLink?.[0], {
				workspaceId: WORKSPACE_ID,
				role: "build",
			});
			// A link for one group gets a name and is made separately.
			await dialog.getByRole("button", { name: "New named link" }).click();
			const newLink = dialog.locator("[data-new-link]");
			await newLink.getByLabel("Name this link").fill("Partners");
			await assertFits(page, width, `name link ${width} ${theme}`);
			await newLink.getByRole("button", { name: "Create link" }).click();
			await newLink.waitFor({ state: "detached" });
			await fresh.waitFor();
			assert.deepEqual(calls.createLink?.[1], {
				workspaceId: WORKSPACE_ID,
				role: "use",
				label: "Partners",
			});
			assert.equal(await page.getByRole("dialog").count(), 1);
			assert.equal(await page.locator(".kumo-popover-popup").count(), 0);
			await assertFits(page, width, `link ${width} ${theme}`);

			await access.click();
			await page
				.getByRole("option", {
					name: "Anyone with the link can view, no sign-in",
				})
				.click();
			const publicUrl = dialog.locator("[data-public-url]");
			await publicUrl.waitFor();
			const publicText = await publicUrl.textContent();
			assert(
				publicText?.includes(`/s/${PUBLIC_ID}`) &&
					!publicText.includes("#token="),
				publicText ?? "",
			);
			await publicUrl.getByRole("button", { name: "Copy link" }).waitFor();
			assert.equal(await dialog.locator("[data-fresh-link]").count(), 0);
			assert.deepEqual(calls["public:create"]?.[0], {
				resourceType: "workspace",
				resourceId: WORKSPACE_ID,
				role: "use",
				access: "anyone_with_link",
				revisionMode: "living",
			});
			assert.equal(
				(await access.textContent())?.trim(),
				"Anyone with the link can view, no sign-in",
			);
			await assertFits(page, width, `public ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/dialog-${width}-${theme}.png`,
				fullPage: true,
			});
			await page.close();
			cases++;
		}
		if (width === 1280) continue;

		// An organization workspace: General access agrees with the list of
		// people, and says what links are for.
		{
			const page = await browser.newPage({ viewport, colorScheme: theme });
			await mockApi(page);
			await page.goto(`${server.origin}${path}?theme=${theme}&visibility=org`);
			const dialog = page.getByRole("dialog");
			await dialog
				.getByText("Everyone in Fictional Org", { exact: true })
				.waitFor();
			await dialog
				.getByText(
					"Everyone in Fictional Org can build here without a link. Links and invites are for people outside Fictional Org.",
				)
				.waitFor();
			await dialog.getByRole("combobox", { name: "General access" }).click();
			await page
				.getByRole("option", {
					name: "Everyone in Fictional Org, and people invited",
				})
				.waitFor();
			assert.equal(
				await page.getByRole("option", { name: "Only people invited" }).count(),
				0,
			);
			await assertFits(page, width, `organization ${width} ${theme}`);
			await page.close();
			cases++;
		}
		// The collaborator's page, with the key stripped from the address bar.
		{
			const page = await browser.newPage({ viewport, colorScheme: theme });
			const calls = await mockApi(page);
			await page.goto(
				`${server.origin}${path}?theme=${theme}&view=page#share=${KEY}`,
			);
			await page.getByRole("heading", { name: "Reddit research" }).waitFor();
			await page.getByText("Can use").waitFor();
			await page.getByText("Thread finder").waitFor();
			assert.equal(
				await page.getByRole("button", { name: "Open workspace" }).count(),
				0,
			);
			assert.deepEqual(calls.open?.[0], {
				workspaceId: WORKSPACE_ID,
				shareKey: KEY,
			});
			assert.equal(new URL(page.url()).hash, "");
			await assertFits(page, width, `page ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/page-${width}-${theme}.png`,
				fullPage: true,
			});
			await page.close();
			cases++;
		}
		for (const role of ["use", "build"] as const) {
			const page = await browser.newPage({ viewport, colorScheme: theme });
			const calls = await mockApi(page, { runtime: role });
			await page.goto(`${server.origin}${path}?theme=${theme}&view=page`);
			const app = page
				.frameLocator('iframe[title="Thread finder"]')
				.frameLocator("iframe");
			await app.getByText(role, { exact: true }).waitFor();
			await app
				.getByText("Shared content: Granted document", { exact: true })
				.waitFor();
			await app.getByRole("button", { name: "Run app" }).click();
			await app.getByRole("status").filter({ hasText: "Count: 1" }).waitFor();
			assert.equal(calls.client?.length, 1);
			assert.equal(calls.readOutput?.length, 1);
			assert.equal(calls.call?.length, 1);
			assert.equal(
				await page.getByRole("button", { name: "Open workspace" }).count(),
				role === "build" ? 1 : 0,
			);
			await assertFits(page, width, `runtime ${role} ${width} ${theme}`);
			await page.screenshot({
				path: `${directory}/runtime-${role}-${width}-${theme}.png`,
				fullPage: true,
			});
			await page.close();
			cases++;
		}
		{
			const page = await browser.newPage({ viewport, colorScheme: theme });
			await mockApi(page, { runtime: "use", clientDenied: true });
			await page.goto(`${server.origin}${path}?theme=${theme}&view=page`);
			await page.getByText("This app is unavailable").waitFor();
			assert.equal(await page.locator("[data-app-runtime-frame]").count(), 0);
			await assertFits(page, width, `runtime denied ${width} ${theme}`);
			await page.close();
			cases++;
		}
		// Access denied names nothing about the workspace.
		{
			const page = await browser.newPage({ viewport, colorScheme: theme });
			await mockApi(page, { denied: true });
			await page.goto(`${server.origin}${path}?theme=${theme}&view=page`);
			await page.getByText("You don't have access").waitFor();
			const body = (await page.textContent("body")) ?? "";
			assert(!body.includes("Reddit research"), body);
			assert(!body.includes("Robin"), body);
			await assertFits(page, width, `denied ${width} ${theme}`);
			await page.close();
			cases++;
		}
		console.log(`PASS workspace sharing ${width}px ${theme}`);
	}
} finally {
	await browser.close();
	await server.stop();
}
console.log(
	`${cases} sharing cases in ${((performance.now() - started) / 1000).toFixed(1)}s`,
);
