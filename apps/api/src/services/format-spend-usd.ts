/** Dollar amount for spend-limit messages; sub-dollar values keep up to 4 decimals so $0.004 stays readable. */
export const formatSpendUsd = (value: number) =>
	`$${value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)}`;
