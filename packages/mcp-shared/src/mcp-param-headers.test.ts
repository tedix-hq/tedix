/**
 * SEP-2243 `Mcp-Param-*` derivation — pure-function unit tests.
 *
 * Integration coverage lives with the consumers:
 * `packages/mcp-client-core/test/modern-protocol.test.ts` (stateless client)
 * and `apps/mcp/src/mcp/handler-mcp.test.ts` (upstream proxy).
 */
import { describe, expect, it } from "vite-plus/test";
import { decodeMcpHeaderValue } from "./mcp-param-headers";

describe("decodeMcpHeaderValue", () => {
	it("decodes the =?base64?…?= sentinel form (round-trips the encoder)", () => {
		expect(decodeMcpHeaderValue("=?base64?SGVsbG8sIOS4lueVjA==?=")).toBe(
			"Hello, 世界",
		);
		expect(decodeMcpHeaderValue("=?base64?IHBhZGRlZCA=?=")).toBe(" padded ");
		// A literal sentinel-shaped value encodes then decodes back to itself.
		expect(decodeMcpHeaderValue("=?base64?PT9iYXNlNjQ/ZmFrZT89?=")).toBe(
			"=?base64?fake?=",
		);
	});
});
