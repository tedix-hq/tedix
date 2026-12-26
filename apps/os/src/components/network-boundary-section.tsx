/**
 * Admin › Connections › Check MCP traffic
 *
 * Shows and sets the Cloudflare One MCP network boundary
 * (`mcpNetworkSecurity.*`). Saving always stores observe-only mode; switching
 * to portal-only is a separate, confirmed step. Neither changes Cloudflare.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
	McpGatewayDetectionSchema,
	type McpNetworkControlConfig,
	type McpNetworkFindingSchema,
} from "@tedix/api-contract/schemas/mcp-network-security";
import * as z from "zod";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Input } from "@/components/kumo/input";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { mcpNetworkConfigQueryOptions } from "@/lib/query-options/connections";
import { errorMessage } from "@/lib/orpc-error";

const DISPOSITION_LABELS = {
	allow: "Allowed",
	observe: "Reported only",
	block: "Would be blocked",
} satisfies Record<
	z.infer<typeof McpNetworkFindingSchema>["disposition"],
	string
>;

/** Says when to use the save and switch buttons offered in each saved mode. */
const MODE_HELP = {
	not_set_up:
		"“Report only” marks requests that skip the portal when you check traffic. It doesn’t change Cloudflare.",
	observe_only:
		"Keep “Report only” while you find out what skips the portal. Switch to “Portal only” when all MCP traffic should use it; checks then mark other requests as “Would be blocked”. Neither one changes Cloudflare.",
	portal_only:
		"Checks mark requests that skip the portal as “Would be blocked”. Saving here goes back to “Report only”. Neither one changes Cloudflare.",
} satisfies Record<McpNetworkControlConfig["mode"] | "not_set_up", string>;

function parseHostnames(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((host) => host.trim().toLowerCase())
		.filter(Boolean);
}

