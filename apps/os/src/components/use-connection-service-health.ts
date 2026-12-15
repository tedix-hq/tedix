import { useState } from "react";
import type { ServiceHealth } from "@/components/account-list-model";
import { osDirectReadApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";

export function useConnectionServiceHealth() {
	const [serviceHealthByApp, setServiceHealthByApp] = useState<
		Record<string, ServiceHealth | undefined>
	>({});

	const handleCheckService = async (appSlugs: string[]) => {
		setServiceHealthByApp((current) => ({
			...current,
			...Object.fromEntries(
				appSlugs.map((appSlug) => [
					appSlug,
					{
						status: "checking",
						detail: "",
						appSlug,
						toolCount: null,
					} satisfies ServiceHealth,
				]),
			),
		}));
		await Promise.all(
			appSlugs.map(async (appSlug) => {
				let health: ServiceHealth;
				try {
					const result = await osDirectReadApi.mcpHealth.run({
						appSlug,
						authStrategy: "auto",
						tasksExtension: "ignore",
					});
					health = {
						status: result.allPassed ? "healthy" : "unhealthy",
						detail: result.allPassed
							? `${result.passCount} protocol checks passed.`
							: `${result.failCount} of ${result.passCount + result.failCount} protocol checks failed.`,
						appSlug,
						toolCount: result.toolCount,
					};
				} catch (error) {
					health = {
						status: "error",
						detail: errorMessage(error, "The app service check could not run."),
						appSlug,
						toolCount: null,
					};
				}
				setServiceHealthByApp((current) => ({
					...current,
					[appSlug]: { ...health, checkedAt: new Date().toISOString() },
				}));
			}),
		);
	};

	return { serviceHealthByApp, handleCheckService };
}
