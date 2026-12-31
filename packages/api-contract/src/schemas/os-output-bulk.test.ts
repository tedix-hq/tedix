import { describe, expect, it } from "vite-plus/test";
import { OutputZipSelectionSchema } from "./os-output-bulk";

const workspaceId = "7c2f1a4e-8d3b-4e7a-9f10-2b5c6d7e8f90";
const outputId = "0b9d3c2a-1e4f-4a6b-8c7d-9e0f1a2b3c4d";

describe("OutputZipSelectionSchema", () => {
	it("accepts a whole workspace by its id alone", () => {
		expect(OutputZipSelectionSchema.safeParse({ workspaceId }).success).toBe(
			true,
		);
	});

	it("still requires a workspace for a folder download", () => {
		expect(
			OutputZipSelectionSchema.safeParse({ folderPath: "Reports" }).success,
		).toBe(false);
	});

	it("rejects an empty selection and a folder combined with files", () => {
		expect(OutputZipSelectionSchema.safeParse({}).success).toBe(false);
		expect(
			OutputZipSelectionSchema.safeParse({
				workspaceId,
				folderPath: "Reports",
				outputIds: [outputId],
			}).success,
		).toBe(false);
	});
});
