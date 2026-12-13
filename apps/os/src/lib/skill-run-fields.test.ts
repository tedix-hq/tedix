import { describe, expect, it } from "vite-plus/test";
import {
	initialSkillRunFieldValues,
	skillRunFields,
	skillRunParams,
} from "./skill-run-fields";

const fields = skillRunFields({
	type: "object",
	properties: {
		period: { type: "string", enum: ["last_7_days", "last_30_days"] },
		includeRefunds: { type: "boolean", default: false },
		limit: { type: "integer", default: 10 },
		ids: { type: "array" },
		legacyMode: { type: "boolean" },
	},
	required: ["period"],
});

describe("skill run fields", () => {
	it("has no fields without declared properties", () => {
		expect(skillRunFields(null)).toEqual([]);
		expect(skillRunFields({ type: "object" })).toEqual([]);
	});

	it("starts from defaults and sends typed values", () => {
		const values = initialSkillRunFieldValues(fields);
		expect(values).toMatchObject({ limit: "10", includeRefunds: "false" });
		expect(
			skillRunParams(fields, { ...values, period: "last_7_days", ids: "[1]" }),
		).toEqual({
			ok: true,
			params: {
				period: "last_7_days",
				includeRefunds: false,
				limit: 10,
				ids: [1],
			},
		});
	});

	it("leaves an untouched optional switch out but keeps one turned off", () => {
		const values: Record<string, string> = {
			...initialSkillRunFieldValues(fields),
			period: "last_7_days",
		};
		expect(values["legacyMode"]).toBe("");
		const untouched = skillRunParams(fields, values);
		expect(untouched.ok && "legacyMode" in untouched.params).toBe(false);
		expect(skillRunParams(fields, { ...values, legacyMode: "false" })).toEqual({
			ok: true,
			params: {
				period: "last_7_days",
				includeRefunds: false,
				limit: 10,
				legacyMode: false,
			},
		});
	});

	it("reports a missing required field and bad numbers by name", () => {
		const values = initialSkillRunFieldValues(fields);
		expect(skillRunParams(fields, { ...values, limit: "1.5" })).toEqual({
			ok: false,
			errors: {
				period: "This field is required.",
				limit: "Enter a whole number.",
			},
		});
	});
});
