export interface RetuneChange {
	field: string;
	reason: string;
}

export const percent = (rate: number) => `${Math.round(rate * 100)}%`;
