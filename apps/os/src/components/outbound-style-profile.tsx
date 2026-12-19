import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { OS_COPY } from "@/shared/os-copy";

export function OutboundStyleProfile() {
	const client = useQueryClient();
	const query = useQuery(
		osQuery.workInteractions.outbound.profile.queryOptions({ input: {} }),
	);
	const accounts = useQuery(
		osQuery.workInteractions.outbound.accounts.queryOptions({ input: {} }),
	);
	const [picked, setAccount] = useState<string | null>(null);
	// One account needs no choice; several are never guessed between.
	const account =
		picked ?? (accounts.data?.length === 1 ? accounts.data[0]!.id : null);
	const learn = useMutation({
		mutationFn: (connectionInstanceId: string) =>
			osApi.workInteractions.outbound.importSentStyle({ connectionInstanceId }),
		onSuccess: () =>
			client.invalidateQueries({
				queryKey: osQuery.workInteractions.outbound.key({ type: "query" }),
			}),
	});
	return (
		<Card>
			<CardHeader>
				<CardTitle>{OS_COPY.outboundProfile.title}</CardTitle>
				<CardDescription>{OS_COPY.outboundProfile.description}</CardDescription>
			</CardHeader>
			<CardContent className="grid gap-3">
				{query.isError ? (
					<LoadError
						title="Style profile could not be loaded"
						error={query.error}
						onRetry={() => void query.refetch()}
						retrying={query.isFetching}
					/>
				) : query.isPending ? (
					<LoadingArea
						className="h-16"
						size="base"
						label={OS_COPY.outboundProfile.loading}
					/>
				) : (
					<>
						{query.data ? (
							<Text role="body">
								{OS_COPY.outboundProfile.decisions(query.data.decisionCount)}
							</Text>
						) : null}
						{query.data ? (
							<Text role="body">
								{OS_COPY.outboundProfile.approvals(query.data.approvalCount)}
							</Text>
						) : null}
						{query.data?.preferences.map((sentence) => (
							<Text key={sentence} role="body">
								{sentence}
							</Text>
						))}
						{query.data?.approvals.length ? (
							query.data.approvals.map((approval, index) => (
								<Collapsible key={approval.id}>
									<CollapsibleDefaultTrigger className="group/disclosure">
										{query.data.lessons[index]}
									</CollapsibleDefaultTrigger>
									<CollapsibleDefaultContent keepMounted>
										<Text as="p" role="body">
											{approval.after}
										</Text>
										{approval.before !== approval.after ? (
											<Text as="p" role="body" tone="secondary">
												Before: {approval.before}
											</Text>
										) : null}
									</CollapsibleDefaultContent>
								</Collapsible>
							))
						) : !query.data?.decisionCount ? (
							<Text role="body">{OS_COPY.outboundProfile.empty}</Text>
						) : null}
					</>
				)}
				<Text role="body" tone="secondary">
					{OS_COPY.outboundProfile.examples(query.data?.sentExamples ?? 0)}
				</Text>
				{query.data?.sentStyleHints.map((hint) => (
					<Text key={hint} role="body" tone="secondary">
						{hint}
					</Text>
				))}
				<Select value={account} onValueChange={setAccount}>
					<SelectTrigger aria-label="Gmail account for style examples">
						<SelectValue placeholder="Choose your Gmail account">
							{
								accounts.data?.find((connection) => connection.id === account)
									?.label
							}
						</SelectValue>
					</SelectTrigger>
					<SelectContent>
						{accounts.data?.map((connection) => (
							<SelectItem key={connection.id} value={connection.id}>
								{connection.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{accounts.isError ? (
					<LoadError
						title="Gmail accounts could not be loaded"
						error={accounts.error}
						onRetry={() => void accounts.refetch()}
						retrying={accounts.isFetching}
					/>
				) : null}
				{account ? (
					<Text role="body" tone="secondary">
						{
							OS_COPY.outboundProfile.readAccess[
								accounts.data?.find((connection) => connection.id === account)
									?.readAccess ?? "unknown"
							]
						}
					</Text>
				) : null}
				<Button
					variant="outline"
					disabled={!account || learn.isPending}
					onClick={() => learn.mutate(account!)}
				>
					{learn.isPending
						? OS_COPY.outboundProfile.learning
						: OS_COPY.outboundProfile.learn}
				</Button>
				{learn.isError ? (
					<Text role="body" tone="error">
						{errorMessage(learn.error)}
					</Text>
				) : null}
				<Link href="/account/connections">
					{OS_COPY.outboundProfile.connections}
				</Link>
			</CardContent>
		</Card>
	);
}
