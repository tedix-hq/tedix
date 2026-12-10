import { expect, test } from "vite-plus/test";
import { localApiProxyOptions } from "./local-api-proxy";

test.each([
	"https://localhost:8790",
	"http://api.tedix.dev",
	"http://user:password@localhost:8790",
	"http://localhost:8790/rpc",
])("refuses to transmit the local identity to %s", (target) => {
	expect(() => localApiProxyOptions(target)).toThrow(
		"must be an HTTP loopback origin",
	);
});
