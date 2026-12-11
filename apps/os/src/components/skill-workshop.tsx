import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQueryKeys } from "@/lib/os-query-options";
import { useCanManageTedis } from "@/lib/tedi-permissions";

export function SkillWorkshop({ tediId }: { tediId: string }) {
	const canManage = useCanManageTedis();
	const queryClient = useQueryClient();
	const mining = useMutation({
		mutationFn: () => osApi.skills.mineCandidates({ tediId }),
		onSettled: () => {
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
		},
	});

	if (!canManage) return null;

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Skill Workshop</SectionTitle>
				</SectionHeading>
				<Button
					variant="secondary"
					disabled={mining.isPending}
					onClick={() => mining.mutate()}
				>
					{mining.isPending ? "Finding routines…" : "Find routines"}
				</Button>
			</SectionHeader>

			{mining.isError ? (
				<Alert variant="destructive">
					<AlertTitle>Could not search for routines. Try again.</AlertTitle>
				</Alert>
			) : null}

			<div aria-live="polite">
				{mining.data ? (
					<Text role="body">
						{mining.data.proposed.length > 0
							? "New draft proposals"
							: "No new draft proposals found."}
					</Text>
				) : null}
			</div>
			{mining.data && mining.data.proposed.length > 0 ? (
				<Collection aria-label="New draft proposals">
					{mining.data.proposed.map((draft) => (
						<li key={draft.id}>
							<Link
								variant="collection"
								href={`/skills/${draft.id}`}
								className="w-full px-4 py-2"
							>
								{draft.title}
							</Link>
						</li>
					))}
				</Collection>
			) : null}
		</PageSection>
	);
}
