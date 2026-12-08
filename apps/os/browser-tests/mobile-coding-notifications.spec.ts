import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, type Browser } from "playwright";
import { startFixtureServer } from "./fixture-server";

// Journey: on a phone, someone taps a coding notification and lands on the
// exact approval, question or changed file of a live run; when that approval
// was decided, the question answered, the run replaced or the file reverted,
// the page says the notification is stale, and when they lack access the page
// shows an error without the private content or a raw file read. The service
// worker's routing of these links belongs to src/lib/web-push-worker.test.ts.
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

const server = await startFixtureServer(undefined, { shared: false });
const { origin } = server;
const screenshotDir = process.env.TEDIX_SCREENSHOT_DIR;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

let browser: Browser | undefined;
try {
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

	// 1. Exact approval, then a decided (stale) approval
	await page.goto(
		`${origin}/work?tab=needs-you&type=approvals&proposal=${PROPOSAL_ID}`,
	);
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

	await page.goto(
		`${origin}/work?tab=needs-you&type=approvals&proposal=${STALE_PROPOSAL_ID}`,
	);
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

	// 2. Exact question, an answered (stale) question, and a 403 that leaks nothing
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

	// 3. Exact Changed File on Live Attempt (authorized)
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

	// 4. Stale Changed File (missing from working tree)
	await page.goto(
		`${origin}/work/items/${WORK_ITEM_ID}?attempt=${LIVE_ATTEMPT_ID}&file=${encodeURIComponent(MISSING_FILE)}`,
	);
	const staleFile = page.locator('[data-stale-notification="true"]');
	await staleFile.waitFor();
	assert.match(
		await staleFile.innerText(),
		/is no longer in the current working tree changes/,
	);

	// 5. Stale Attempt (replaced/earlier Attempt)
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

	// 6. Access Recheck: unauthorized user opening exact changed-file notification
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
