import { expect, it } from "vite-plus/test";
import {
	DEFAULT_EMBEDDED_WIDGET_ACCESS,
	providerWidgetAllowsTedi,
} from "./embedded-widget-access";

const workerA = "11111111-1111-4111-8111-111111111111",
	workerB = "22222222-2222-4222-8222-222222222222";
it("revoking an allowed worker removes its embedded authority", () => {
	const installation = {
		primaryTediId: workerA,
		provenance: {
			widgetAccess: {
				revision: 1,
				policy: {
					...DEFAULT_EMBEDDED_WIDGET_ACCESS,
					tediSelection: {
						defaultTediId: workerB,
						allowedTediIds: [workerA, workerB],
					},
				},
				updatedAt: "now",
				updatedBy: "admin",
			},
		},
	};
	expect(providerWidgetAllowsTedi(installation, workerB)).toBe(true);
	installation.provenance.widgetAccess.policy.tediSelection = {
		defaultTediId: workerA,
		allowedTediIds: [workerA],
	};
	expect(providerWidgetAllowsTedi(installation, workerB)).toBe(false);
});
