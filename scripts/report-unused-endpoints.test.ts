import { describe, expect, it } from "vite-plus/test";
import {
	collectKeys,
	findUncalled,
	publicKeys,
} from "./report-unused-endpoints.ts";

const procedure = (tags?: string[]) => ({
	"~orpc": { errorMap: {}, meta: tags ? { "~openapi": { tags } } : {} },
});

describe("report-unused-endpoints", () => {
	it("skips internal keys and finds keys without a caller", () => {
		const keys = collectKeys({
			work: { list: procedure(["work"]), sync: procedure(["internal"]) },
			ping: procedure(),
		});
		expect(keys.map((k) => k.key)).toEqual(["work.list", "work.sync", "ping"]);
		const pub = publicKeys(keys);
		expect(pub).toEqual(["work.list", "ping"]);
		const source =
			'await orpc.work\n  ?.list.call();\nconst x = "work.listAll";';
		expect(findUncalled(pub, source)).toEqual(["ping"]);
	});
});
