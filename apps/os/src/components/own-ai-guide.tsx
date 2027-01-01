import type { ReactNode } from "react";
import { Button } from "@/components/kumo/button";
import { Card } from "@/components/kumo/card";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { OWN_AI_ANCHOR } from "@/lib/out-of-credits-links";
import { TEDIX_DESKTOP_DOWNLOAD_URL } from "@/lib/public-links-config";
import { computer } from "@/lib/this-computer";

const linked = () => globalThis.location?.hash === `#${OWN_AI_ANCHOR}`;

/** Bring the guide into view for a link that names it. */
function showWhenLinked(element: HTMLElement | null) {
	if (linked()) element?.scrollIntoView({ block: "start" });
}

function Way({
	title,
	facts,
	children,
}: {
	title: string;
	facts: readonly (readonly [term: string, text: string])[];
	children: ReactNode;
}) {
	return (
		<Card className="grid content-start gap-3 p-4">
			<Text as="h3" role="body" weight="medium">
				{title}
			</Text>
			<dl className="grid gap-2">
				{facts.map(([term, text]) => (
					<div key={term}>
						<dt className="type-tedix-caption text-kumo-subtle">{term}</dt>
						<dd className="m-0">
							<Text as="span">{text}</Text>
						</dd>
					</div>
				))}
			</dl>
			<div>{children}</div>
		</Card>
	);
}

/** The three ways to use AI without Tedix credits: who each suits and who pays. */
export function OwnAiGuide({
	open,
	canAddKey,
	onAddKey,
}: {
	/** Shown open while the organization has nothing of its own. */
	open: boolean;
	canAddKey: boolean;
	onAddKey: () => void;
}) {
	return (
		<section
			id={OWN_AI_ANCHOR}
			ref={showWhenLinked}
			aria-label="Use your own AI"
			className="scroll-mt-4"
		>
			<Collapsible defaultOpen={open || linked()}>
				<CollapsibleDefaultTrigger>
					Three ways to use your own AI
				</CollapsibleDefaultTrigger>
				<CollapsibleDefaultContent>
					<div className="mt-2 grid gap-3 @container">
						<Text tone="secondary">
							None of them uses Tedix credits. If yours stops working, the chat
							says so and waits for you, unless an owner turned on falling back
							to Tedix credits below.
						</Text>
						<div className="grid gap-3 @2xl:grid-cols-3">
							<Way
								title="Your Claude or ChatGPT plan"
								facts={[
									["Good for", "Your own chats, if you already pay for a plan"],
									["Who pays", "You, with the plan you have"],
									[
										"You need",
										"Tedix open on your computer, with Claude Code or Codex connected",
									],
									[
										"Not for",
										"Tedis, schedules, or chats that use connected apps",
									],
								]}
							>
								<Text as="p" tone="secondary">
									Then pick it in a chat: click the model name under the message
									box.{" "}
									<Link href={TEDIX_DESKTOP_DOWNLOAD_URL} variant="prose">
										Get the Tedix app
									</Link>
								</Text>
							</Way>
							<Way
								title="An API key"
								facts={[
									["Good for", "The whole team, including tedis and schedules"],
									[
										"Who pays",
										"Your organization, billed by the provider for what you use",
									],
									[
										"You need",
										"A key from a provider such as Anthropic, OpenAI or Google. A Claude or ChatGPT plan does not include one.",
									],
								]}
							>
								{canAddKey ? (
									<Button size="sm" variant="outline" onClick={onAddKey}>
										Add a key
									</Button>
								) : (
									<Text as="p" tone="secondary">
										An organization owner or admin adds the key.{" "}
										<Link href="/team?tab=members&role=owner" variant="prose">
											See who can help
										</Link>
									</Text>
								)}
							</Way>
							<Way
								title={`A model on your ${computer}`}
								facts={[
									["Good for", "Your own chats that should stay private"],
									["Who pays", "Nobody. Replies are slower and simpler."],
									[
										"You need",
										"Tedix open on your computer, with LM Studio or Ollama running a model",
									],
									["Not for", "Tedis, schedules, pictures or connected apps"],
								]}
							>
								<Text as="p" tone="secondary">
									Its models then show up by themselves when you click the model
									name under the message box.
								</Text>
							</Way>
						</div>
					</div>
				</CollapsibleDefaultContent>
			</Collapsible>
		</section>
	);
}
