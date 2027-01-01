/**
 * Zero-account local API lane: a dev-only Vite middleware that answers the
 * SPA's `/api/*` traffic from `local-fixtures.ts` — no Cloudflare account, no
 * Descope tenant, no live credentials. Authenticated development against a
 * real deployment uses the OS Worker, not this fixture middleware.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";
import { workspaceFileInlineMime } from "../../api/src/lib/workspace-file-validation";
import {
	searchFixtureWorkspaceChat,
	workspaceChatFixtureUpgrade,
} from "./workspace-chat-fixture";
import { putLocalFile, readLocalFile } from "./local-fixtures/files";
import { readLocalGuestUpload } from "./local-fixtures/file-guest-sharing";
import { localWorkspaceChat } from "./local-fixtures/search-sample";
import { parseWorkspaceChatPath } from "../src/lib/workspace-chat-path";
import { SAMPLE_SHARE_SESSION_HEADER } from "../src/shared/sample-share-session";
import {
	enableDemoPack,
	handleLocalGuestShare,
	handleLocalPublicBlueprint,
	handleLocalHttpRpc,
} from "./local-fixtures";
import {
	configureLocalOutputDownloads,
	readLocalOutputDownload,
} from "./local-fixtures/output-downloads";
import {
	LOCAL_WIDGET_APP_SLUG,
	LOCAL_WIDGET_RESOURCE_URI,
} from "./local-fixtures/core";
import { followLocalFileSaves, localFileCursor } from "./local-fixtures/state";
import { configureLocalStarterApps } from "./local-fixtures/starter-apps";
import { configureLocalSheetYearCopy } from "./local-fixtures/outputs-handlers";
import { taskPresenceFixtureUpgrade } from "./task-presence-fixture";

const SSE_STREAM_PATH =
	/^\/api\/kernel\/runtime\/conversations\/[^/]+\/events\/stream(?:\?|$)/;

const WORKSPACE_EVENTS_PATH =
	/^\/api\/rpc\/osCollaborators\/watchEvents(?:\?|$)/;

const LOCAL_WIDGET_HTML = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<title>Revenue dashboard</title>
		<style>
			:root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
			body { margin: 0; padding: 20px; background: Canvas; color: CanvasText; }
			main { display: grid; gap: 16px; }
			.metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
			article { border: 1px solid color-mix(in srgb, CanvasText 18%, transparent); border-radius: 10px; padding: 14px; }
			strong { display: block; margin-top: 6px; font-size: 1.35rem; }
		</style>
	</head>
	<body>
		<main data-local-revenue-gadget>
			<header><h1>Revenue dashboard</h1><p>Committed week 32 snapshot</p></header>
			<section class="metrics" aria-label="Revenue metrics">
				<article>Revenue<strong>MXN 412,000</strong></article>
				<article>Week over week<strong>+6%</strong></article>
				<article>Orders<strong>541</strong></article>
			</section>
		</main>
	</body>
</html>`;

function localWidgetResource(
	appSlug: string | null,
	resourceUri: string | null,
): unknown | null {
	if (
		appSlug !== LOCAL_WIDGET_APP_SLUG ||
		resourceUri !== LOCAL_WIDGET_RESOURCE_URI
	) {
		return null;
	}
	return {
		contents: [
			{
				uri: LOCAL_WIDGET_RESOURCE_URI,
				mimeType: "text/html;profile=mcp-app",
				text: LOCAL_WIDGET_HTML,
			},
		],
	};
}

const readBody = (req: IncomingMessage): Promise<string> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});

const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

async function serveLocalApi(
	req: IncomingMessage,
	res: ServerResponse,
	url: string,
): Promise<void> {
	const location = new URL(url, "http://localhost");
	const zip = location.pathname === "/api/os-output-zip";
	if (
		req.method === "GET" &&
		(zip || location.pathname.startsWith("/api/os-exports/sample/"))
	) {
		const download = readLocalOutputDownload(
			location.searchParams.get("sample"),
			zip,
		);
		if (!download) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("Sample download was not found. Export the file again.");
			return;
		}
		const filename = encodeURIComponent(download.filename).replace(
			/['()*]/g,
			(char) => `%${char.charCodeAt(0).toString(16)}`,
		);
		res.writeHead(200, {
			"content-type": download.contentType,
			"content-length": download.bytes.byteLength,
			"content-disposition": `attachment; filename*=UTF-8''${filename}`,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
			...(zip && { "x-tedix-zip-omissions": String(download.omissions) }),
		});
		res.end(download.bytes);
		return;
	}
	const upload = /^\/api\/local-files\/upload\/([\w-]+)$/.exec(url);
	if (upload && req.method === "PUT") {
		const receipt = await putLocalFile(upload[1]!, req);
		sendJson(
			res,
			receipt ? 200 : 400,
			receipt ?? { error: "Invalid sample upload." },
		);
		return;
	}
	const media = /^\/api\/local-files\/media\/([\w-]+)\/([\w-]+)(?:\?|$)/.exec(
		url,
	);
	if (media && req.method === "GET") {
		const file = readLocalFile(media[1]!, media[2]!);
		if (!file) {
			sendJson(res, 404, { error: "Sample file not found." });
			return;
		}
		res.writeHead(200, {
			"content-type": file.mimeType,
			"content-length": file.size,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
		});
		res.end(file.bytes);
		return;
	}
	if (url.startsWith("/widgets/resource")) {
		if ((req.method ?? "GET") !== "GET") {
			sendJson(res, 405, { error: "Local widget resources are read-only" });
			return;
		}
		const params = new URL(url, "http://localhost").searchParams;
		const payload = localWidgetResource(params.get("app"), params.get("uri"));
		if (!payload) {
			sendJson(res, 404, { error: "Local widget resource not found" });
			return;
		}
		sendJson(res, 200, payload);
		return;
	}

	if (SSE_STREAM_PATH.test(url)) {
		// A valid, empty, immediately-closed replay: the chat hook treats it as
		// settled and the durable reads (readMessages/readRunSet) carry the data.
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		res.write("retry: 60000\n\n");
		res.end();
		return;
	}

	if (WORKSPACE_EVENTS_PATH.test(url)) {
		const raw =
			req.method === "GET"
				? location.searchParams.get("data")
				: await readBody(req);
		const { workspaceId, after } = raw ? (JSON.parse(raw).json ?? {}) : {};
		if (typeof workspaceId !== "string") {
			sendJson(res, 400, { error: "Workspace is required" });
			return;
		}
		res.writeHead(200, {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		});
		const send = (cursor: number, kinds: string[]) =>
			res.write(
				`event: message\ndata: ${JSON.stringify({ json: { cursor, kinds } })}\n\n`,
			);
		const cursor = localFileCursor(workspaceId);
		send(
			cursor,
			typeof after === "number" && after !== cursor ? ["files"] : [],
		);
		const stop = followLocalFileSaves(workspaceId, (next) =>
			send(next, ["files"]),
		);
		const timer = setInterval(
			() => send(localFileCursor(workspaceId), []),
			25_000,
		);
		res.on("close", () => {
			stop();
			clearInterval(timer);
		});
		return;
	}

	const publicBlueprint = /^\/api\/public\/blueprints\/([^/?]+)/.exec(url);
	if (publicBlueprint && (req.method ?? "GET") === "GET") {
		const result = handleLocalPublicBlueprint(
			decodeURIComponent(publicBlueprint[1] ?? ""),
		);
		sendJson(res, result.status, result.body);
		return;
	}

	const guestMedia = /^\/api\/os-shared\/file\/([\w-]+)\/([\w-]+)$/.exec(
		location.pathname,
	);
	if (guestMedia && req.method === "GET") {
		const file = readLocalGuestUpload(guestMedia[1]!, guestMedia[2]!);
		res.setHeader("cache-control", "private, no-store");
		if (!file) {
			res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
			res.end("Share link not found");
			return;
		}
		const inline = workspaceFileInlineMime(file.mimeType);
		const filename = encodeURIComponent(file.filename).replace(
			/['()*]/g,
			(char) => `%${char.charCodeAt(0).toString(16)}`,
		);
		res.writeHead(200, {
			"content-type": inline ?? "application/octet-stream",
			"content-length": file.size,
			"content-disposition": `${inline && !location.searchParams.has("download") ? "inline" : "attachment"}; filename*=UTF-8''${filename}`,
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"content-security-policy": "sandbox; default-src 'none'",
		});
		res.end(file.bytes);
		return;
	}

	if (url.startsWith("/api/os-shared/") && (req.method ?? "GET") === "POST") {
		let body: unknown = null;
		try {
			const raw = await readBody(req);
			body = raw ? JSON.parse(raw) : null;
		} catch {
			body = null;
		}
		const result = handleLocalGuestShare(url.split("?")[0] ?? url, body);
		if (result) {
			if (typeof result.body === "string") {
				res.writeHead(result.status, {
					"content-type": "text/plain; charset=utf-8",
				});
				res.end(result.body);
			} else sendJson(res, result.status, result.body);
			return;
		}
	}

	if (url.startsWith("/api/rpc/")) {
		const method = req.method ?? "GET";
		let envelope: unknown;
		try {
			if (method === "GET") {
				const data = new URL(url, "http://localhost").searchParams.get("data");
				envelope = data ? JSON.parse(data) : undefined;
			} else {
				const raw = await readBody(req);
				envelope = raw ? JSON.parse(raw) : undefined;
			}
		} catch {
			sendJson(res, 400, {
				json: {
					defined: false,
					code: "BAD_REQUEST",
					message: "Malformed RPC request envelope",
				},
			});
			return;
		}
		const host = req.headers.host ?? `localhost:${req.socket.localPort}`;
		const origin = `${"encrypted" in req.socket ? "https" : "http"}://${host}`;
		const sampleShareToken = req.headers[SAMPLE_SHARE_SESSION_HEADER];
		const result = await handleLocalHttpRpc(
			url,
			method,
			envelope,
			origin,
			typeof sampleShareToken === "string"
				? sampleShareToken
				: sampleShareToken?.[0],
			req.headers["x-tedix-sample-person"] === "demo-alex"
				? "demo-alex"
				: undefined,
		);
		if (result) {
			sendJson(res, result.status, result.body);
			return;
		}
		// Loud gap: an uncovered procedure fails fast as a parseable oRPC error
		// instead of hanging or silently returning an empty page.
		sendJson(res, 404, {
			json: {
				defined: false,
				code: "NOT_FOUND",
				message: `No local fixture handler for ${url.split("?")[0]}`,
			},
		});
		return;
	}

	sendJson(res, 404, {
		error: `Unhandled local /api path: ${url.split("?")[0]}`,
	});
}

/** `TEDIX_OS_FIXTURE_PACK=classic` keeps the original Solstice fixtures for debugging. */
export const fixturePackEnabled = (
	environment: NodeJS.ProcessEnv = process.env,
): boolean => environment.TEDIX_OS_FIXTURE_PACK !== "classic";

