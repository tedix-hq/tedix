import assert from "node:assert/strict";
import { chromium } from "playwright";
import {
	demoContractRegisterId,
	demoContractRemindersId,
} from "../dev/demo-pack";
import { WORKSPACE_REVENUE } from "../dev/local-fixtures/core";
import { startFixtureServer } from "./fixture-server";

delete process.env.TEDIX_OS_FIXTURE_PACK;
const server = await startFixtureServer("/", { shared: false });
try {
	const browser = await chromium.launch();
	try {
		for (const width of [1280, 375]) {
			const phone = width === 375;
			const page = await browser.newPage({
				viewport: { width, height: 850 },
				hasTouch: phone,
				colorScheme: phone ? "dark" : "light",
			});
			await page.clock.setFixedTime(new Date("2028-01-01T12:00:00Z"));
			const outgoing: string[] = [];
			const effects: string[] = [];
			await page.route(/^https?:/, (route) => {
				const url = new URL(route.request().url());
				if (url.origin !== server.origin) {
					outgoing.push(url.origin);
					return route.abort();
				}
				if (
					/\/(revise|create|patch|send|share|schedule|execute|call)$/.test(
						url.pathname,
					)
				)
					effects.push(url.pathname);
				return route.continue();
			});
			const appPath = `/workspace/${WORKSPACE_REVENUE}?pane=workpiece&workpiece=gadget%3A${demoContractRemindersId}`;
			const app = page
				.frameLocator('iframe[title="Contract reminders"]')
				.frameLocator("iframe");
			const card = (name: string) =>
				app.getByRole("article").filter({
					has: app.getByRole("heading", { name, exact: true }),
				});
			const lease = card("Sample equipment lease");
			const support = card("Sample support agreement");
			const rental = card("Sample office rental");
			const getRegister = async () => {
				const response = await page.request.post(
					`${server.origin}/api/rpc/osWorkspaces/outputs/get`,
					{
						data: { json: { outputId: demoContractRegisterId } },
					},
				);
				assert(response.ok(), await response.text());
				return (await response.json()).json.currentRevision;
			};
			const before = await getRegister();
			await page.goto(server.origin + appPath);
			await lease.getByText("Muted", { exact: true }).waitFor();
			await lease.getByText("Notice overdue", { exact: true }).waitFor();
			await lease.getByText("2020-08-31", { exact: true }).waitFor();
			await support.getByText("2099-03-31", { exact: true }).waitFor();
			await support.getByText("2099-01-31", { exact: true }).waitFor();
			await support.getByText("Alex", { exact: true }).waitFor();
			await card("Sample invalid date")
				.getByText(/Use a valid notice date/)
				.waitFor();
			const target = phone ? rental : lease;
			await target.getByText("No active owner", { exact: true }).waitFor();
			const choose = target.getByRole("combobox");
			assert(
				!((await choose.textContent()) ?? "").includes("demo-former-teammate"),
			);
			await choose.selectOption({ label: "Alex" });
			await target.getByRole("button", { name: "Reassign" }).click();
			await app
				.getByRole("status")
				.getByText("Recipient updated. Nothing was sent.")
				.waitFor();
			await target.getByText("Alex", { exact: true }).waitFor();
			await page.reload();
			await target.getByText("Alex", { exact: true }).waitFor();
			await lease.getByText("Muted", { exact: true }).waitFor();
			await lease.getByText("Notice overdue", { exact: true }).waitFor();
			assert(
				await app
					.locator("body")
					.evaluate(
						() => document.documentElement.scrollWidth <= window.innerWidth,
					),
			);
			const after = await getRegister();
			const row = phone ? 2 : 0;
			before.content.rows[row][2] = "demo-alex";
			before.content.workbook.sheets[0].rows[row][2] = {
				input: "demo-alex",
				value: "demo-alex",
			};
			assert.deepEqual(after.content, before.content);
			assert.equal(after.revision, before.revision + 1);
			assert.deepEqual(outgoing, []);
			assert.deepEqual(effects, ["/api/rpc/osWorkspaces/outputs/revise"]);
			console.log(
				`PASS at ${width} px: dates, active/unowned recipients, mute and overdue status, persisted reassignment; one register save, no sharing, sending or external requests.`,
			);
			if (!phone) {
				await rental.getByRole("combobox").selectOption({ label: "Alex" });
				after.content.rows[1][3] = "Yes";
				after.content.workbook.sheets[0].rows[1][3] = {
					input: "Yes",
					value: "Yes",
				};
				const response = await page.request.post(
					`${server.origin}/api/rpc/osWorkspaces/outputs/revise`,
					{
						data: {
							json: {
								outputId: demoContractRegisterId,
								expectedRevision: after.revision,
								content: after.content,
							},
						},
					},
				);
				assert(response.ok(), await response.text());
				await rental.getByRole("button", { name: "Reassign" }).click();
				await app
					.getByRole("status")
					.getByText(/The register changed/)
					.waitFor();
				await app.getByRole("button", { name: "Reload" }).click();
				await rental.getByText("No active owner", { exact: true }).waitFor();
				await support.getByText("Muted", { exact: true }).waitFor();
				const current = await getRegister();
				assert.equal(current.revision, after.revision + 1);
				assert.deepEqual(current.content, after.content);
				console.log(
					"PASS: concurrent register edit preserved and stale reassignment refused.",
				);
			}

			const upcoming = app.getByRole("region", {
				name: "Notice due in the next 60 days",
			});
			const deadlines = upcoming.getByRole("listitem");
			const boundaryDates = [
				"2028-01-01 · Sample today",
				"2028-03-01 · Sample day 60",
			];
			assert.deepEqual(
				await deadlines.allTextContents(),
				phone
					? [
							boundaryDates[0],
							"2028-02-29 · Sample copier lease",
							boundaryDates[1],
						]
					: boundaryDates,
			);
			const copier = card("Sample copier lease");
			const termsBefore = await getRegister();
			await copier.getByText("Edit contract terms", { exact: true }).click();
			await copier
				.getByLabel("Start date")
				.fill(phone ? "2028-02-29" : "2028-01-31");
			const term = copier.getByLabel("Term (months)");
			await term.fill("1.5");
			await copier.getByLabel("Notice period (days)").fill(phone ? "30" : "0");
			await copier.getByText(/positive whole number of months/).waitFor();
			const saveTerms = copier.getByRole("button", { name: "Save terms" });
			assert(await saveTerms.isDisabled());
			assert.equal((await getRegister()).id, termsBefore.id);
			await term.fill(phone ? "12" : "1");
			const expectedDate = phone ? "2029-01-29" : "2028-02-29";
			const preview = copier.getByText(
				`Calculated last notice day: ${expectedDate}`,
				{ exact: true },
			);
			await preview.waitFor();
			assert(
				await app
					.locator("body")
					.evaluate(
						() => document.documentElement.scrollWidth <= window.innerWidth,
					),
			);
			if (phone && process.env.CONTRACT_REMINDERS_PROOF_DIR) {
				await preview.scrollIntoViewIfNeeded();
				await page.screenshot({
					path: `${process.env.CONTRACT_REMINDERS_PROOF_DIR}/renewal-375.png`,
				});
			}
			const effectsBefore = effects.length;
			await saveTerms.click();
			await app.getByText("Contract terms saved.", { exact: true }).waitFor();
			await page.reload();
			await copier
				.getByRole("definition")
				.filter({ hasText: expectedDate })
				.waitFor();
			assert.deepEqual(
				await deadlines.allTextContents(),
				phone
					? boundaryDates
					: [
							boundaryDates[0],
							"2028-02-29 · Sample copier lease",
							boundaryDates[1],
						],
			);
			if (!phone && process.env.CONTRACT_REMINDERS_PROOF_DIR) {
				await upcoming.scrollIntoViewIfNeeded();
				await page.screenshot({
					path: `${process.env.CONTRACT_REMINDERS_PROOF_DIR}/deadlines-1280.png`,
				});
			}
			const termsAfter = await getRegister();
			const oldSheet = termsBefore.content.workbook.sheets[0];
			const newSheet = termsAfter.content.workbook.sheets[0];
			assert.equal(termsAfter.revision, termsBefore.revision + 1);
			assert.deepEqual(
				newSheet.columns.slice(0, 4),
				oldSheet.columns.slice(0, 4),
			);
			assert.deepEqual(
				newSheet.columns.slice(4).map(({ label }: { label: string }) => label),
				["Start date", "Term (months)", "Notice period (days)"],
			);
			const [start, months] = phone ? ["2028-02-29", 12] : ["2028-01-31", 1];
			assert.deepEqual(
				newSheet.rows,
				oldSheet.rows.map((cells: unknown[], index: number) =>
					index === 4
						? [
								...cells.slice(0, 4),
								...[start, months, phone ? 30 : 0].map((value) => ({
									input: String(value),
									value,
								})),
							]
						: cells,
				),
			);
			assert.deepEqual(effects.slice(effectsBefore), [
				"/api/rpc/osWorkspaces/outputs/revise",
			]);
			assert.deepEqual(outgoing, []);
			console.log(
				`PASS at ${width} px: invalid term rejected, ${expectedDate} calculated and saved, inclusive day 0–60 list updated, exactly one contract row changed.`,
			);
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
