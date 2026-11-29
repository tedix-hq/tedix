import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

/**
 * Mobile (390x844) end-to-end verification for coding Web Push notifications:
 * 1. Foreground suppression when viewing the exact target, and foreground
 *    navigation when tapping a notification while on another OS screen.
 * 2. Background openWindow reopening the exact approval, question, or changed
 *    file on an Attempt while keeping notification title/body private.
 * 3. Stale notifications (decided approval, answered question, replaced
 *    Attempt, and missing changed file) surface explicit stale status.
 * 4. Destination authorization recheck blocks unauthorized file inspection and
 *    unauthorized interaction reads without leaking private content.
 */
const WORK_ITEM_ID = "00000070-0000-4000-8000-000000000001";
const LIVE_ATTEMPT_ID = "00000047-0000-4000-8000-000000000001";
const STALE_ATTEMPT_ID = "00000047-0000-4000-8000-000000000099";
const PROPOSAL_ID = "00000080-0000-4000-8000-000000000001";
const STALE_PROPOSAL_ID = "00000080-0000-4000-8000-000000000099";
const INTERACTION_ID = "00000081-0000-4000-8000-000000000001";
const STALE_INTERACTION_ID = "00000081-0000-4000-8000-000000000099";
const DENIED_INTERACTION_ID = "00000081-0000-4000-8000-000000000098";
const CHANGED_FILE = "packages/reports/src/churn-cohort.ts";
const MISSING_FILE = "packages/reports/src/reverted-file.ts";

async function runSwHarness(
	origin: string,
	windows: object[] = [],
): Promise<{
	dispatch: (name: string, extra: object) => Promise<void>;
	shown: Array<{
		title: string;
		options: { body: string; data?: { url?: string } };
	}>;
	opened: string[];
}> {
	const swSource = await readFile(
		new URL("../public/sw.js", import.meta.url),
		"utf8",
	);
	const handlers: Record<string, (event: unknown) => void> = {};
	const shown: Array<{
		title: string;
		options: { body: string; data?: { url?: string } };
	}> = [];
	const opened: string[] = [];
	const self = {
		location: { origin },
		addEventListener: (name: string, handler: (event: unknown) => void) => {
			handlers[name] = handler;
		},
		clients: {
			matchAll: async () => windows,
			openWindow: async (url: string) => {
				opened.push(url);
			},
			claim: async () => {},
		},
		registration: {
			showNotification: async (
				title: string,
				options: { body: string; data?: { url?: string } },
			) => {
				shown.push({ title, options });
			},
		},
		navigator: {},
	};
	runInNewContext(swSource, {
		self,
		URL,
		Promise,
		setTimeout,
		clearTimeout,
		MessageChannel,
		Number,
	});
	return {
		dispatch: async (name: string, extra: object) => {
			let work: Promise<unknown> | undefined;
			handlers[name]!({
				...extra,
				waitUntil: (promise: Promise<unknown>) => {
					work = promise;
				},
			});
			await work;
		},
		shown,
		opened,
	};
}

const server = await startFixtureServer(undefined, { shared: false });
const { origin } = server;
const screenshotDir = process.env.TEDIX_SCREENSHOT_DIR;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

