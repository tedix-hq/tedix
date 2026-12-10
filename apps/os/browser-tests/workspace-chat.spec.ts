import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";
import {
	controlSelector,
	describeControl,
	focusClipAudit,
} from "./focus-clip-page";

// Journey: in a workspace chat pane at phone width, someone picks a model and
// a tedi from Chat settings without losing their draft, attaches a file, sends
// (retrying once after an error), reads the reply's details, approves changes
// asked for in other chats from the tray, sees a Connect card and mentions a
// tedi, with focus rings and cards inside the pane. A slow image keeps the
// latest reply in view, and Jump to latest returns focus to the composer.
// A finished agent run's report survives a reload and folds into its run card.
const server = await startFixtureServer("/browser-tests/workspace-chat.html");
const browser = await chromium.launch({ headless: true });
try {
	// One phone width: the fixture caps the pane at 720px, so the narrow pane
	// is the layout that can break, and the behaviour does not depend on width.
	const width = 375;
	const theme = "dark";
	const page = await browser.newPage({
		viewport: { width, height: 844 },
		reducedMotion: "reduce",
	});
	try {
		const sent: Record<string, unknown>[] = [];
		const decisions: Record<string, unknown>[] = [];
		/** Sends a frame to the open chat, as the workspace would. */
		let push: (frame: Record<string, unknown>) => void = () => {};
		await page.routeWebSocket(
			"**/workspace/fictional-workspace/chat",
			(socket) => {
				push = (frame) => socket.send(JSON.stringify(frame));
				socket.onMessage((raw) => {
					const frame = JSON.parse(String(raw));
					if (frame.type === "decide_approvals") {
						decisions.push(frame);
						// The first change lands, the second fails, the third is left.
						push({
							type: "approval.decided",
							seq: 20,
							at: new Date().toISOString(),
							conversationId: "c2",
							approvalId: frame.approvalIds[0],
							decision: "approve",
							by: "person",
						});
						push({
							type: "approval.decided",
							seq: 21,
							at: new Date().toISOString(),
							conversationId: "c2",
							approvalId: frame.approvalIds[1],
							decision: "approve",
							by: "person",
						});
						push({
							type: "approvals.decided",
							runId: frame.runId,
							decision: "approve",
							total: 3,
							done: 1,
							alreadyDecided: 0,
							stopped: {
								approvalId: frame.approvalIds[1],
								reason: "failed",
								error: "The document changed since this was proposed",
							},
						});
					} else if (frame.type === "subscribe") {
						socket.send(
							JSON.stringify({
								type: "hello",
								waiting: [],
								cursor: 0,
								serverTime: new Date().toISOString(),
								conversations: [],
								models: [
									{
										id: "azure-openai/configured",
										label: "Configured Workspace Model",
									},
								],
							}),
						);
						socket.send(
							JSON.stringify({ type: "caught_up", conversationId: "c1" }),
						);
					} else if (frame.type === "send_turn") {
						sent.push(frame);
						if (sent.length === 1) {
							socket.send(
								JSON.stringify({
									type: "error",
									code: "failed",
									message:
										"The selected file is unavailable. Remove it and try again.",
									clientTurnId: frame.clientTurnId,
								}),
							);
							return;
						}
						const firstSeq = sent.length === 2 ? 1 : 50;
						const base = {
							at: new Date().toISOString(),
							conversationId: "c1",
							turnId: frame.clientTurnId,
						};
						for (const event of [
							{
								type: "turn.started",
								seq: firstSeq,
								text: frame.text,
								attachments: [
									{
										outputId: "native-doc",
										title: "Planning notes",
										revision: 2,
										revisionId: "r2",
									},
								],
								authorId: "person-subject",
								authorKind: "person",
							},
							{
								type: "turn.model",
								seq: firstSeq + 1,
								model: "provider-model-snapshot",
							},
							{
								type: "assistant.done",
								seq: firstSeq + 2,
								messageId: frame.clientTurnId,
								text: "Here is your answer.",
								model: "provider-model-snapshot",
								usage: {
									inputTokens: 120,
									outputTokens: 20,
									cachedInputTokens: 40,
									partial: true,
								},
							},
							{
								type: "turn.finished",
								seq: firstSeq + 3,
								status: "done",
								durationMs: 2000,
							},
						])
							socket.send(JSON.stringify({ ...base, ...event }));
						socket.send(
							JSON.stringify({
								type: "turn.accepted",
								clientTurnId: frame.clientTurnId,
								turnId: frame.clientTurnId,
								conversationId: "c1",
							}),
						);
					}
				});
			},
		);
		await page.goto(
			`${server.origin}/browser-tests/workspace-chat.html?theme=${theme}`,
		);
		// Agent, approval mode and model sit together behind the gear.
		const composerInput = page.getByRole("textbox", {
			name: "Message the workspace",
		});
		await composerInput.fill("Draft stays intact");
		const chatSettings = page.getByRole("button", {
			name: "Chat settings",
			exact: true,
		});
		const settingsDialog = page.getByRole("dialog", {
			name: "Chat settings",
		});
		await chatSettings.click();
		await settingsDialog.waitFor();
		// Inside click on non-interactive label keeps the popover open.
		await settingsDialog.getByText("Model", { exact: true }).click();
		assert.equal(await settingsDialog.isVisible(), true);
		const picker = page.getByRole("combobox", {
			name: "Model",
		});
		await picker.waitFor();
		await picker.click();
		const option = page.getByRole("option", {
			name: "Configured Workspace Model",
		});
		await option.waitFor();
		// Escape closes only the nested portaled Select, not Chat settings.
		await page.keyboard.press("Escape");
		await option.waitFor({ state: "hidden" });
		assert.equal(await settingsDialog.isVisible(), true);
		await picker.click();
		await option.waitFor();
		assert.equal(await page.getByRole("option").count(), 1);
		await option.click();
		assert.equal(await settingsDialog.isVisible(), true);
		const agentPicker = page.getByRole("combobox", {
			name: "Replying agent",
		});
		await agentPicker.click();
		await page
			.getByRole("option", { name: "Personal Tedi", exact: true })
			.waitFor();
		assert.equal(
			await page.getByRole("option", { name: "Other Person’s Tedi" }).count(),
			0,
		);
		await page.getByRole("option", { name: "Operations Tedi" }).click();
		assert.match(await agentPicker.innerText(), /Operations Tedi/);
		assert.equal(await settingsDialog.isVisible(), true);
		// Outside click on nonfocusable thread dismisses the popover.
		await page.locator(".workspace-chat-thread").click({
			position: { x: 16, y: 16 },
		});
		await settingsDialog.waitFor({ state: "hidden" });
		assert.equal(await composerInput.inputValue(), "Draft stays intact");
		// Outside click on focusable composer dismisses and focuses it.
		await chatSettings.click();
		await settingsDialog.waitFor();
		await composerInput.click({ position: { x: 16, y: 16 } });
		await settingsDialog.waitFor({ state: "hidden" });
		assert(
			await composerInput.evaluate(
				(element) => document.activeElement === element,
			),
		);
		assert.equal(await composerInput.inputValue(), "Draft stays intact");
		// Escape dismisses and returns focus to the Chat settings trigger.
		await chatSettings.click();
		await settingsDialog.waitFor();
		await page.keyboard.press("Escape");
		await settingsDialog.waitFor({ state: "hidden" });
		assert(
			await chatSettings.evaluate(
				(element) => document.activeElement === element,
			),
		);
		// Tab past the last control leaves the popover and dismisses it.
		await chatSettings.click();
		await settingsDialog.waitFor();
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") === "Replying agent",
		);
		await picker.focus();
		await page.keyboard.press("Tab");
		await settingsDialog.waitFor({ state: "hidden" });
		// Shift-Tab past the first control and trigger dismisses it.
		await chatSettings.click();
		await settingsDialog.waitFor();
		await page.waitForFunction(
			() =>
				document.activeElement?.getAttribute("aria-label") === "Replying agent",
		);
		await page.keyboard.press("Shift+Tab");
		if (await settingsDialog.isVisible()) {
			await page.keyboard.press("Shift+Tab");
		}
		await settingsDialog.waitFor({ state: "hidden" });
		assert.equal(await composerInput.inputValue(), "Draft stays intact");
		await composerInput.fill("");
		await page.getByRole("button", { name: "Add files", exact: true }).click();
		const file = page.getByRole("button", {
			name: "Planning notes",
			exact: true,
		});
		await file.waitFor();
		await page.keyboard.press("Shift");
		const clipped = await page.evaluate(`(() => {
${describeControl}
${controlSelector}
${focusClipAudit}
return focusClipAudit();
})()`);
		assert.deepEqual(
			clipped,
			[],
			`${width} ${theme}: resource picker focus rings fit`,
		);
		await file.click();
		await page
			.getByRole("button", { name: "Remove Planning notes", exact: true })
			.waitFor();
		await page
			.getByRole("textbox", { name: "Message the workspace" })
			.fill("Show usage");
		await page.getByRole("button", { name: "Send", exact: true }).click();
		await page
			.getByRole("alert")
			.getByText(/selected file is unavailable/)
			.waitFor();
		assert.equal(
			await page
				.getByRole("textbox", { name: "Message the workspace" })
				.inputValue(),
			"Show usage",
		);
		await page
			.getByRole("button", { name: "Remove Planning notes", exact: true })
			.waitFor();
		await page.getByRole("button", { name: "Send", exact: true }).click();
		// A finished answer has no line under it; its time holds the details.
		await page.getByText("Here is your answer.").waitFor();
		assert(
			await composerInput.evaluate((input) => input === document.activeElement),
		);
		const turn = page.getByTestId("workspace-chat-turn");
		await turn.getByText("Ada Member", { exact: true }).waitFor();
		assert.equal(await page.locator(".workspace-chat-turn-footer").count(), 0);
		assert.equal(await page.getByText(/unavailable/i).count(), 0);
		// The time sits in the reply's hover row, hidden until hover or focus.
		const time = page.getByTestId("workspace-chat-turn-time");
		const hoverRow = page.getByTestId("workspace-chat-reply-actions-hover");
		assert.equal(
			await hoverRow.evaluate((node) => getComputedStyle(node).opacity),
			"0",
		);
		await time.focus();
		await page.waitForFunction(
			() =>
				getComputedStyle(
					document.querySelector(
						"[data-testid=workspace-chat-reply-actions-hover]",
					)!,
				).opacity === "1",
		);
		await time.hover();
		// Other controls' closed tooltips can still be in the DOM.
		const footer = page
			.getByRole("tooltip")
			.filter({ hasText: /provider-model-snapshot/ });
		await footer.waitFor();
		assert.equal(sent.length, 2);
		assert.equal(
			await page
				.getByRole("textbox", { name: "Message the workspace" })
				.inputValue(),
			"",
		);
		assert.equal(
			await page
				.getByRole("button", { name: "Remove Planning notes", exact: true })
				.count(),
			0,
		);
		assert.equal(sent[0]?.modelId, "azure-openai/configured");
		assert.deepEqual(sent[0]?.attachments, [{ outputId: "native-doc" }]);
		assert.equal(sent[0]?.tediId, "tedi-ops");
		assert.equal(sent[1]?.tediId, "tedi-ops");
		await page
			.getByRole("link", { name: "Planning notes", exact: true })
			.waitFor();
		assert.match(
			await page
				.getByRole("list", { name: "Message files", exact: true })
				.innerText(),
			/Revision 2/,
		);
		assert.match(await footer.innerText(), /Took 2s\s+provider-model-snapshot/);
		assert(!/tokens|[€$]/.test(await footer.innerText()));
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${width} ${theme}: horizontal overflow`,
		);
		await chatSettings.click();
		const box = await picker.boundingBox();
		assert(box && box.x >= 0 && box.x + box.width <= width);
		await chatSettings.click();
		await picker.waitFor({ state: "hidden" });

		// Two other chats ask for changes: the tray lists them above the
		// composer, grouped by file and marked as asked elsewhere.
		for (const [index, request] of [
			{ approvalId: "w1", conversationId: "c2", file: "Budget" },
			{ approvalId: "w2", conversationId: "c2", file: "Budget" },
			{ approvalId: "w3", conversationId: "c3", file: "Launch notes" },
		].entries())
			push({
				type: "approval.requested",
				seq: 10 + index,
				at: new Date().toISOString(),
				conversationId: request.conversationId,
				turnId: `t-${request.approvalId}`,
				stepId: `s-${request.approvalId}`,
				approvalId: request.approvalId,
				title: "Editing document blocks",
				reason: "approval_pending",
				target: { id: `out-${request.file}`, title: request.file },
			});
		const tray = page.getByTestId("workspace-chat-tray");
		await tray.getByText("Waiting for you (3)").waitFor();
		await tray.getByText("Asked in other chats").waitFor();
		await tray.getByText("2 requests · Asked in another chat").waitFor();
		await tray
			.getByRole("button", { name: "Approve all for Budget", exact: true })
			.waitFor();
		await tray.getByRole("button", { name: /Budget/, expanded: false }).click();
		await tray
			.getByRole("button", { name: /Budget/, expanded: true })
			.waitFor();
		await page.keyboard.press("Shift");
		assert.deepEqual(
			await page.evaluate(`(() => {
${describeControl}
${controlSelector}
${focusClipAudit}
return focusClipAudit();
})()`),
			[],
			`${width} ${theme}: tray focus rings fit`,
		);
		const trayBox = await tray.boundingBox();
		assert(trayBox, "tray is laid out");
		for (const control of await tray.getByRole("button").all()) {
			const at = await control.boundingBox();
			assert(
				at &&
					at.x >= trayBox.x - 1 &&
					at.x + at.width <= trayBox.x + trayBox.width + 1,
				`${width} ${theme}: a tray button leaves the tray`,
			);
		}
		const composer = await page
			.getByRole("textbox", { name: "Message the workspace" })
			.boundingBox();
		assert(
			composer && trayBox.y + trayBox.height <= composer.y,
			`${width} ${theme}: the tray sits above the composer`,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${width} ${theme}: horizontal overflow with the tray`,
		);
		// Approving everything goes oldest first and stops at the failure.
		await tray
			.getByRole("button", { name: "Approve all", exact: true })
			.click();
		await tray
			.getByRole("alert")
			.getByText(
				"Approved 1 of 3. “Editing document blocks: Budget” could not be applied: The document changed since this was proposed. The rest are still waiting.",
			)
			.waitFor();
		assert.deepEqual(decisions[0]?.approvalIds, ["w1", "w2", "w3"]);
		assert.equal(decisions[0]?.decision, "approve");
		await tray.getByText("Waiting for you (1)").waitFor();
		await tray.getByRole("button", { name: "Dismiss", exact: true }).click();
		assert.equal(await tray.getByRole("alert").count(), 0);
		// The agent asks to reconnect the exact account without leaving chat.
		const accountId = "11111111-1111-4111-8111-111111111111";
		await page.route("**/auth/session-broker/status", (route) =>
			route.fulfill({ json: { authenticated: true } }),
		);
		await page.route("**/auth/descope/v1/outbound/oauth/connect", (route) => {
			assert.equal(
				route.request().postDataJSON().connectionInstanceId,
				accountId,
			);
			return route.fulfill({
				json: { url: `${server.origin}/oauth/callback?status=success` },
			});
		});
		push({
			type: "connection.requested",
			seq: 40,
			at: new Date().toISOString(),
			conversationId: "c1",
			turnId: sent.at(-1)?.clientTurnId,
			requestId: "connect-1",
			resourceId: "calendar",
			resourceName: "Team calendar with a long descriptive name",
			providerId: "gmail",
			service: "Gmail",
			connectionScope: "personal",
			reconnect: true,
			connectionInstanceId: accountId,
			reason: "To check the dates of the open challenges.",
		});
		const connect = page.getByTestId("workspace-chat-connect");
		await connect.getByText("Reconnect Gmail").waitFor();
		await connect
			.getByText("To check the dates of the open challenges.")
			.waitFor();
		const reconnect = connect.getByRole("button", {
			name: "Reconnect account",
		});
		await reconnect.scrollIntoViewIfNeeded();
		await page.keyboard.press("Shift");
		assert.deepEqual(
			await page.evaluate(`(() => {
${describeControl}
${controlSelector}
${focusClipAudit}
return focusClipAudit();
})()`),
			[],
			`${width} ${theme}: the Connect card's focus ring fits`,
		);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
			`${width} ${theme}: horizontal overflow with a Connect card`,
		);
		const chatUrl = page.url();
		const chatDocument = await page.evaluate(() => performance.timeOrigin);
		const [popup] = await Promise.all([
			page.waitForEvent("popup"),
			reconnect.click(),
		]);
		await connect.getByText("Connected", { exact: true }).waitFor();
		assert.equal(page.url(), chatUrl);
		assert.equal(
			await page.evaluate(() => performance.timeOrigin),
			chatDocument,
		);
		await popup.close();
		const message = page.getByRole("textbox", {
			name: "Message the workspace",
		});
		await message.fill("@Pers");
		const mentions = page.getByRole("listbox", {
			name: "Mention a person or tedi",
			exact: true,
		});
		await mentions.getByRole("option", { name: "Personal Tedi" }).waitFor();
		// The menu follows the caret; it can mount before the positioner
		// measures it.
		await page.waitForFunction(() => {
			const input = document.querySelector(".workspace-chat-composer-input");
			const menu = document.getElementById(
				input?.getAttribute("aria-controls") ?? "",
			);
			return (
				menu &&
				input &&
				menu.getBoundingClientRect().x > input.getBoundingClientRect().x + 12
			);
		});
		await message.press("Enter");
		assert.equal(await message.inputValue(), "@Personal Tedi ");
		await message.pressSequentially("Please review the notes");
		await message.press("Enter");
		await page
			.getByText("@Personal Tedi Please review the notes", { exact: true })
			.waitFor();
		assert.equal(sent[2]?.tediId, "tedi-personal");
		push({
			type: "turn.started",
			seq: 54,
			at: new Date().toISOString(),
			conversationId: "c1",
			turnId: "agent-started",
			text: "I brought the planning notes.",
			authorId: "tedi-ops",
			authorKind: "tedi",
		});
		const agentMessage = page.getByTestId("workspace-chat-turn").filter({
			hasText: "I brought the planning notes.",
		});
		await agentMessage.getByText("Operations Tedi", { exact: true }).waitFor();
		assert.equal(
			await agentMessage.locator('[data-entity-kind="tedi"]').count(),
			1,
		);
		const imagePath = "/workspace-chat-delayed-picture.svg";
		const pictureReady = Promise.withResolvers<void>();
		await page.route(`**${imagePath}`, async (route) => {
			await pictureReady.promise;
			await route.fulfill({
				contentType: "image/svg+xml",
				body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="540"><rect width="300" height="540" fill="blue"/></svg>',
			});
		});
		const reply = {
			at: new Date().toISOString(),
			conversationId: "c1",
			turnId: "agent-started",
			messageId: "agent-picture",
		};
		const paragraphs = Array.from(
			{ length: 34 },
			(_, index) => `Reply paragraph ${index + 1}`,
		).join("\n\n");
		const thread = page.locator(".workspace-chat-thread");
		const atBottom = (element: Element) =>
			element.scrollHeight - element.clientHeight - element.scrollTop <= 2;
		push({ ...reply, type: "assistant.delta", seq: 55, text: paragraphs });
		await agentMessage
			.getByText("Reply paragraph 34", { exact: true })
			.waitFor();
		assert(await thread.evaluate(atBottom));
		push({
			...reply,
			type: "assistant.done",
			seq: 56,
			text: `${paragraphs}\n\n![Delayed picture](${imagePath})`,
		});
		await agentMessage.getByRole("img", { name: "Delayed picture" }).waitFor({
			state: "attached",
		});
		const beforePicture = await thread.evaluate(
			(element) => element.scrollHeight,
		);
		assert(await thread.evaluate(atBottom));
		pictureReady.resolve();
		await page.waitForFunction(
			({ selector, beforePicture }) => {
				const element = document.querySelector(selector);
				return (
					element &&
					element.scrollHeight > beforePicture &&
					element.scrollHeight - element.clientHeight - element.scrollTop <= 2
				);
			},
			{ selector: ".workspace-chat-thread", beforePicture },
		);
		await thread.evaluate((element) => {
			element.scrollTop = 0;
		});
		await page.getByRole("button", { name: "Jump to latest" }).focus();
		await page.keyboard.press("Enter");
		assert(
			await composerInput.evaluate((input) => input === document.activeElement),
		);
		await page
			.getByRole("button", { name: "Jump to latest" })
			.waitFor({ state: "hidden" });
		assert(await thread.evaluate(atBottom));
	} finally {
		await page.close();
	}
	// A run report that is still retrying survives a reload, then folds into
	// the card of the run that produced it without sending anything.
	const runPage = await browser.newPage({ viewport: { width, height: 844 } });
	try {
		let finishReport: (() => void) | undefined;
		const sends: string[] = [];
		await runPage.routeWebSocket(
			"**/workspace/fictional-workspace/chat",
			(socket) => {
				socket.onMessage((raw) => {
					const request = JSON.parse(String(raw));
					if (request.type === "send_turn" || request.type === "add_turn")
						sends.push(request.type);
					if (request.type !== "subscribe") return;
					const send = (value: unknown) => socket.send(JSON.stringify(value));
					const at = new Date().toISOString();
					const turn = { at, conversationId: "c1", turnId: "coding-turn" };
					send({
						type: "hello",
						waiting: [],
						cursor: 0,
						serverTime: at,
						conversations: [],
					});
					send({
						...turn,
						type: "turn.started",
						seq: 1,
						text: "Fix the paging",
						authorId: "person-subject",
						authorKind: "person",
					});
					send({
						...turn,
						type: "step.finished",
						seq: 2,
						stepId: "start-run",
						tool: "work.startRun",
						status: "ok",
						durationMs: 10,
						result: JSON.stringify({
							kind: "agent_run",
							workItemId: "fixture-run-task",
							title: "Fix the paging",
							executor: "codex",
							url: "/work/items/fixture-run-task",
						}),
					});
					send({ ...turn, type: "turn.finished", seq: 3, status: "done" });
					const report = { ...turn, turnId: "report-turn" };
					send({
						...report,
						type: "turn.started",
						seq: 4,
						text: "Saved worker result",
						displayText: "Run finished: Fix the paging",
						runReport: {
							workItemId: "fixture-run-task",
							title: "Fix the paging",
						},
						authorId: "person-subject",
						authorKind: "person",
						respondingTediId: "tedi-ops",
					});
					send({ ...report, type: "turn.retrying", seq: 5 });
					send({ type: "caught_up", conversationId: "c1" });
					finishReport = () => {
						send({
							...report,
							type: "assistant.done",
							seq: 6,
							messageId: report.turnId,
							text: "The saved heading is # Tedix desktop app.",
						});
						send({
							...report,
							type: "turn.finished",
							seq: 7,
							status: "done",
							durationMs: 120,
						});
					};
				});
			},
		);
		await runPage.goto(
			`${server.origin}/browser-tests/workspace-chat.html?theme=${theme}`,
		);
		const card = runPage.locator('[data-slot="agent-run-card"]');
		await card.getByText("Reading the project files").waitFor();
		const status = card.locator('[data-slot="agent-run-status"]');
		const report = runPage
			.getByTestId("workspace-chat-turn")
			.filter({ hasText: "Run finished: Fix the paging" });
		const retrying = report.getByRole("status").getByText("Retrying reply…");
		await retrying.waitFor();
		assert.match(await status.innerText(), /^Finished.*: succeeded$/);
		assert.equal(await report.getByRole("alert").count(), 0);
		assert.equal(
			await report.getByRole("button", { name: /^Retry$|^Continue$/ }).count(),
			0,
		);
		await runPage.reload();
		await retrying.waitFor();
		assert.match(await status.innerText(), /^Finished.*: succeeded$/);
		assert.ok(finishReport);
		finishReport();
		// A finished report folds into the card of the run that produced it.
		await card.getByText("The saved heading is # Tedix desktop app.").waitFor();
		await report.waitFor({ state: "detached" });
		await retrying.waitFor({ state: "detached" });
		assert.match(await status.innerText(), /^Finished.*: succeeded$/);
		assert.deepEqual(sends, []);
		assert.equal(await card.count(), 1);
		assert.equal(
			await card.getByRole("link", { name: "Open task" }).getAttribute("href"),
			"/work/items/fixture-run-task",
		);
	} finally {
		await runPage.close();
	}
} finally {
	await browser.close();
	await server.stop();
}
console.log("Workspace chat model, usage, cost and responsive layout passed.");
