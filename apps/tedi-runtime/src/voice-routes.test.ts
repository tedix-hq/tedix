import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { issueGatewayBrowserToken } from "@tedix/auth/gateway-browser-token";
import { EDGE_TEDI, edgeFetch, tediRequest } from "../test/tedi-edge";

const secret = "voice-route-test-secret";
const origin = "https://composer.example";
const token = await issueGatewayBrowserToken({
	secret,
	tediId: EDGE_TEDI.id,
	subject: "browser-user",
	allowedOrigin: origin,
	expiresAt: Math.floor(Date.now() / 1000) + 60,
});

const originalFormData = Request.prototype.formData;
let parseCalls = 0;
Request.prototype.formData = async () => {
	parseCalls++;
	throw new Error("Unexpected multipart parsing");
};
try {
	const { response } = await edgeFetch(
		tediRequest("/voice/transcribe", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				Origin: origin,
				"Content-Type": "multipart/form-data; boundary=audio",
				"Content-Length": String(25 * 1024 * 1024 + 1),
			},
			body: "multipart placeholder",
		}),
		{ env: { SECRETS_MASTER_KEY: secret } },
	);
	assert.equal(response.status, 413);
	assert.equal(response.headers.get("Access-Control-Allow-Origin"), origin);
	assert.equal(parseCalls, 0);
} finally {
	Request.prototype.formData = originalFormData;
}
