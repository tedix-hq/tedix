const { channel } = require("node:diagnostics_channel");

const transportCodes = new Set([
	"EAI_AGAIN",
	"ECONNREFUSED",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"ENOTFOUND",
	"EPIPE",
	"ETIMEDOUT",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_SOCKET",
]);

// Wrangler's JSON formatter drops the cause. Observe it before fetch wraps it,
// without printing the error object (which can contain addresses and requests).
channel("undici:request:error").subscribe(({ request, error }) => {
	if (
		request?.method !== "POST" ||
		!/(?:^|\/)accounts\/[^/]+\/d1\/database\/[^/]+\/query(?:\?|$)/.test(
			request.path,
		)
	)
		return;
	const code = transportCodes.has(error?.code) ? error.code : "unknown";
	process.stderr.write(`D1 transport error: ${code}\n`);
});
