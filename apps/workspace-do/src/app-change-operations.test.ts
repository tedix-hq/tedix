import { expect, test } from "bun:test";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import {
	AppChangeOperationsSchema,
	withChangeOperations,
} from "./app-change-operations";

const operation = (name: string, effect: "read" | "write" | "destructive") => ({
	name,
	description: `Do ${name}`,
	input: { type: "object" as const },
	effect,
});

test("a chat cannot declare a read, which could leave no receipt", () => {
	expect(
		AppChangeOperationsSchema.safeParse([operation("list", "read")]).success,
	).toBe(false);
	expect(
		AppChangeOperationsSchema.safeParse([operation("add", "write")]).success,
	).toBe(true);
});

test("an edit's list replaces the app's changes and keeps its reads and file steps", () => {
	const declared: NonNullable<OsGadgetManifest["operations"]> = [
		operation("list", "read"),
		{ ...operation("saveSheet", "write"), outputSlot: "sheet" },
		operation("add", "write"),
	];
	expect(
		withChangeOperations(declared, [
			{ ...operation("remove", "destructive"), effect: "destructive" },
		]).map(({ name }) => name),
	).toEqual(["list", "saveSheet", "remove"]);
});
