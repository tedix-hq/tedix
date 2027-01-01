declare module "hot-formula-parser" {
	export interface FormulaCoordinate {
		label: string;
		row: { index: number; isAbsolute: boolean };
		column: { index: number; isAbsolute: boolean };
	}

	export interface FormulaParseResult {
		result: unknown;
		error: string | null;
	}

	export class Parser {
		/** The grammar and the hooks it calls while it reads an expression. */
		parser: {
			yy: {
				callFunction: (name: string, operands?: unknown[]) => unknown;
				invertNumber: (value: unknown) => unknown;
				toNumber: (value: unknown) => unknown;
				evaluateByOperator: (operator: string, operands?: unknown[]) => unknown;
			};
		};
		parse(expression: string): FormulaParseResult;
		setFunction(name: string, fn: (args: unknown[]) => unknown): void;
		on(
			event: "callFunction",
			listener: (
				name: string,
				args: unknown[],
				done: (value: unknown) => void,
			) => void,
		): void;
		setVariable(name: string, value: unknown): void;
		on(
			event: "callVariable",
			listener: (name: string, done: (value: unknown) => void) => void,
		): void;
		on(
			event: "callCellValue",
			listener: (
				coordinate: FormulaCoordinate,
				done: (value: unknown) => void,
			) => void,
		): void;
		on(
			event: "callRangeValue",
			listener: (
				start: FormulaCoordinate,
				end: FormulaCoordinate,
				done: (value: unknown[][]) => void,
			) => void,
		): void;
	}

	export const SUPPORTED_FORMULAS: readonly string[];
}
