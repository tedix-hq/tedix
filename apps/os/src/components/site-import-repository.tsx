import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { PageSection, SectionTitle } from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { docsSiteWorkspaceQueryOptions } from "@/lib/query-options/sites";

/** Copies a public repository into a docs site so its files appear in the docs workspace. */
export function SiteImportRepository({ siteId }: { siteId: string }) {
	const queryClient = useQueryClient();
	const [repositoryUrl, setRepositoryUrl] = useState("");
	const [branch, setBranch] = useState("main");
	const importRepository = useMutation({
		mutationFn: () =>
			osApi.docs.importRepository({
				siteId,
				repositoryUrl: repositoryUrl.trim(),
				branch: branch.trim() || "main",
			}),
		onSuccess: () =>
			queryClient.invalidateQueries(docsSiteWorkspaceQueryOptions(siteId)),
	});
	let validUrl = false;
	try {
		validUrl = /^https?:$/.test(new URL(repositoryUrl.trim()).protocol);
	} catch {
		validUrl = false;
	}
	return (
		<PageSection>
			<SectionTitle>Import repository</SectionTitle>
			<Text role="body" tone="secondary">
				Copy the files of a public repository into this docs site.
			</Text>
			<form
				className="flex flex-wrap items-end gap-3"
				onSubmit={(event) => {
					event.preventDefault();
					if (validUrl) importRepository.mutate();
				}}
			>
				<Input
					aria-label="Repository URL"
					placeholder="https://github.com/owner/repo"
					value={repositoryUrl}
					onChange={(event) => setRepositoryUrl(event.target.value)}
				/>
				<Input
					aria-label="Branch"
					placeholder="main"
					value={branch}
					onChange={(event) => setBranch(event.target.value)}
				/>
				<Button
					type="submit"
					disabled={!validUrl || importRepository.isPending}
				>
					{importRepository.isPending ? "Importing…" : "Import repository"}
				</Button>
			</form>
			{importRepository.isPending ? (
				<Text role="body" tone="secondary" aria-live="polite">
					Importing {repositoryUrl.trim()} ({branch.trim() || "main"})…
				</Text>
			) : null}
			{importRepository.isError ? (
				<LoadError
					title="Import failed"
					error={importRepository.error}
					retrying={importRepository.isPending}
					onRetry={() => importRepository.mutate()}
				/>
			) : null}
			{importRepository.isSuccess ? (
				<Text role="body" aria-live="polite">
					{importRepository.data.imported
						? "Import finished. The files are now in the docs workspace."
						: "Nothing new to import; the docs workspace already matches the repository."}
				</Text>
			) : null}
		</PageSection>
	);
}
