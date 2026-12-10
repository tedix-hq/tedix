import { describe, expect, test } from "vite-plus/test";
import {
	MODEL_AUTHORED_CODE_FLAG,
	withModelAuthoredCodeIsolation,
} from "./model-authored-code-loader";

const baseCode = {
	compatibilityDate: "2026-06-11",
	compatibilityFlags: ["nodejs_compat"],
	mainModule: "index.js",
	modules: { "index.js": "export default {}" },
} satisfies WorkerLoaderWorkerCode;

describe("withModelAuthoredCodeIsolation", () => {
	test("injects the flag into anonymous Loader manifests without mutating input", () => {
		let loaded: WorkerLoaderWorkerCode | undefined;
		const loader = {
			load: (code: WorkerLoaderWorkerCode) => {
				loaded = code;
				return {} as WorkerStub;
			},
			get: () => ({}) as WorkerStub,
		} satisfies WorkerLoader;

		withModelAuthoredCodeIsolation(loader).load(baseCode);

		expect(loaded?.compatibilityFlags).toEqual([
			"nodejs_compat",
			MODEL_AUTHORED_CODE_FLAG,
		]);
		expect(baseCode.compatibilityFlags).toEqual(["nodejs_compat"]);
	});
});