let browser: Browser | undefined;
try {
	// 1. Service worker foreground suppression, foreground navigate, and background openWindow
	{
		// Foreground suppression when viewing matching target
		const visibleClient = {
			url: `${origin}/work/items/${WORK_ITEM_ID}`,
			visibilityState: "visible",
			focused: true,
			postMessage: (_msg: object, ports: MessagePort[]) =>
				ports[0]!.postMessage({ conversationId: `work-item:${WORK_ITEM_ID}` }),
		};
		const swFgSuppress = await runSwHarness(origin, [visibleClient]);
		await swFgSuppress.dispatch("push", {
			data: {
				json: () => ({
					title: "Changes ready to review",
					body: "Open Tedix to review a changed file on this run.",
					url: `/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(CHANGED_FILE)}`,
					conversationId: `work-item:${WORK_ITEM_ID}`,
					tag: `work-attempt-file:${WORK_ITEM_ID}:${LIVE_ATTEMPT_ID}`,
				}),
			},
		});
		assert.equal(
			swFgSuppress.shown.length,
			0,
			"foreground matching Work Item suppresses push notification",
		);

		// Foreground navigation when user is on another screen
		const navigated: string[] = [];
		let focusedCount = 0;
		const otherVisibleClient = {
			url: `${origin}/work?view=deck`,
			visibilityState: "visible",
			focused: true,
			postMessage: (_msg: object, ports: MessagePort[]) =>
				ports[0]!.postMessage({ conversationId: "other-screen" }),
			navigate: async (url: string) => {
				navigated.push(url);
			},
			focus: async () => {
				focusedCount += 1;
			},
		};
		const swFgNav = await runSwHarness(origin, [otherVisibleClient]);
		const fileUrl = `/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(CHANGED_FILE)}`;
		await swFgNav.dispatch("push", {
			data: {
				json: () => ({
					title: "Changes ready to review",
					body: "Open Tedix to review a changed file on this run.",
					url: fileUrl,
					conversationId: `work-item:${WORK_ITEM_ID}`,
					tag: `work-attempt-file:${WORK_ITEM_ID}:${LIVE_ATTEMPT_ID}`,
				}),
			},
		});
		assert.equal(swFgNav.shown.length, 1);
		assert.equal(swFgNav.shown[0]!.title.includes(CHANGED_FILE), false);
		assert.equal(swFgNav.shown[0]!.options.body.includes(CHANGED_FILE), false);
		await swFgNav.dispatch("notificationclick", {
			notification: {
				close: () => {},
				data: swFgNav.shown[0]!.options.data,
			},
		});
		assert.deepEqual(navigated, [`${origin}${fileUrl}`]);
		assert.equal(focusedCount, 1);

		// Background openWindow for exact approval, question, and changed file
		const swBg = await runSwHarness(origin, []);
		const bgUrls = [
			`/work/approvals?proposal=${PROPOSAL_ID}`,
			`/work/interactions/${INTERACTION_ID}`,
			fileUrl,
		];
		for (const url of bgUrls) {
			await swBg.dispatch("notificationclick", {
				notification: { close: () => {}, data: { url } },
			});
		}
		assert.deepEqual(
			swBg.opened,
			bgUrls.map((url) => `${origin}${url}`),
		);
		console.log(
			"PASS SW mobile coding notifications: foreground suppress, foreground navigate, background openWindow, private payloads",
		);
	}

	browser = await chromium.launch({ headless: true });
	const page = await browser.newPage({
		viewport: { width: 390, height: 844 },
		colorScheme: "light",
	});
	page.setDefaultTimeout(20_000);

	let allowRawRepoAccess = true;
	let inspectCalls = 0;

	await page.route("**/api/rpc/userSettings/getContext", async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		if (body?.json?.authority) {
			body.json.authority = allowRawRepoAccess
				? {
						...body.json.authority,
						role: "owner",
						permissions: [
							...new Set([
								...(body.json.authority.permissions ?? []),
								"secrets:manage",
							]),
						],
					}
				: {
						...body.json.authority,
						role: "member",
						permissions: (body.json.authority.permissions ?? []).filter(
							(p: string) => p !== "secrets:manage",
						),
					};
		}
		await route.fulfill({ response, json: body });
	});

	await page.route("**/api/rpc/workApprovals/listInbox", async (route) => {
		await route.fulfill({
			json: {
				json: {
					data: [
						{
							proposal: {
								id: PROPOSAL_ID,
								orgId: "org_local_demo",
								workItemId: WORK_ITEM_ID,
								workItemVersion: 1,
								version: 1,
								action: "acceptance",
								authorityKey: "work:start",
								proposal: { scope: "repo" },
								requesterType: "tedi",
								requesterId: "tedi-1",
								approverType: "user",
								approverId: "user-1",
								requestRationale: "Approve coding run on mobile",
								status: "pending",
								expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
								createdAt: new Date().toISOString(),
							},
							effectiveStatus: "pending",
							canDecide: true,
							workItem: {
								id: WORK_ITEM_ID,
								title: "Rebuild weekly churn cohort query",
							},
							decision: null,
						},
					],
					hasMore: false,
					nextCursor: null,
				},
			},
		});
	});

	await page.route("**/api/rpc/workInteractions/get", async (route) => {
		const url = new URL(route.request().url());
		const data =
			route.request().method() === "GET"
				? JSON.parse(url.searchParams.get("data") ?? "{}")
				: route.request().postDataJSON();
		const requestId = (data?.json ?? data)?.requestId;
		if (requestId === DENIED_INTERACTION_ID) {
			await route.fulfill({
				status: 403,
				json: {
					json: {
						defined: true,
						code: "FORBIDDEN",
						status: 403,
						message: "You do not have access to this request.",
					},
				},
			});
			return;
		}
		const isStale = requestId === STALE_INTERACTION_ID;
		await route.fulfill({
			json: {
				json: {
					request: {
						id: requestId,
						orgId: "org_local_demo",
						workItemId: WORK_ITEM_ID,
						caseId: null,
						projectId: null,
						kind: "question",
						subject: isStale
							? "Already answered coding question"
							: "Keep legacy export column?",
						prompt: isStale
							? "This question was already resolved."
							: "Should the migration preserve the legacy CSV export column?",
						creatorType: "external_agent",
						creatorId: "agent-1",
						targetType: "user",
						targetId: "user-1",
						status: isStale ? "resolved" : "open",
						version: 1,
						requestedAt: new Date().toISOString(),
						dueAt: null,
						expiresAt: null,
						resolvedAt: isStale ? new Date().toISOString() : null,
						metadata: {},
					},
					effectiveState: isStale ? "resolved" : "open",
					canRespond: !isStale,
					canCancel: false,
					responses: {
						data: isStale
							? [
									{
										id: "00000082-0000-4000-8000-000000000001",
										requestId,
										responderType: "user",
										responderId: "user-1",
										responseKind: "answer",
										body: "Yes, keep it.",
										createdAt: new Date().toISOString(),
										metadata: {},
									},
								]
							: [],
						hasMore: false,
						nextCursor: null,
					},
					drafts: [],
				},
			},
		});
	});

	await page.route(
		"**/api/rpc/workItems/inspectAttemptRepository",
		async (route) => {
			inspectCalls += 1;
			const url = new URL(route.request().url());
			const data =
				route.request().method() === "GET"
					? JSON.parse(url.searchParams.get("data") ?? "{}")
					: route.request().postDataJSON();
			const input = data?.json ?? data;
			const base = {
				baselineSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				currentSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
				generationId: "gen-1",
				observedAt: new Date().toISOString(),
				exitCode: 0,
				truncated: false,
				timedOut: false,
				truncationReasons: [],
			};
			if (input.operation === "status") {
				await route.fulfill({
					json: {
						json: {
							...base,
							kind: "git",
							files: [
								{
									path: CHANGED_FILE,
									status: "modified",
									rawStatus: "M",
									untracked: false,
								},
							],
						},
					},
				});
				return;
			}
			const diffText = `@@ -1,2 +1,3 @@\n export function cohort() {\n+  return "mobile-verified";\n }\n`;
			await route.fulfill({
				json: {
					json: {
						...base,
						kind: "git",
						size: diffText.length,
						dataBase64: Buffer.from(diffText, "utf8").toString("base64"),
						hunks: [
							{
								header: "@@ -1,2 +1,3 @@",
								lines: [
									{
										kind: "context",
										oldLine: 1,
										newLine: 1,
										content: "export function cohort() {",
									},
									{
										kind: "addition",
										oldLine: null,
										newLine: 2,
										content: '  return "mobile-verified";',
									},
									{ kind: "context", oldLine: 2, newLine: 3, content: "}" },
								],
							},
						],
					},
				},
			});
		},
	);

	// 2. Exact Approval (active) + Stale Approval on 390px mobile
	await page.goto(`${origin}/work/approvals?proposal=${PROPOSAL_ID}`);
	const focusedCard = page.locator('[data-focused-approval="true"]');
	await focusedCard.waitFor();
	assert.match(await focusedCard.innerText(), /Approve coding run on mobile/);
	assert.equal(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth + 1,
		),
		true,
		"mobile approval view has no horizontal overflow",
	);
	if (screenshotDir) {
		await page.screenshot({
			path: `${screenshotDir}/mobile-approval-exact.png`,
			fullPage: true,
		});
	}

	await page.goto(`${origin}/work/approvals?proposal=${STALE_PROPOSAL_ID}`);
	const staleApproval = page.locator('[data-stale-notification="true"]');
	await staleApproval.waitFor();
	assert.match(
		await staleApproval.innerText(),
		/This approval notification is no longer active/,
	);
	if (screenshotDir) {
		await page.screenshot({
			path: `${screenshotDir}/mobile-approval-stale.png`,
			fullPage: true,
		});
	}
	console.log("PASS mobile exact approval + stale approval (390px)");

	// 3. Exact Question (active) + Stale Question + Access Recheck (403)
	await page.goto(`${origin}/work/interactions/${INTERACTION_ID}`);
	await page
		.getByRole("heading", { name: "Keep legacy export column?" })
		.waitFor();
	await page
		.getByText("Should the migration preserve the legacy CSV export column?")
		.first()
		.waitFor();
	if (screenshotDir) {
		await page.screenshot({
			path: `${screenshotDir}/mobile-question-exact.png`,
			fullPage: true,
		});
	}

	await page.goto(`${origin}/work/interactions/${STALE_INTERACTION_ID}`);
	await page
		.getByRole("heading", { name: "Already answered coding question" })
		.waitFor();
	assert.equal(
		await page.getByRole("button", { name: "Answer", exact: true }).count(),
		0,
		"stale resolved question does not offer active Answer button",
	);

	await page.goto(`${origin}/work/interactions/${DENIED_INTERACTION_ID}`);
	await page.getByRole("alert").first().waitFor();
	assert.equal(
		await page
			.getByRole("heading", { name: "Keep legacy export column?" })
			.count(),
		0,
		"unauthorized interaction never leaks private content",
	);
	console.log(
		"PASS mobile exact question + stale question + 403 access recheck (390px)",
	);

	// 4. Exact Changed File on Live Attempt (authorized)
	await page.goto(
		`${origin}/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(CHANGED_FILE)}`,
	);
	await page.getByText(CHANGED_FILE).first().waitFor();
	await page.getByText('return "mobile-verified";').first().waitFor();
	assert.equal(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth + 1,
		),
		true,
		"mobile changed file view has no horizontal overflow",
	);
	if (screenshotDir) {
		await page.screenshot({
			path: `${screenshotDir}/mobile-changed-file-exact.png`,
			fullPage: true,
		});
	}

	// 5. Stale Changed File (missing from working tree)
	await page.goto(
		`${origin}/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(MISSING_FILE)}`,
	);
	const staleFile = page.locator('[data-stale-notification="true"]');
	await staleFile.waitFor();
	assert.match(
		await staleFile.innerText(),
		/is no longer in the current working tree changes/,
	);

	// 6. Stale Attempt (replaced/earlier Attempt)
	await page.goto(
		`${origin}/work/items/${WORK_ITEM_ID}?attempt=${STALE_ATTEMPT_ID}&file=${encodeURIComponent(CHANGED_FILE)}`,
	);
	const staleAttempt = page.locator('[data-stale-notification="true"]');
	await staleAttempt.waitFor();
	assert.match(
		await staleAttempt.innerText(),
		/This notification is for an earlier or finished run/,
	);
	if (screenshotDir) {
		await page.screenshot({
			path: `${screenshotDir}/mobile-changed-file-stale.png`,
			fullPage: true,
		});
	}

	// 7. Access Recheck: unauthorized user opening exact changed-file notification
	allowRawRepoAccess = false;
	const callsBeforeDenied = inspectCalls;
	await page.goto(
		`${origin}/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(CHANGED_FILE)}`,
	);
	await page
		.getByText(
			"Raw changes require owner or admin access and secrets management permission.",
		)
		.waitFor();
	assert.equal(
		inspectCalls,
		callsBeforeDenied,
		"unauthorized changed-file deep link makes zero raw inspection calls",
	);
	console.log(
		"PASS mobile exact changed file + stale file + stale attempt + unauthorized access recheck (390px)",
	);
} finally {
	await browser?.close();
	await server.stop();
}
