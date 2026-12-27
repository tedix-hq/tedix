import {
	LoadError,
	Alert,
	AlertDescription,
	AlertTitle,
} from "@/components/kumo/alert";
import { Label } from "@/components/kumo/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { portableWebMcpConfigurationsQueryOptions } from "@/lib/query-options/connections";
import { useQuery } from "@tanstack/react-query";
import type { PortableWebMcpProfile } from "@tedix/api-contract/schemas/portable-webmcp";
import { useState } from "react";
import { PortableWebMcpInstallationEditor } from "./portable-webmcp-installation-editor";

export function PortableWebMcpBuilder({
	fallbackProfile,
}: {
	fallbackProfile?: PortableWebMcpProfile;
}) {
	const query = useQuery(portableWebMcpConfigurationsQueryOptions());
	const [selectedId, setSelectedId] = useState("");
	const selected =
		query.data?.find((item) => item.installationId === selectedId) ??
		query.data?.[0];
	return (
		<section
			className="grid gap-4 xl:col-span-2"
			aria-labelledby="portable-webmcp-heading"
		>
			<div>
				<Text
					as="h3"
					role="section"
					weight="semibold"
					tone="strong"
					id="portable-webmcp-heading"
				>
					Page tools
				</Text>
				<p className="text-kumo-subtle">
					Page tools let an assistant use selected tools on matching pages.
					Publish to the selected site, choose other sites below to include
					them, or restore an earlier version to undo a change.
				</p>
			</div>
			{query.isPending && <LoadingArea className="h-36" />}
			{query.isError && (
				<LoadError
					title="Could not load page tools"
					error={query.error}
					onRetry={() => {
						void query.refetch();
					}}
					retrying={query.isFetching}
					help="The list of sites could not be loaded. Try again in a moment."
				/>
			)}
			{query.data?.length === 0 && (
				<Alert>
					<AlertTitle>Connect a site first</AlertTitle>
					<AlertDescription>
						Page tools work only on the pages of a site that is connected to
						Tedix.
					</AlertDescription>
				</Alert>
			)}
			{selected && (
				<>
					<Label className="grid gap-1">
						Site
						<Select
							value={selected.installationId}
							onValueChange={(value) => value && setSelectedId(value)}
						>
							<SelectTrigger aria-label="Site">
								<SelectValue>{`Site ${selected.externalTenantId}`}</SelectValue>
							</SelectTrigger>
							<SelectContent>
								{query.data?.map((item) => (
									<SelectItem
										key={item.installationId}
										value={item.installationId}
									>
										Site {item.externalTenantId}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Label>
					<PortableWebMcpInstallationEditor
						key={`${selected.installationId}:${selected.revision}`}
						configuration={selected}
						fallbackProfile={fallbackProfile}
					/>
				</>
			)}
		</section>
	);
}
