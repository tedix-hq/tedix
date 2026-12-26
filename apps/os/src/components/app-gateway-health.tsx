import { useQuery } from "@tanstack/react-query";
import type { App } from "@tedix/api-contract/schemas/app";
import { useMemo, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { isLocalSession } from "@/lib/local-inference";
import { osDirectReadApi } from "@/lib/api";
import { formatCount, formatPercentPoints } from "@/lib/format";
import { errorMessage } from "@/lib/orpc-error";
import {
	appAnalyticsRange,
	appMetricsQueryOptions,
} from "@/lib/query-options/apps";

type HealthState =
	| { status: "checking" }
	| { status: "healthy"; toolCount: number }
	| { status: "issue"; failed: number; total: number }
	| { status: "error"; message: string };

function gatewayHealthSentence(state: HealthState | null): string {
	if (!state) return "Not checked yet.";
	switch (state.status) {
		case "checking":
			return "Checking…";
		case "healthy":
			return `Working. AI tools can reach ${formatCount(state.toolCount)} ${state.toolCount === 1 ? "tool" : "tools"}.`;
		case "issue":
			return `Not fully working: ${state.failed} of ${state.total} checks failed.`;
		case "error":
			return `The check could not run: ${state.message}`;
	}
}

function gatewayUsageSentence(
	sessions: number | null,
	successRate: number | null,
): string | null {
	if (sessions == null) return null;
	if (sessions === 0) return "Nobody has used it in the last 30 days.";
	const used = `Used in ${formatCount(sessions)} ${sessions === 1 ? "session" : "sessions"} in the last 30 days`;
	return successRate == null
		? `${used}.`
		: `${used}; ${formatPercentPoints(successRate)} finished without errors.`;
}

export function GatewayHealth({ app }: { app: App }) {
	const [health, setHealth] = useState<HealthState | null>(null);
	const range = useMemo(() => appAnalyticsRange(), []);
	const metrics = useQuery({
		...appMetricsQueryOptions(app.id, range),
		retry: false,
		refetchOnWindowFocus: false,
	});
	const check = async () => {
		setHealth({ status: "checking" });
		try {
			const result = await osDirectReadApi.mcpHealth.run({
				appSlug: app.slug,
				authStrategy: "auto",
				tasksExtension: "ignore",
			});
			setHealth(
				result.allPassed
					? { status: "healthy", toolCount: result.toolCount ?? 0 }
					: {
							status: "issue",
							failed: result.failCount,
							total: result.passCount + result.failCount,
						},
			);
		} catch (error) {
			setHealth({
				status: "error",
				message: errorMessage(error, "Try again in a minute."),
			});
		}
	};
	const usage = gatewayUsageSentence(
		metrics.data?.totalSessions ?? null,
		metrics.data?.successRate ?? null,
	);
	return (
		<PageSection aria-labelledby="gateway-health-title">
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="gateway-health-title">Is it working?</SectionTitle>
				</SectionHeading>
			</SectionHeader>
			<Surface className="grid min-w-0 gap-3 p-4">
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
					<Text
						as="p"
						role="body"
						className="m-0 min-w-0"
						tone={
							health?.status === "issue" || health?.status === "error"
								? "error"
								: health?.status === "healthy"
									? "success"
									: "default"
						}
						aria-live="polite"
					>
						{isLocalSession() ? (
							<>
								To check this local gateway, copy the connection address above
								into an MCP client on this computer. Use{" "}
								<code>{LOCAL_DEMO_TOKEN}</code> as the bearer token for
								localhost only. Connect and list the tools. If you see{" "}
								<code>code</code> and <code>ask</code>, the gateway is
								responding.
							</>
						) : (
							gatewayHealthSentence(health)
						)}
					</Text>
					{!isLocalSession() && (
						<Button
							size="sm"
							variant="outline"
							onClick={() => void check()}
							disabled={health?.status === "checking"}
						>
							{health?.status === "checking" ? "Checking…" : "Check connection"}
						</Button>
					)}
				</div>
				{usage ? (
					<Text as="p" role="body" tone="secondary" className="m-0">
						{usage}{" "}
						<Link
							href={`/apps/${app.id}/analytics`}
							className="whitespace-nowrap"
						>
							See usage
						</Link>
					</Text>
				) : null}
			</Surface>
		</PageSection>
	);
}
