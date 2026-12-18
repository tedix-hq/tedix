export const PARQUET_MAGIC = new Uint8Array([0x50, 0x41, 0x52, 0x31]); // "PAR1"

export type ParquetColumnType = "string" | "int64" | "double" | "boolean";

export interface ParquetColumnSpec {
	name: string;
	type: ParquetColumnType;
}

// Parquet Thrift enum values
export const PARQUET_TYPE = {
	BOOLEAN: 0,
	INT64: 2,
	DOUBLE: 5,
	BYTE_ARRAY: 6,
} as const;

export const CODEC_UNCOMPRESSED = 0;
export const PAGE_TYPE_DATA = 0;

export function parquetPhysicalType(type: ParquetColumnType): number {
	switch (type) {
		case "boolean":
			return PARQUET_TYPE.BOOLEAN;
		case "int64":
			return PARQUET_TYPE.INT64;
		case "double":
			return PARQUET_TYPE.DOUBLE;
		case "string":
			return PARQUET_TYPE.BYTE_ARRAY;
	}
}

export function columnTypeFromParquet(physicalType: number): ParquetColumnType {
	switch (physicalType) {
		case PARQUET_TYPE.BOOLEAN:
			return "boolean";
		case PARQUET_TYPE.INT64:
			return "int64";
		case PARQUET_TYPE.DOUBLE:
			return "double";
		case PARQUET_TYPE.BYTE_ARRAY:
			return "string";
		default:
			throw new Error(`Unsupported Parquet physical type: ${physicalType}`);
	}
}
