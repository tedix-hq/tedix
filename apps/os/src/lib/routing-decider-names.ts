const DECIDER_NAMES: Record<string, string> = {
	Clef: "Tedix",
	Jev: "Second opinion",
};

export function routingDeciderName(decider: string): string {
	return DECIDER_NAMES[decider] ?? decider;
}

export function plainRoutingText(text: string): string {
	return text
		.replace(/\bClef\b/g, "Tedix")
		.replace(/\bJev\b/g, "Second opinion");
}
