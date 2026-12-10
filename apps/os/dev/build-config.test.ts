import { describe, expect, test } from "vite-plus/test";
import {
	isLocalOsBuildLane,
	PUBLIC_OVERLAY_PLACEHOLDER,
	resolveOsBuildConfig,
} from "./build-config";

const cloudLike = {
	API_URL: "https://api.example.test",
	DESCOPE_PROJECT_ID: "P2example000000000000000000",
	DESCOPE_BASE_URL: "https://auth.example.test",
	OS_URL: "https://os.example.test",
	SESSION_BROKER_URL: "https://auth.example.test",
};

describe("Tedix OS build configuration", () => {
	test("the OSS export placeholder counts as unset", () => {
		expect(() =>
			resolveOsBuildConfig({
				environment: {},
				localLane: false,
				workerVars: {
					API_URL: PUBLIC_OVERLAY_PLACEHOLDER,
					DESCOPE_PROJECT_ID: PUBLIC_OVERLAY_PLACEHOLDER,
					DESCOPE_BASE_URL: cloudLike.DESCOPE_BASE_URL,
					OS_URL: PUBLIC_OVERLAY_PLACEHOLDER,
					SESSION_BROKER_URL: PUBLIC_OVERLAY_PLACEHOLDER,
				},
			}),
		).toThrow(
			/TEDIX_BUILD_API_URL, TEDIX_BUILD_DESCOPE_PROJECT_ID, TEDIX_BUILD_OS_URL, TEDIX_BUILD_SESSION_BROKER_URL not set/,
		);
	});

	test("rejects a split or malformed browser authentication topology", () => {
		for (const vars of [
			{ ...cloudLike, SESSION_BROKER_URL: "https://other.example.test" },
			{ ...cloudLike, OS_URL: "https://os.example.test/path" },
			{ ...cloudLike, OS_URL: cloudLike.SESSION_BROKER_URL },
			{ ...cloudLike, OS_URL: "https://os.tedix.dev" },
		]) {
			expect(() =>
				resolveOsBuildConfig({
					environment: {},
					localLane: false,
					workerVars: vars,
				}),
			).toThrow();
		}
	});

	test("only the isolated local lanes may build on sentinels", () => {
		expect(
			isLocalOsBuildLane(
				{ TEDIX_BUILD_LOCAL_DEMO_ENABLED: "true" },
				"fixtures",
				"build",
			),
		).toBe(true);
		expect(isLocalOsBuildLane({}, "local-worker", "build")).toBe(true);
		expect(isLocalOsBuildLane({}, "fixtures", "serve")).toBe(true);
		expect(isLocalOsBuildLane({}, "fixtures", "build")).toBe(false);
		expect(isLocalOsBuildLane({}, "remote-worker", "serve")).toBe(false);
		expect(isLocalOsBuildLane({}, "live-api", "serve")).toBe(false);
	});
});
