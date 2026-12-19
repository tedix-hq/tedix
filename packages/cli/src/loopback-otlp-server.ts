import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createGunzip } from "node:zlib";
import {
	createOtlpLaneCollector,
	type OtlpLaneSnapshot,
} from "./otlp-lane-collector";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function readBoundedJsonBody(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const encoding = String(req.headers["content-encoding"] ?? "")
			.trim()
			.toLowerCase();
		if (encoding && encoding !== "identity" && encoding !== "gzip") {
			reject(new Error("Unsupported content-encoding"));
			return;
		}
		const stream = encoding === "gzip" ? req.pipe(createGunzip()) : req;
		const chunks: Buffer[] = [];
		let total = 0;
		const fail = (err: Error) => {
			req.destroy();
			stream.destroy();
			reject(err);
		};
		req.on("error", fail);
		stream.on("error", fail);
		stream.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				fail(new Error("OTLP payload exceeds limit"));
				return;
			}
			chunks.push(chunk);
		});
		stream.on("end", () => {
			try {
				const text = Buffer.concat(chunks).toString("utf8");
				resolve(text ? JSON.parse(text) : {});
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	});
}

export interface LoopbackOtlpServer {
	endpoint: string;
	env: Record<string, string>;
	snapshot: () => OtlpLaneSnapshot;
	close: () => Promise<void>;
}

/** Ephemeral 127.0.0.1 OTLP HTTP/JSON receiver authenticated with a per-lane token. */
export async function startLoopbackOtlpServer(
	defaultModel: string | null = null,
): Promise<LoopbackOtlpServer> {
	const token = randomBytes(24).toString("hex");
	const expectedToken = Buffer.from(token, "utf8");
	const collector = createOtlpLaneCollector(defaultModel);

	const handle = async (req: IncomingMessage, res: ServerResponse) => {
		const presented = String(req.headers["x-tedix-otel-token"] ?? "");
		const presentedBuf = Buffer.from(presented, "utf8");
		if (
			presentedBuf.length !== expectedToken.length ||
			!timingSafeEqual(presentedBuf, expectedToken)
		) {
			res.writeHead(401, { "content-type": "application/json" });
			res.end("{}");
			return;
		}
		const url = (req.url ?? "").split("?")[0];
		if (
			req.method !== "POST" ||
			(url !== "/v1/traces" && url !== "/v1/logs" && url !== "/v1/metrics")
		) {
			res.writeHead(404, { "content-type": "application/json" });
			res.end("{}");
			return;
		}
		const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
		if (contentType && !contentType.includes("application/json")) {
			res.writeHead(415, { "content-type": "application/json" });
			res.end("{}");
			return;
		}
		try {
			const body = await readBoundedJsonBody(req);
			collector.ingest(body);
			res.writeHead(200, { "content-type": "application/json" });
			res.end("{}");
		} catch {
			res.writeHead(400, { "content-type": "application/json" });
			res.end("{}");
		}
	};

	const server = createServer((req, res) => {
		void handle(req, res);
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	server.unref();
	const { port } = server.address() as AddressInfo;
	const endpoint = `http://127.0.0.1:${port}`;
	let closed: Promise<void> | undefined;

	return {
		endpoint,
		env: {
			OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
			OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
			OTEL_EXPORTER_OTLP_HEADERS: `x-tedix-otel-token=${token}`,
			TEDIX_LANE_OTLP_ENDPOINT: endpoint,
		},
		snapshot: () => collector.snapshot(),
		close: () =>
			(closed ??= new Promise<void>((resolve) => {
				server.close(() => resolve());
			})),
	};
}
