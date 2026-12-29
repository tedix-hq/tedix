import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { PerformanceObserverInit } from "node:perf_hooks";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import type { Page, Response } from "playwright";
import {
	isReadBatch,
	refuseReadBatch,
} from "../../../../scripts/lib/single-reads";
import { addressIn } from "../../../../scripts/chat-table-inspection";
import { readBrowserSession } from "../../dev/test-email-sign-in";

const previewOpen = "/api/computer-preview/open/";
const previewView = "/computer-preview/view/";

/**
 * The one link a signed-in check may open: a page or a cloud Computer preview
 * on the organization's own OS host. Sign-in and other API addresses can act
 * on a plain GET, so they are refused. Errors never repeat the link.
 */
export function parseOsLink(value: string | undefined, osUrl: string) {
	const { origin, host } = new URL(osUrl);
	const link = URL.parse(value ?? "");
	if (!link || link.origin !== origin || link.username || link.password)
		throw new Error(`Only links on ${origin} can be opened.`);
	if (
		/^\/(api|auth|cli)(\/|$)/.test(link.pathname) &&
		!link.pathname.startsWith(previewOpen)
	)
		throw new Error(
			`Only pages and Computer previews on ${host} can be opened, not sign-in or API addresses.`,
		);
	return link;
}

/** Whether a page request only reads, judged by the API contract. */
export function onlyReads(method: string, url: URL, link: URL) {
	const rpc = url.pathname.match(/^\/api\/rpc\/(.+)$/)?.[1];
	if (rpc && url.origin === link.origin) {
		const route = resolveContractEndpoint(rpc)?.route;
		const kind = route?.mcp?.kind;
		if (kind) return kind === "read";
		return (
			route?.method === "GET" ||
			/^(get|list|read|search|find)([A-Z]|$)/.test(rpc.split("/").pop()!)
		);
	}
	if (method === "GET" || method === "HEAD") return true;
	// Opening a Computer preview hands its short-lived grant to the separate
	// preview host with one form POST for the same preview.
	return (
		method === "POST" &&
		url.protocol === "https:" &&
		link.pathname.startsWith(previewOpen) &&
		url.pathname === previewView + link.pathname.slice(previewOpen.length)
	);
}

/**
 * How the page loaded, read from the browser's own timing records: the code
 * and style files it fetched, their compressed size, and when the page first
 * and last painted its main content. Runs inside the page.
 */
function readPageLoad() {
	const code = (
		performance.getEntriesByType("resource") as PerformanceResourceTiming[]
	).filter((entry) => /\.(js|css)(\?|$)/.test(entry.name));
	const paints = (type: string) =>
		new Promise<number | undefined>((resolve) => {
			// Node's types, used by this script, leave out the browser's paint entries.
			new PerformanceObserver((list, observer) => {
				observer.disconnect();
				resolve(Math.round(list.getEntries().at(-1)!.startTime));
			}).observe({ type, buffered: true } as PerformanceObserverInit);
			setTimeout(() => resolve(undefined), 500);
		});
	return Promise.all([
		paints("paint"),
		paints("largest-contentful-paint"),
	]).then(([firstPaintMs, largestPaintMs]) => ({
		codeFiles: code.length,
		codeCompressedBytes: code.reduce(
			(sum, entry) => sum + entry.encodedBodySize,
			0,
		),
		lastCodeFileMs: Math.round(
			Math.max(0, ...code.map((entry) => entry.responseEnd)),
		),
		firstPaintMs,
		largestPaintMs,
	}));
}

/**
 * Opens one link in the signed-in test browser and reports where it ended.
 * The browser blocks every request that could change something, and live
 * connections, which can carry changes too.
 */
export async function checkSignedInLink(
	page: Page,
	link: URL,
	screenshotDir: string,
) {
	const timeout = 50_000;
	await mkdir(screenshotDir, { recursive: true });
	await page.setViewportSize({ width: 1440, height: 900 });
	const session = await readBrowserSession(page, link.origin);
	if (!session.authenticated)
		throw new Error("The browser was not signed in on the OS host.");
	// Leave the page sign-in ended on, so only the link's own requests count,
	// and drop the files sign-in cached, so the link loads as on a first visit.
	await page.goto("about:blank");
	const devtools = await page.context().newCDPSession(page);
	await devtools.send("Network.clearBrowserCache");
	await devtools.detach();

	const blocked = new Set<string>();
	const failedReads = new Set<string>();
	await page.routeWebSocket(
		() => true,
		(socket) => {
			blocked.add(`WebSocket ${new URL(socket.url()).pathname}`);
			void socket.close();
		},
	);
	await page.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (isReadBatch(url)) return refuseReadBatch(route);
		if (onlyReads(request.method(), url, link)) return route.fallback();
		blocked.add(`${request.method()} ${url.pathname}`);
		return route.abort();
	});
	let document: Response | undefined;
	page.on("response", (response) => {
		const request = response.request();
		if (request.isNavigationRequest()) {
			if (response.frame() === page.mainFrame()) document = response;
			return;
		}
		const url = new URL(response.url());
		if (
			response.status() >= 400 &&
			url.origin === link.origin &&
			!isReadBatch(url)
		)
			failedReads.add(`${response.status()} ${url.pathname}`);
	});

	await page
		.goto(link.href, { timeout, waitUntil: "commit" })
		.catch((error) => {
			// Playwright's message repeats the link, which may hold a share token.
			const code = String(error).match(/net::\w+/)?.[0];
			throw new Error(`The link did not open (${code ?? "timed out"}).`);
		});
	// A Computer preview passes through a form page on its way to the preview
	// host, so wait until no newer document replaces the current one.
	const deadline = Date.now() + timeout;
	for (let settled: Response | undefined; Date.now() < deadline;) {
		settled = document;
		await page.waitForLoadState("load", { timeout }).catch(() => {});
		await page
			.waitForLoadState("networkidle", { timeout: 15_000 })
			.catch(() => {});
		await page
			.getByText("Opening Tedix")
			.first()
			.waitFor({ state: "hidden", timeout: 15_000 })
			.catch(() => {});
		await page.waitForTimeout(1_500);
		if (settled === document) break;
	}
	if (!document) throw new Error("The link returned no page.");

	const load = await page.evaluate(readPageLoad).catch(() => undefined);
	const screenshot = join(screenshotDir, "link.png");
	const email = session.user?.email;
	await page.screenshot({
		path: screenshot,
		mask: email ? addressIn(page, email) : [],
	});
	const final = new URL(page.url());
	return {
		link: link.origin + link.pathname,
		finalHost: final.host,
		finalPath: final.pathname,
		status: document.status(),
		signedInSubject: session.subject,
		tenantId: session.tenantId,
		readOnly: true,
		blockedCalls: [...blocked],
		failedReads: [...failedReads],
		load,
		screenshot,
	};
}
