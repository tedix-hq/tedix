import { describe, expect, it } from "vite-plus/test";
import { computeGateGraduation } from "./mission-os";

describe("computeGateGraduation", () => {
	const baseConfig = {
		autonomyLevel: "supervised" as const,
		gateType: "first_n" as const,
		graduationCriteria: { consecutiveSuccesses: 3, minComplexity: 2 },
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
	});
});
