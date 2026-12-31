import assert from "node:assert/strict";
import { chromium } from "playwright";
import { buildReceiptReconciliationStarter } from "../scripts/build-receipt-reconciliation-starter";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

const {
	gadgets: [starter],
} = await buildReceiptReconciliationStarter();
assert(starter?.files);
const server = await startFixtureServer();
try {
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await routeSandboxProxy(page);
		async function rpc<T>(method: string, input: unknown): Promise<T> {
			const response = await page.request.post(
				`${server.origin}/api/rpc/osWorkspaces/${method}`,
				{ data: { json: input } },
			);
			assert(response.ok(), `${method}: ${await response.text()}`);
			return (await response.json()).json;
		}
		const { workspace } = await rpc<{ workspace: { id: string } }>(
			"workspaces/create",
			{ name: "Month Close", visibility: "private" },
		);
		const { gadget } = await rpc<{ gadget: { id: string } }>("gadgets/create", {
			workspaceId: workspace.id,
			name: starter.name,
		});
		await rpc("gadgets/revise", {
			workspaceId: workspace.id,
			gadgetId: gadget.id,
			manifest: starter.manifest,
			files: starter.files,
		});
		const bank = ["reference,amount"];
		const register = ["filename,reference,amount"];
		const original = (name: string, text: string) => ({
			name,
			mimeType: "text/plain",
			buffer: Buffer.from(text),
		});
		const receipts = [];
		for (let line = 1; line <= 30; line++) {
			const reference = `D${String(line).padStart(2, "0")}`;
			const contributor = ["Ada", "Bo", "Cy"][Math.floor((line - 1) / 10)];
			bank.push(`${reference},-10.85`);
			if (line === 17) continue;
			const name = `${contributor}-${reference}.txt`;
			const text = `${contributor} receipt ${reference}`;
			register.push(`${name},${line === 22 ? "D21" : reference},10.85`);
			receipts.push(original(name, text));
		}
		const renamed = "Ada-renamed-copy.txt";
		register.push(`${renamed},D05,10.85`);
		receipts.push(original(renamed, "Ada receipt D05"));
		assert.equal(receipts.length, 30);

		for (const width of [1280, 375]) {
			await page.setViewportSize({ width, height: 812 });
			await page.goto(
				`${server.origin}/workspace/${workspace.id}?workpiece=gadget%3A${gadget.id}&pane=workpiece`,
			);
			const guest = page
				.frameLocator(`iframe[title="${starter.name}"]`)
				.frameLocator("iframe");
			await guest.getByLabel("Bank CSV", { exact: true }).setInputFiles({
				name: "bank.csv",
				mimeType: "text/csv",
				buffer: Buffer.from(bank.join("\r\n")),
			});
			await guest
				.getByLabel("Receipt register CSV", { exact: true })
				.setInputFiles({
					name: "register.csv",
					mimeType: "text/csv",
					buffer: Buffer.from(register.join("\r\n")),
				});
			const originals = guest.getByLabel("Receipt originals", { exact: true });
			await originals.setInputFiles(receipts);
			await guest.getByRole("button", { name: "Review month" }).click();
			await guest
				.getByText(
					/Reconciled total: €282\.10 · 26 bank lines matched · Copies excluded: 0/,
				)
				.waitFor();
			await guest.getByText(/D17 · €10\.85/, { exact: false }).waitFor();
			await guest
				.getByText(/Several different receipts use this reference/)
				.waitFor();
			await guest
				.getByText(/A receipt for this reference is in an identical-file group/)
				.waitFor();
			const choice = guest.getByRole("button", {
				name: /Count this file: .*Ada-D05/,
			});
			await choice.click();
			await guest
				.getByText(
					/Reconciled total: €292\.95 · 27 bank lines matched · Copies excluded: 1/,
				)
				.waitFor();
			await guest.getByText(renamed, { exact: false }).waitFor();
			assert.deepEqual(
				await originals.evaluate((node: HTMLInputElement) =>
					Promise.all(
						Array.from(node.files ?? [], async (file) => [
							file.name,
							await file.text(),
						]),
					),
				),
				receipts.map(({ name, buffer }) => [name, buffer.toString()]),
			);
			assert(
				await guest
					.locator("main")
					.evaluate(
						(node) => node.scrollWidth <= document.documentElement.clientWidth,
					),
			);
			await guest.getByRole("button", { name: "Undo choice" }).click();
			await guest.getByText(/Reconciled total: €282\.10/).waitFor();
			console.log(
				`PASS at ${width}px: missing reference, ambiguous reference, renamed duplicate, explicit exclusion, exact total and undo`,
			);
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