export function NetworkBoundarySection({
	organizationId,
	canManage,
}: {
	organizationId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const query = useQuery(mcpNetworkConfigQueryOptions(organizationId));
	const saved = query.data?.config ?? null;

	const [accountId, setAccountId] = useState("");
	const [connectionId, setConnectionId] = useState("cloudflare");
	const [hostnames, setHostnames] = useState("");
	const [detectionsText, setDetectionsText] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!saved) return;
		setAccountId(saved.cloudflareAccountId);
		setConnectionId(saved.cloudflareConnectionId);
		setHostnames(saved.portalHostnames.join("\n"));
	}, [saved]);

	const configure = useMutation({
		mutationFn: (config: McpNetworkControlConfig) =>
			osApi.mcpNetworkSecurity.configure({ organizationId, config }),
		onSuccess: () => {
			setError(null);
			setConfirming(false);
			return queryClient.invalidateQueries({
				queryKey: mcpNetworkConfigQueryOptions(organizationId).queryKey,
			});
		},
		onError: (cause) => {
			setConfirming(false);
			setError(errorMessage(cause));
		},
	});

	const reconcile = useMutation({
		mutationFn: (detections: z.infer<typeof McpGatewayDetectionSchema>[]) =>
			osApi.mcpNetworkSecurity.reconcile({ organizationId, detections }),
		onSuccess: () => setError(null),
		onError: (cause) => setError(errorMessage(cause)),
	});

	const observeOnlyDraft = (): McpNetworkControlConfig => ({
		provider: "cloudflare_one",
		mode: "observe_only",
		cloudflareAccountId: accountId.trim(),
		cloudflareConnectionId: connectionId.trim() || "cloudflare",
		portalHostnames: parseHostnames(hostnames),
		directAccessExceptions: saved?.directAccessExceptions ?? [],
	});

	const runReconcile = () => {
		let detections: unknown = [];
		if (detectionsText.trim()) {
			try {
				detections = JSON.parse(detectionsText);
			} catch {
				setError("Gateway records must be valid JSON.");
				return;
			}
		}
		const parsed = z.array(McpGatewayDetectionSchema).safeParse(detections);
		if (!parsed.success) {
			setError(
				"Gateway records must be a JSON list, and each one needs requestId, observedAt, destinationUrl and trafficSource.",
			);
			return;
		}
		reconcile.mutate(parsed.data);
	};

	const canSave =
		canManage &&
		accountId.trim() !== "" &&
		parseHostnames(hostnames).length > 0 &&
		!configure.isPending;
	const result = reconcile.data;

	return (
		<section aria-label="Check MCP traffic" className="flex flex-col gap-3">
			<div>
				<Text role="section">Check MCP traffic</Text>
				<Text role="body" tone="secondary">
					Use this only if your organization sends MCP traffic through a
					Cloudflare One MCP portal and you want to find servers people reach
					without it. You don’t need it to connect accounts or add an MCP
					server.
				</Text>
			</div>
			{query.isError ? (
				<LoadError
					title="MCP traffic settings are unavailable"
					error={query.error}
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.isPending ? (
				<div
					role="status"
					aria-label="Loading MCP traffic settings"
					className="flex flex-col gap-3"
				>
					<Skeleton aria-hidden className="h-5 w-40" />
					<Skeleton aria-hidden className="h-9" />
					<Skeleton aria-hidden className="h-9" />
					<Skeleton aria-hidden className="h-20" />
				</div>
			) : (
				<>
					<Text role="body">
						{saved
							? `Current mode: ${saved.mode === "portal_only" ? "Portal only" : "Report only"}`
							: "Not set up yet."}
					</Text>
					<Input
						label="Cloudflare account ID"
						description="The account that runs your MCP portal."
						value={accountId}
						disabled={!canManage}
						onChange={(event) => setAccountId(event.target.value)}
					/>
					<Input
						label="Cloudflare connection ID"
						description="The Tedix connection to that account. Keep “cloudflare” unless yours has another ID."
						value={connectionId}
						disabled={!canManage}
						onChange={(event) => setConnectionId(event.target.value)}
					/>
					<Textarea
						label="Portal hostnames"
						description="The approved portal addresses, one per line, such as mcp.example.com."
						className="min-h-20"
						value={hostnames}
						disabled={!canManage}
						onChange={(event) => setHostnames(event.target.value)}
					/>
					{error && (
						<Alert variant="destructive">
							<AlertTitle>The last action failed</AlertTitle>
							<AlertDescription>{error}</AlertDescription>
						</Alert>
					)}
					<Text role="body" tone="secondary">
						{MODE_HELP[saved?.mode ?? "not_set_up"]}
					</Text>
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={!canSave}
							loading={configure.isPending && !confirming}
							onClick={() => configure.mutate(observeOnlyDraft())}
						>
							Save as report only
						</Button>
						{saved?.mode === "observe_only" && (
							<Button
								variant="secondary"
								disabled={!canManage || configure.isPending}
								onClick={() => setConfirming(true)}
							>
								Switch to portal only…
							</Button>
						)}
					</div>
					<Textarea
						label="Cloudflare Gateway records (JSON)"
						description="After saving, paste MCP requests from your Gateway logs to see which ones skipped the portal. Each record needs requestId, observedAt, destinationUrl and trafficSource."
						value={detectionsText}
						disabled={!canManage}
						onChange={(event) => setDetectionsText(event.target.value)}
					/>
					<div>
						<Button
							variant="secondary"
							disabled={!canManage || !saved || reconcile.isPending}
							loading={reconcile.isPending}
							onClick={runReconcile}
						>
							Check traffic
						</Button>
					</div>
					{result && (
						<div aria-label="Traffic findings" className="flex flex-col gap-1">
							<Text role="body">
								{result.findings.length} finding
								{result.findings.length === 1 ? "" : "s"} against{" "}
								{result.approvedDestinationCount} approved destinations (
								{result.counts.unknownServer} unknown).
							</Text>
							<ul className="flex flex-col gap-1">
								{result.findings.map((finding) => (
									<li key={finding.requestId}>
										<Text role="body">
											{finding.destinationOrigin} —{" "}
											{finding.classification.replaceAll("_", " ")} (
											{DISPOSITION_LABELS[finding.disposition]})
										</Text>
									</li>
								))}
							</ul>
						</div>
					)}
				</>
			)}
			<Dialog
				open={confirming}
				onOpenChange={(open) => {
					if (!configure.isPending) setConfirming(open);
				}}
			>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>Switch to portal only?</DialogTitle>
						<DialogDescription>
							Traffic checks will mark requests that skip the portal as “Would
							be blocked”. This uses the saved settings, not unsaved edits, and
							is recorded in the audit log. It does not change Cloudflare;
							applying the block rule is a separate step.
						</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="secondary" onClick={() => setConfirming(false)}>
							Cancel
						</Button>
						<Button
							disabled={!canManage || saved?.mode !== "observe_only"}
							loading={configure.isPending}
							onClick={() => {
								if (saved?.mode === "observe_only") {
									configure.mutate({ ...saved, mode: "portal_only" });
								}
							}}
						>
							Confirm portal only
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