export function localApiPlugin(): Plugin {
	return {
		name: "tedix-os-local-api",
		apply: "serve",
		configureServer(server) {
			configureLocalSheetYearCopy(
				async () =>
					(
						await server.ssrLoadModule(
							`/@fs${fileURLToPath(new URL("../../../packages/api-contract/src/utils/sheet-year-copy.ts", import.meta.url))}`,
						)
					).prepareSheetYearCopy,
			);
			configureLocalOutputDownloads(
				async () =>
					(
						await server.ssrLoadModule(
							"/dev/local-fixtures/output-download-renderers.ts",
						)
					).outputDownloadRenderers,
			);
			if (fixturePackEnabled()) {
				const script = fileURLToPath(
					new URL("../scripts/build-local-starter-apps.ts", import.meta.url),
				);
				configureLocalStarterApps(
					JSON.parse(execFileSync("bun", [script], { encoding: "utf8" })),
				);
				enableDemoPack();
			}
			// Browsers reuse keep-alive sockets well past Node's five-second
			// idle close; a request landing on a just-closed socket fails as
			// `requestfailed`, not an HTTP error. This lane only serves local
			// dev and browser fixtures, so idle sockets stay open until the
			// client or the process ends them.
			if (server.httpServer && "keepAliveTimeout" in server.httpServer)
				server.httpServer.keepAliveTimeout = 0;
			server.httpServer?.on("upgrade", workspaceChatFixtureUpgrade());
			server.httpServer?.on("upgrade", taskPresenceFixtureUpgrade());
			server.middlewares.use((req, res, next) => {
				const url = req.url ?? "";
				const location = new URL(url || "/", "http://localhost");
				const workspaceId = parseWorkspaceChatPath(location.pathname);
				if (
					req.method === "GET" &&
					workspaceId &&
					location.searchParams.has("messages")
				) {
					const chat = localWorkspaceChat(workspaceId);
					const before = Number(location.searchParams.get("before"));
					if (!Number.isSafeInteger(before) || before < 1) {
						sendJson(res, 400, { error: "Invalid chat page." });
					} else if (
						!chat ||
						chat.conversation.id !== location.searchParams.get("messages")
					) {
						sendJson(res, 404, { error: "Sample chat not found." });
					} else {
						sendJson(res, 200, {
							events: chat.events.filter((event) => event.seq < before),
							next: null,
							viewerId: "dev-operator",
						});
					}
					return;
				}
				if (
					req.method === "GET" &&
					workspaceId &&
					location.searchParams.has("search")
				) {
					const results = searchFixtureWorkspaceChat(
						workspaceId,
						location.searchParams,
					);
					sendJson(
						res,
						results ? 200 : 400,
						results ?? { error: "Invalid chat search." },
					);
					return;
				}
				if (
					req.method === "GET" &&
					workspaceId &&
					location.searchParams.has("beforeId")
				) {
					// The sample socket sends all conversations in its hello.
					sendJson(res, 200, { conversations: [], more: false });
					return;
				}
				if (url.split("?")[0] === "/health") {
					res.setHeader("cache-control", "no-store");
					sendJson(res, 200, {
						status: "ok",
						runtime: "fixtures",
						data: "in-memory",
						auth: "disabled",
					});
					return;
				}
				if (!url.startsWith("/api/") && !url.startsWith("/widgets/resource")) {
					next();
					return;
				}
				serveLocalApi(req, res, url).catch((error: unknown) => {
					console.error("[local-api] request failed", error);
					if (!res.headersSent) {
						sendJson(res, 500, {
							json: {
								defined: false,
								code: "INTERNAL_SERVER_ERROR",
								message: "Local fixture middleware failed",
							},
						});
					} else {
						res.end();
					}
				});
			});
		},
	};
}
