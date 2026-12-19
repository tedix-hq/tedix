export type CardCopy = {
	title: string;
	body: string;
	recommendation: string;
	stakes?: string;
	context?: string;
	story?: string;
	whyMe?: string;
	actionLabels?: Record<string, string>;
	generatedAt?: string;
};
