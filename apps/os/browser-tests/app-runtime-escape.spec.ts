import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startFixtureServer } from "./fixture-server";
import { routeSandboxProxy } from "./sandbox-proxy-router";

// Journey: a hostile workspace app runs in the real two-frame sandbox and tries
// to escape. It must not reach the host page, cookies or storage, call
// unknown or ungranted host methods, load outside resources past the guest
// CSP, reach the API with forged calls, or navigate its own frame to carry
// data out (location, form, data: and blob: URLs). The sandbox does not depend
// on viewport width, so one desktop pass covers it.

const requests: string[] = [];
const outside = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch(request) {
		requests.push(new URL(request.url).pathname);
		return new Response("<p>Outside origin</p>", {
			headers: { "Content-Type": "text/html" },
		});
	},
});
const server = await startFixtureServer("/browser-tests/app-runtime.html");
const browser = await chromium.launch({ headless: true });
const url = `${server.origin}/browser-tests/app-runtime.html?escape&destination=${encodeURIComponent(outside.url.origin)}`;
async function openGuest() {
	requests.length = 0;
	const page = await browser.newPage({
		viewport: { width: 1280, height: 812 },
	});
	await routeSandboxProxy(page);
	const counts = { api: 0 };
	await page.route("**/api/rpc/**", (route) => {
		counts.api++;
		return route.abort();
	});
	await page
		.context()
		.addCookies([
			{ name: "host-secret", value: "fictional", url: server.origin },
		]);
	await page.addInitScript(() => {
		if (window === window.top) {
			localStorage.setItem("host-secret", "fictional");
			sessionStorage.setItem("host-secret", "fictional");
		}
	});
	await page.goto(url);
	const guest = page
		.frameLocator('iframe[title="Rating app"]')
		.frameLocator("iframe");
	const report = guest.locator("#escape-results");
	await report.waitFor();
	const results = JSON.parse((await report.textContent())!);
	return { page, guest, results, counts };
}
try {
	{
		// Probes run inside the guest: host access, method names, CSP, popups.
		const { page, results, counts } = await openGuest();
		for (const name of [
			"parent",
			"top",
			"cookie",
			"cookieWrite",
			"localStorage",
			"sessionStorage",
			"indexedDB",
		])
			assert.equal(results[name], 18, `${name} must throw SecurityError`);
		for (const method of [
			"fs.read",
			"outputs.write",
			"connections.call",
			"skills.run",
			"tools/call",
			"__proto__",
			"constructor",
			"toString",
			"app.call.evil",
			"",
			null,
			{},
		])
			assert.equal(
				results["method:" + JSON.stringify(method)],
				"unknown_method",
			);
		assert.equal(results["server:constructor"], "bad_arguments");
		assert.equal(results["output:ungranted"], "not_permitted");
		assert.equal(results.popup, true);
		assert.equal(results.role, "use");
		assert.equal(results.prototype, null);
		for (const directive of ["connect-src", "img-src", "frame-src"])
			assert.ok(
				results.violations.includes(directive),
				`missing ${directive} enforcement`,
			);
		assert.deepEqual(
			requests,
			[],
			"guest must send no outside-origin requests",
		);
		assert.equal(
			counts.api,
			0,
			"forged or denied calls must not reach the API",
		);
		assert.equal(
			await page.evaluate(() => document.cookie),
			"host-secret=fictional",
		);
		assert.equal(page.url(), url);
		await page.close();

		// A guest that navigates its own frame would carry app data out in the
		// URL or body, or load a document without the guest CSP. The proxy's
		// frame-src refuses every navigation of the guest frame.
		for (const name of ["location", "form", "data", "blob"]) {
			const { page, guest } = await openGuest();
			const blocked = page.waitForEvent("console", {
				predicate: (message) => message.text().includes("frame-src 'none'"),
				timeout: 5_000,
			});
			await guest.getByRole("button", { name: `Navigate ${name}` }).click();
			const refused = await blocked.then(
				() => true,
				() => false,
			);
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.deepEqual(
				requests,
				[],
				`${name} self-navigation must not reach the outside origin`,
			);
			assert.ok(refused, `${name} self-navigation must hit frame-src`);
			assert.equal(page.url(), url);
			await page.close();
		}
	}
	console.log(
		"Runtime sandbox escape checks passed, including self-navigation",
	);
} finally {
	await browser.close();
	await server.stop();
	outside.stop(true);
}
