import { useStore } from "@tanstack/react-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { CmsTemplateSlug } from "@tedix/api-contract/schemas/cms-template";
import { useState } from "react";
import * as z from "zod";
import { FormInput } from "@/components/forms/form-input";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Label } from "@/components/kumo/label";
import { SectionTitle } from "@/components/kumo/page";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Surface } from "@/components/kumo/surface";
import { toast } from "@/components/kumo/toast";
import { GitHubDocsForm } from "@/components/site-github-docs-form";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	sitesQueryOptions,
	sitesReconciliationQueryOptions,
} from "@/lib/query-options/sites";

export function SiteCreatePanel({
	open,
	onClose,
	cmsSiteQuota,
}: {
	open: boolean;
	onClose: () => void;
	cmsSiteQuota: { used: number; limit: number } | undefined;
}) {
	const queryClient = useQueryClient();
	const [newSiteTemplate, setNewSiteTemplate] =
		useState<CmsTemplateSlug>("marketing");
	const [siteType, setSiteType] = useState<"website" | "docs">("website");
	const cmsSiteLimitReached =
		cmsSiteQuota !== undefined &&
		cmsSiteQuota.limit !== -1 &&
		cmsSiteQuota.used >= cmsSiteQuota.limit;
	const createCmsSite = useMutation({
		mutationFn: (input: {
			name: string;
			slug: string;
			templateSlug: CmsTemplateSlug;
		}) => osApi.sites.createCms(input),
		onSuccess: (result) => {
			createSiteForm.reset();
			onClose();
			void queryClient.invalidateQueries(sitesQueryOptions());
			void queryClient.invalidateQueries(sitesReconciliationQueryOptions());
			toast.success(
				result.readyForAuthoring
					? `${result.slug} is ready to edit.`
					: `${result.slug} was created. Deploy its theme before adding content.`,
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not create the site.")),
	});
	const createSiteForm = useZodForm({
		schema: z.object({
			name: z.string().trim().min(1, "Name is required.").max(100),
			slug: z
				.string()
				.trim()
				.min(1, "Enter a short name for the site.")
				.max(63)
				.regex(
					/^[a-z0-9]+(-[a-z0-9]+)*$/,
					"Use lowercase letters, numbers, and single hyphens.",
				),
		}),
		defaultValues: { name: "", slug: "" },
		onSubmit: ({ value }) => {
			createCmsSite.mutate({ ...value, templateSlug: newSiteTemplate });
		},
	});
	const createSiteValues = useStore(
		createSiteForm.store,
		(state) => state.values,
	);

	// Keep the website draft when the panel is closed or switches to docs.
	if (!open) return null;

	return (
		<Surface
			id="create-cms-site"
			tier="panel"
			className="@container grid w-full max-w-3xl min-w-0 gap-4 p-4 sm:p-5"
		>
			<SectionTitle>New site</SectionTitle>
			<SegmentedControl
				ariaLabel="Site type"
				value={siteType}
				onValueChange={setSiteType}
				options={[
					{ value: "website", label: "Website" },
					{ value: "docs", label: "Documentation" },
				]}
			/>
			{siteType === "docs" ? (
				<GitHubDocsForm onClose={onClose} />
			) : (
				<form
					className="grid items-start gap-4 @min-[34rem]:grid-cols-3"
					onSubmit={(event) => {
						event.preventDefault();
						void createSiteForm.handleSubmit();
					}}
				>
					<p className="col-span-full type-tedix-body text-kumo-subtle">
						Choose a name and a starter template for your site. You’ll need a
						theme before you can publish.
					</p>
					<FormField form={createSiteForm} name="name" label="Name">
						{(field, meta) => (
							<FormInput field={field} {...meta} maxLength={100} required />
						)}
					</FormField>
					<FormField form={createSiteForm} name="slug" label="Short name">
						{(field, meta) => (
							<FormInput
								field={field}
								{...meta}
								maxLength={63}
								placeholder="my-site"
								required
								pattern="[a-z0-9]+(-[a-z0-9]+)*"
							/>
						)}
					</FormField>
					<div className="grid gap-2">
						<Label htmlFor="new-cms-template">Starter template</Label>
						<Select
							value={newSiteTemplate}
							items={{
								starter: "Starter",
								blog: "Blog",
								portfolio: "Portfolio",
								marketing: "Marketing",
								tedix: "Tedix",
							}}
							onValueChange={(value) =>
								setNewSiteTemplate(value as CmsTemplateSlug)
							}
						>
							<SelectTrigger id="new-cms-template">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="starter">Starter</SelectItem>
								<SelectItem value="blog">Blog</SelectItem>
								<SelectItem value="portfolio">Portfolio</SelectItem>
								<SelectItem value="marketing">Marketing</SelectItem>
								<SelectItem value="tedix">Tedix</SelectItem>
							</SelectContent>
						</Select>
					</div>
					<div className="col-span-full flex flex-wrap justify-end gap-2">
						<Button type="button" variant="outline" onClick={onClose}>
							Cancel
						</Button>
						<Button
							type="submit"
							disabled={
								createCmsSite.isPending ||
								cmsSiteLimitReached ||
								!createSiteValues.name.trim() ||
								!createSiteValues.slug.trim()
							}
						>
							{createCmsSite.isPending ? "Creating…" : "New site"}
						</Button>
					</div>
				</form>
			)}
		</Surface>
	);
}
