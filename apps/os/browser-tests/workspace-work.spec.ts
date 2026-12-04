import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { waitForFixtureServer } from "../dev/fixture-server-readiness";
import { chromium, type Page } from "playwright";
import { withInteractionProfile } from "./interaction-profile";

// Journey: someone opens a workspace's Work pane in each fixture data pack
// (classic on a phone in dark mode, the default sample data on a desktop in
// light mode) and sees the linked projects' work with no sprint filter or load
// error; removing a linked project asks first and names its effect, keeping it
// changes nothing, and removing then relinking it shrinks and restores the
// list. Each pack runs once; together they cover the phone drawer and the
// desktop dialog.
const cwd = new URL("../", import.meta.url).pathname;
const shots =
	process.env.WORKSPACE_WORK_SCREENSHOTS ??
	new URL("../node_modules/.cache/workspace-work-screenshots/", import.meta.url)
		.pathname;
await mkdir(shots, { recursive: true });
const workspacePath =
	"/workspace/00000030-0000-4000-8000-000000000001?pane=work";

const lanes = [
	{
		name: "classic",
		env: { TEDIX_OS_FIXTURE_PACK: "classic" },
		width: 375,
		theme: "dark" as const,
		// The unfiltered list merges both linked projects (OPS and GROWTH).
		async check(panel: ReturnType<Page["locator"]>) {
			for (const title of [
				"Rebuild the churn cohort query with paging",
				"Review the dunning-recovery email copy",
			])
				await panel.getByRole("link", { name: title }).waitFor();
		},
	},
	{
		name: "sample-data",
		env: {},
		width: 1280,
		theme: "light" as const,
		async check(panel: ReturnType<Page["locator"]>) {
			await panel.getByRole("link").first().waitFor();
		},
	},
];

async function freePort() {
	const probe = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: () => new Response(),
	});
	const port = String(probe.port!);
	probe.stop();
	return port;
}

for (const lane of lanes) {
	const port = await freePort();
	const origin = `http://127.0.0.1:${port}`;
	const server = Bun.spawn(
		[
			"../../node_modules/.bin/vp",
			"dev",
			"--port",
			port,
			"--strictPort",
			"--host",
			"127.0.0.1",
		],
		{
			cwd,
			env: { ...process.env, TEDIX_BROWSER_FIXTURE: "1", ...lane.env },
			stdout: "inherit",
			stderr: "inherit",
			detached: true,
		},
	);
	const browser = await chromium.launch({ headless: true }).catch((error) => {
		server.kill();
		throw error;
	});
	try {
		await waitForFixtureServer(`${origin}/work`, { server });
		/*
		 * A drawer mounts translated off-screen under data-starting-style and
		 * settles on the first rendered frame, so a button inside it resolves
		 * while its bounding box is still below the viewport and click()'s
		 * actionability gate can never converge. Poll on a timer, not rAF, so
		 * a stalled frame pipeline fails here on the unsettled dialog instead
		 * of inside the click's stability checks.
		 */
		const settled = (page: Page) =>
			page.waitForFunction(
				() =>
					!document.querySelector(
						"[data-starting-style], [data-ending-style]",
					) && document.getAnimations().every((a) => a.playState !== "running"),
				undefined,
				{ polling: 100 },
			);
		{
			const { width, theme } = lane;
			const page = await browser.newPage({
				viewport: { width, height: 900 },
				colorScheme: theme,
				reducedMotion: "reduce",
				locale: "en-GB",
				timezoneId: "UTC",
			});
			await page.addInitScript(
				(mode) => localStorage.setItem("tedix-os-theme", mode),
				theme,
			);
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			await page.goto(`${origin}${workspacePath}`);
			const panel = page.locator('[aria-label="Workspace Work"]');
			await panel.waitFor({ timeout: 30_000 });
			await lane.check(panel);
			assert.equal(
				await page.locator('[aria-label="Work sprint"]').count(),
				0,
				`${lane.name}: no sprint filter`,
			);
			assert.equal(
				await panel
					.getByText("Some workspace work could not be loaded")
					.count(),
				0,
				`${lane.name}: no fixture-coverage error`,
			);
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth + 1,
				),
				`${lane.name} ${width}/${theme}: no horizontal overflow`,
			);
			assert.deepEqual(errors, [], "page errors");
			await page.screenshot({
				path: `${shots}/workspace-work-${lane.name}-${width}-${theme}.png`,
				fullPage: true,
			});
			// Removing a linked project asks first and names what it hides.
			await withInteractionProfile(
				browser,
				`manage-remove-${lane.name}-${width}-${theme}`,
				async () => {
					await page.getByRole("button", { name: "Manage projects" }).click();
					await page.getByRole("dialog", { name: "Manage projects" }).waitFor();
					await settled(page);
					await page
						.getByRole("button", { name: /^Remove / })
						.first()
						.click();
				},
			);
			const confirm = page.getByRole("alertdialog");
			await confirm.waitFor();
			assert.match(
				(await confirm.textContent()) ?? "",
				/from this workspace\?.*not changed/s,
				`${lane.name} ${width}/${theme}: remove confirmation explains the effect`,
			);
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth + 1,
				),
				`${lane.name} ${width}/${theme}: confirmation fits`,
			);
			await page.screenshot({
				path: `${shots}/workspace-work-remove-${lane.name}-${width}-${theme}.png`,
			});
			await settled(page);
			await confirm.getByRole("button", { name: "Keep linked" }).click();
			await confirm.waitFor({ state: "hidden" });
			const removeButton = page
				.getByRole("button", { name: /^Remove / })
				.first();
			const projectName = (await removeButton.getAttribute(
				"aria-label",
			))!.slice(7);
			const workCount = await panel.locator("a").count();
			await settled(page);
			await removeButton.click();
			await settled(page);
			await confirm
				.getByRole("button", { name: "Remove from workspace" })
				.click();
			await confirm.waitFor({ state: "hidden" });
			const linkButton = page.getByRole("button", {
				name: `Link ${projectName}`,
				exact: true,
			});
			await linkButton.waitFor();
			await page.waitForFunction(
				(count) =>
					document.querySelectorAll('[aria-label="Workspace Work"] a').length <
					count,
				workCount,
				{ polling: 100 },
			);
			await settled(page);
			await linkButton.click();
			await page
				.getByRole("button", { name: `Remove ${projectName}`, exact: true })
				.waitFor();
			await page.waitForFunction(
				(count) =>
					document.querySelectorAll('[aria-label="Workspace Work"] a')
						.length === count,
				workCount,
				{ polling: 100 },
			);
			await page.close();
			console.log(`PASS workspace work pane ${lane.name} ${width}/${theme}`);
		}
	} finally {
		await browser.close();
		try {
			process.kill(-server.pid, "SIGTERM");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
		await server.exited;
	}
}
