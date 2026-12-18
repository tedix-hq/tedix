import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { ClipboardText } from "@/components/kumo/clipboard-text";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import { Link as KumoLink } from "@/components/kumo/link";
import { SectionTitle } from "@/components/kumo/page";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	docsSiteWorkspaceQueryOptions,
	sitesQueryOptions,
} from "@/lib/query-options/sites";

export function GitHubDocsForm({ onClose }: { onClose: () => void }) {
	const queryClient = useQueryClient();
	const [page, setPage] = useState(1);
	const [selected, setSelected] = useState("");
	const [folder, setFolder] = useState("docs");
	const [accessMode, setAccessMode] = useState<"public" | "organization">(
		"organization",
	);
	const [siteId, setSiteId] = useState("");
	const repositories = useQuery(
		osQuery.docs.listGitHubRepositories.queryOptions({ input: { page } }),
	);
	const repo = repositories.data?.repositories.find(
		(item) => `${item.connection}:${item.name}` === selected,
	);
	const create = useMutation({
		mutationFn: async () => {
			if (!repo) throw new Error("Choose a GitHub repository.");
			let id = siteId;
			if (!id) {
				const name = repo.name.slice(repo.name.indexOf("/") + 1);
				const slug = name
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.slice(0, 63)
					.replace(/^-|-$/g, "");
				const { site } = await osApi.docs.upsertSite({
					title: name,
					slug,
					description: `Documentation for ${name}`,
					sourceProvider: "github",
					sourceAuthMode: "connection",
					githubConnection: repo.connection,
					repositoryUrl: `https://github.com/${repo.name}.git`,
					branch: repo.branch,
					contentRoot: folder.trim(),
					accessMode,
				});
				id = site.id;
				setSiteId(id);
				void queryClient.invalidateQueries(sitesQueryOptions());
			}
			return osApi.docs.buildAndPublish({ siteId: id });
		},
	});
	const status = useQuery({
		...docsSiteWorkspaceQueryOptions(siteId),
		enabled: !!create.data,
		refetchInterval: (query) => {
			const build = query.state.data?.builds.find(
				(item) => item.id === create.data?.build.id,
			);
			return build &&
				(query.state.data?.site.activeBuildId === build.id ||
					build.status === "failed")
				? false
				: 2_000;
		},
	});
	const build = status.data?.builds.find(
		(item) => item.id === create.data?.build.id,
	);
	const live = Boolean(build && status.data?.site.activeBuildId === build.id);
	const siteUrl = status.data?.site.canonicalUrl;
	const problem = create.isError
		? errorMessage(create.error, "Could not start publishing documentation.")
		: build?.status === "failed"
			? errorMessage(build.error, "The documentation build failed.")
			: null;
	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				create.mutate();
			}}
		>
			<SectionTitle>From a GitHub repository</SectionTitle>
			{repositories.isPending ? <ListSkeleton /> : null}
			{repositories.isError ? (
				<LoadError
					title="Could not load repositories"
					error={repositories.error}
					retrying={repositories.isFetching}
					onRetry={() => void repositories.refetch()}
				/>
			) : null}
			{repositories.data?.connected === false ? (
				<KumoLink
					href="/admin/connections?q=GitHub"
					target="_blank"
					rel="noreferrer"
				>
					Connect GitHub
				</KumoLink>
			) : null}
			{repositories.data?.connected ? (
				<>
					<div className="grid gap-1">
						<Label htmlFor="docs-repository">Repository</Label>
						<Select
							value={selected || null}
							disabled={!!siteId || create.isPending}
							onValueChange={(value) => setSelected(value ?? "")}
						>
							<SelectTrigger id="docs-repository">
								<SelectValue placeholder="Choose a repository" />
							</SelectTrigger>
							<SelectContent>
								{repositories.data.repositories.map((item) => {
									const key = `${item.connection}:${item.name}`;
									return (
										<SelectItem key={key} value={key}>
											{item.name} ·{" "}
											{item.connection === "github"
												? "GitHub"
												: "GitHub API key"}
										</SelectItem>
									);
								})}
							</SelectContent>
						</Select>
					</div>
					{!siteId && (page > 1 || repositories.data.hasMore) ? (
						<div className="flex gap-2">
							<Button
								type="button"
								disabled={page === 1 || create.isPending}
								onClick={() => {
									setSelected("");
									setPage(page - 1);
								}}
							>
								Previous
							</Button>
							<Button
								type="button"
								disabled={!repositories.data.hasMore || create.isPending}
								onClick={() => {
									setSelected("");
									setPage(page + 1);
								}}
							>
								Next
							</Button>
						</div>
					) : null}
					<label className="grid gap-1">
						Folder
						<Input
							value={folder}
							disabled={!!siteId || create.isPending}
							onChange={(event) => setFolder(event.target.value)}
							required
						/>
					</label>
					<div className="grid gap-1">
						<Label htmlFor="docs-readers">Readers</Label>
						<Select
							value={accessMode}
							disabled={!!siteId || create.isPending}
							onValueChange={(value) =>
								setAccessMode(value === "public" ? "public" : "organization")
							}
						>
							<SelectTrigger id="docs-readers">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="organization">People in the org</SelectItem>
								<SelectItem value="public">Anyone</SelectItem>
							</SelectContent>
						</Select>
					</div>
				</>
			) : null}
			{problem ? (
				<p role="alert">
					{problem.startsWith("Reconnect GitHub") ? (
						<KumoLink
							href="/admin/connections?q=GitHub"
							target="_blank"
							rel="noreferrer"
						>
							Reconnect GitHub
						</KumoLink>
					) : (
						problem
					)}
				</p>
			) : null}
			{status.isError ? (
				<LoadError
					title="Could not load publishing status."
					error={status.error}
					retrying={status.isFetching}
					onRetry={() => void status.refetch()}
				/>
			) : null}
			{create.data && !problem && !status.isError ? (
				<p role="status">
					{live
						? "Published"
						: build?.status === "complete"
							? "Publishing…"
							: "Building documentation…"}
				</p>
			) : null}
			{live && siteUrl ? (
				<div className="flex flex-wrap items-center gap-2">
					<KumoLink href={siteUrl}>{siteUrl}</KumoLink>
					<ClipboardText
						size="sm"
						text={siteUrl}
						className="min-w-0 max-w-full"
					/>
				</div>
			) : null}
			<div className="flex justify-end gap-2">
				<Button
					type="button"
					variant="outline"
					disabled={create.isPending}
					onClick={() => {
						void queryClient.invalidateQueries(sitesQueryOptions());
						onClose();
					}}
				>
					{siteId ? "Close" : "Cancel"}
				</Button>
				{!create.data || problem ? (
					<Button
						type="submit"
						disabled={!repo || !folder.trim() || create.isPending}
					>
						{create.isPending ? "Starting…" : siteId ? "Try again" : "Create"}
					</Button>
				) : null}
			</div>
		</form>
	);
}
