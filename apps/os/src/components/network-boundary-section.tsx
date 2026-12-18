/**
 * Admin › Connections › Network boundary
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
				setError("Detections must be valid JSON.");
				return;
			}
		}
		const parsed = z.array(McpGatewayDetectionSchema).safeParse(detections);
		if (!parsed.success) {
			setError("Detections must be a list of Gateway detection records.");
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
		<section aria-label="Network boundary" className="flex flex-col gap-3">
			<div>
				<Text role="section">Network boundary</Text>
				<Text role="body" tone="secondary">
					Tell Tedix which Cloudflare One MCP Portal hostnames are approved.
					Observe-only mode reports servers reached outside the Portal; it does
					not block anything.
				</Text>
			</div>
			{query.isError ? (
				<LoadError
					title="Network boundary is unavailable"
					error={query.error}
					onRetry={() => query.refetch()}
					retrying={query.isFetching}
				/>
			) : query.isPending ? (
				<div
					role="status"
					aria-label="Loading network boundary"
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
							? `Current mode: ${saved.mode === "portal_only" ? "Portal-only" : "Observe-only"}`
							: "Not configured yet."}
					</Text>
					<Input
						aria-label="Cloudflare account ID"
						placeholder="Cloudflare account ID"
						value={accountId}
						disabled={!canManage}
						onChange={(event) => setAccountId(event.target.value)}
					/>
					<Input
						aria-label="Cloudflare connection ID"
						placeholder="Cloudflare connection ID"
						value={connectionId}
						disabled={!canManage}
						onChange={(event) => setConnectionId(event.target.value)}
					/>
					<Textarea
						aria-label="Portal hostnames"
						placeholder="Portal hostnames, one per line"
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
					<div className="flex flex-wrap gap-2">
						<Button
							disabled={!canSave}
							loading={configure.isPending && !confirming}
							onClick={() => configure.mutate(observeOnlyDraft())}
						>
							Save (observe-only)
						</Button>
						{saved?.mode === "observe_only" && (
							<Button
								variant="secondary"
								disabled={!canManage || configure.isPending}
								onClick={() => setConfirming(true)}
							>
								Switch to portal-only…
							</Button>
						)}
					</div>
					<Textarea
						aria-label="Gateway detections (JSON, optional)"
						placeholder="Gateway detections as a JSON list (optional)"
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
							Reconcile
						</Button>
					</div>
					{result && (
						<div
							aria-label="Reconcile findings"
							className="flex flex-col gap-1"
						>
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
						<DialogTitle>Switch to portal-only?</DialogTitle>
						<DialogDescription>
							This records portal-only mode using the saved settings and is
							audited. Unsaved edits won’t be applied. It does not change
							Cloudflare by itself; applying the block rule is a separate step.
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
							Confirm portal-only
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
