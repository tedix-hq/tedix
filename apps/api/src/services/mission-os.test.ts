import { parseGateConfig } from "@tedix/api-contract/contracts/tedi-objectives";
import { describe, expect, it } from "vite-plus/test";
import { computeGateGraduation } from "./mission-os";

describe("computeGateGraduation", () => {
	const baseConfig = {
		autonomyLevel: "supervised" as const,
		gateType: "first_n" as const,
		graduationCriteria: { consecutiveSuccesses: 3 },
		currentStreak: 0,
		lastGraduatedAt: null as string | null,
	};

	it("resets streak on failure", () => {
		const config = { ...baseConfig, currentStreak: 2 };
		const { newConfig, graduated } = computeGateGraduation(config, "failure");
		expect(newConfig.currentStreak).toBe(0);
		expect(graduated).toBe(false);
	});

	it("graduates after reaching threshold", () => {
		const config = { ...baseConfig, currentStreak: 2 };
		const { newConfig, graduated } = computeGateGraduation(config, "success");
		expect(graduated).toBe(true);
		expect(newConfig.autonomyLevel).toBe("autonomous");
		expect(newConfig.currentStreak).toBe(0);
		expect(newConfig.lastGraduatedAt).toBeTruthy();
	});

	it("never auto-promotes 'always' gate type", () => {
		const config = {
			...baseConfig,
			gateType: "always" as const,
			currentStreak: 10,
		};
		const { graduated } = computeGateGraduation(config, "success");
		expect(graduated).toBe(false);
	});

	describe("complexity floor", () => {
		it("a trivial success neither advances nor resets the streak", () => {
			const config = { ...baseConfig, currentStreak: 2 };
			// complexity 0 < default floor 2 → graduation-inert
			const { newConfig, graduated } = computeGateGraduation(
				config,
				"success",
				0,
			);
			expect(graduated).toBe(false);
			expect(newConfig.currentStreak).toBe(2);
			expect(newConfig.autonomyLevel).toBe("supervised");
		});

		it("a failure still resets the streak regardless of complexity", () => {
			const config = { ...baseConfig, currentStreak: 2 };
			const { newConfig, graduated } = computeGateGraduation(
				config,
				"failure",
				0,
			);
			expect(graduated).toBe(false);
			expect(newConfig.currentStreak).toBe(0);
		});

		it("legacy gateConfig JSON without minComplexity gets the default floor", () => {
			const legacy = parseGateConfig(
				JSON.stringify({
					autonomyLevel: "supervised",
					gateType: "first_n",
					graduationCriteria: { consecutiveSuccesses: 3 },
					currentStreak: 2,
					lastGraduatedAt: null,
				}),
			);
			expect(legacy.graduationCriteria.minComplexity).toBeUndefined();
			// complexity 1 < DEFAULT_GATE_MIN_COMPLEXITY (2) → frozen
			const frozen = computeGateGraduation(legacy, "success", 1);
			expect(frozen.graduated).toBe(false);
			expect(frozen.newConfig.currentStreak).toBe(2);
			// complexity 2 ≥ default floor → graduates
			const advanced = computeGateGraduation(legacy, "success", 2);
			expect(advanced.graduated).toBe(true);
		});
	});
});
