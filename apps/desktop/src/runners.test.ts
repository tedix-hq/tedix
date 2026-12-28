/// <reference types="bun-types" />
import { expect, test } from "bun:test";
import { editRunners } from "./runners-file";

test("refuses to edit an array runner entry", () => {
	expect(editRunners('{"runners":[[]]}', 0, "enabled", false)).toBeUndefined();
});
