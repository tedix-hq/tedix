import { describe, expect, it } from "vite-plus/test";
import { ErrorCodes } from "../rpc/orpc";
import { skillRuntimeErrorCode } from "./skill-runtime-error";

describe("skillRuntimeErrorCode", () => {
	it.each([
		[401, ErrorCodes.BAD_GATEWAY],
		[503, ErrorCodes.SERVICE_UNAVAILABLE],
		[502, ErrorCodes.BAD_GATEWAY],
		[403, ErrorCodes.FORBIDDEN],
	])("maps runtime status %i to %s", (status, code) => {
		expect(skillRuntimeErrorCode(status)).toBe(code);
	});
});
