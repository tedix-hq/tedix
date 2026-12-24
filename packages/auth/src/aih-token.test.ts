import { describe, expect, it } from "vite-plus/test";
import { aihClientSecretNames } from "./aih-token.ts";

describe("aihClientSecretNames", () => {
	const separators = "_-".repeat(32 * 1024);

	it("collapses long separator runs and trims them at the edges", () => {
		expect(
			aihClientSecretNames(`${separators}app${separators}server9${separators}`),
		).toEqual({
			clientIdName: "AIH_CLIENT_ID_APP_SERVER9",
			clientSecretName: "AIH_CLIENT_SECRET_APP_SERVER9",
		});
	});

	it("uses the default names when the target contains only separators", () => {
		expect(aihClientSecretNames(separators)).toEqual({
			clientIdName: "AIH_CLIENT_ID",
			clientSecretName: "AIH_CLIENT_SECRET",
		});
	});
});
