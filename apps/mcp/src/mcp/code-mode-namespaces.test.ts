import { expect, it } from "vite-plus/test";
import {
	directlyCalledCodeModeNamespaces,
	extractCodeModeExecutionNamespacesFromCode,
	extractCodeModeProviderNamespacesFromCode,
} from "./code-mode-namespaces";

it("reads discovery literals for catalog selection but not execution bindings", () => {
	const code = `
		async () => {
			// discover.list_namespaces()
			await discover.search({ namespace: "work", query: "status (open)" });
			await discover.describe("projects.list");
			return notes["list"]();
		}
	`;

	expect(extractCodeModeProviderNamespacesFromCode(code)).toEqual(
		new Set(["work", "projects", "notes"]),
	);
	expect(extractCodeModeExecutionNamespacesFromCode(code)).toEqual(
		new Set(["notes"]),
	);
});

it("keeps catalog selection unbounded when a discovery argument is not constant", () => {
	const code = `async () => discover.search({ namespace: ["work"].join("") })`;

	expect(extractCodeModeProviderNamespacesFromCode(code)).toBeNull();
});

it("ignores namespace-like text in literals and comments when finding direct calls", () => {
	const code = `
		async () => {
			const rows = ["projects.list()"];
			// work.list()
			rows.map((row) => row.trim());
			return notes["list"]();
		}
	`;

	expect(directlyCalledCodeModeNamespaces(code)).toEqual(new Set(["notes"]));
});
