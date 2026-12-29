import { lookup } from "node:dns/promises";
import { createServer } from "node:http";
import { createConnection, isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import ipaddr from "ipaddr.js";

export const PRIVATE_BROWSER_REFUSED =
	"This tab can only reach public HTTPS sites on the standard port, to protect your computer and network. Ask the Tedi to use a public link.";
export const TEDIX_PAGE_REFUSED =
	"Tedi tabs block Tedix pages so a Tedi cannot approve its own requests. Open Tedix from your workspace.";

function publicAddress(value: string) {
	const ip = ipaddr.parse(value);
	if (ip.range() !== "unicast") return false;
	// Only global unicast. Exclude the local-use translation prefix, newer
	// documentation range and addresses on this computer's own links as well.
	if (
		ip.kind() === "ipv6" &&
		(!ip.match(ipaddr.IPv6.parse("2000::"), 3) ||
			ip.match(ipaddr.IPv6.parse("3fff::"), 20))
	)
		return false;
	return !Object.values(networkInterfaces())
		.flat()
		.some((one) => {
			if (!one) return false;
			const own = ipaddr.parse(one.address);
			if (own.kind() !== ip.kind()) return false;
			return (
				own.toString() === ip.toString() ||
				Boolean(
					one.cidr &&
					ipaddr.isValidCIDR(one.cidr) &&
					ip.match(ipaddr.parseCIDR(one.cidr)),
				)
			);
		});
}

export function browserNetworkRefusal(value: string) {
	const url = URL.parse(value);
	if (
		!url ||
		!["https:", "wss:"].includes(url.protocol) ||
		url.username ||
		url.password ||
		url.port
	)
		return PRIVATE_BROWSER_REFUSED;
	const host = url.hostname.replace(/\.$/, "");
	if (host === "tedix.dev" || host.endsWith(".tedix.dev"))
		return TEDIX_PAGE_REFUSED;
	const address = host.replace(/^\[|\]$/g, "");
	if (isIP(address))
		return publicAddress(address) ? undefined : PRIVATE_BROWSER_REFUSED;
	if (
		!host.includes(".") ||
		/\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host)
	)
		return PRIVATE_BROWSER_REFUSED;
}

/** Resolve once per tunnel and dial the checked IP, keeping TLS end-to-end.
 * A separate DNS check followed by Chromium's own resolution is insufficient. */
export async function publicBrowserAddresses(
	url: URL,
	resolveAddresses = (hostname: string) => lookup(hostname, { all: true }),
) {
	if (browserNetworkRefusal(url.href)) return [];
	const hostname = url.hostname.replace(/^\[|\]$/g, "");
	const family = isIP(hostname);
	const records = family
		? [{ address: hostname, family }]
		: await resolveAddresses(hostname.replace(/\.?$/, "."));
	return records.every(({ address }) => isIP(address) && publicAddress(address))
		? records
		: [];
}

/** Chromium routes the guest's traffic here with its implicit bypass disabled.
 * Accept HTTPS tunnels only and never use the machine's configured proxy. */
export async function startPublicBrowserProxy(blocked: (host: string) => void) {
	const sockets = new Set<Socket>();
	const server = createServer({ headersTimeout: 5000 }, (_req, reply) => {
		reply.writeHead(403, { Connection: "close" }).end();
	});
	server.maxConnections = 128;
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("connect", (req, downstream, head) => {
		void (async () => {
			const target =
				/^[\w.\[\]:-]+:443$/.test(req.url ?? "") &&
				URL.parse(`https://${req.url}`);
			if (!target) return downstream.destroy();
			// A site may have both IPv4 and IPv6 records. Pass checked literals
			// to Node's family selection so it can fall back without another lookup.
			const addresses = await publicBrowserAddresses(target);
			if (downstream.destroyed) return;
			if (!addresses.length) {
				blocked(target.hostname);
				downstream.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
				return;
			}
			const upstream = createConnection({
				host: target.hostname,
				port: 443,
				autoSelectFamily: true,
				lookup: (_host, options, callback) => {
					const first = addresses[0]!;
					if (options.all) callback(null, addresses);
					else callback(null, first.address, first.family);
				},
			});
			upstream.setTimeout(15000, () => upstream.destroy());
			upstream.once("error", () => downstream.destroy());
			upstream.once("close", () => downstream.destroy());
			downstream.once("close", () => upstream.destroy());
			upstream.once("connect", () => {
				upstream.setTimeout(0);
				downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) upstream.write(head);
				downstream.pipe(upstream).pipe(downstream);
			});
		})().catch(() => downstream.destroy());
	});
	const port = await new Promise<number>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address && typeof address === "object") resolve(address.port);
			else reject(Error("The browser network protection could not start."));
		});
	});
	return {
		proxyRules: `http://127.0.0.1:${port}`,
		close() {
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}
