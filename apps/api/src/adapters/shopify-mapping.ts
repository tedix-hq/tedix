import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { omitUndefined } from "../lib/json";
import type { SearchOptions } from "./base";
import type { ShopifyMoneyV2, ShopifyProduct } from "./shopify-types";

/**
 * Parse Shopify MoneyV2 to number
 */
function parseShopifyPrice(
	money: ShopifyMoneyV2 | undefined | null,
): number | undefined {
	if (!money?.amount) return undefined;
	const amount = Number.parseFloat(money.amount);
	return Number.isNaN(amount) ? undefined : amount;
}

/**
 * Extract numeric ID from Shopify global ID
 * e.g., "gid://shopify/Product/1234567890" -> "1234567890"
 */
function extractShopifyId(gid: string): string {
	const match = gid.match(/\/(\d+)$/);
	return match?.[1] ?? gid;
}

/**
 * Build product URL from store domain and handle
 */
function buildProductUrl(storeDomain: string, handle: string): string {
	const domain = storeDomain.replace(/^https?:\/\//, "").replace(/\/$/, "");
	return `https://${domain}/products/${encodeURIComponent(handle)}`;
}

/**
 * Add the variant query parameter, keeping any query the product URL already has
 */
function buildVariantUrl(productUrl: string, variantId: string): string {
	try {
		const url = new URL(productUrl);
		url.searchParams.set("variant", variantId);
		return url.toString();
	} catch {
		const separator = productUrl.includes("?") ? "&" : "?";
		return `${productUrl}${separator}variant=${encodeURIComponent(variantId)}`;
	}
}

/**
 * Map sort option to Shopify ProductSortKeys
 */
export function mapSortToShopify(sort?: SearchOptions["sort"]): {
	sortKey: string | undefined;
	reverse: boolean;
} {
	switch (sort) {
		case "price_asc":
			return { sortKey: "PRICE", reverse: false };
		case "price_desc":
			return { sortKey: "PRICE", reverse: true };
		case "popularity":
			return { sortKey: "BEST_SELLING", reverse: false };
		case "newest":
			return { sortKey: "CREATED_AT", reverse: true };
		case "rating":
			// Shopify doesn't have native rating sort, use relevance
			return { sortKey: "RELEVANCE", reverse: false };
		case "relevance":
		default:
			return { sortKey: "RELEVANCE", reverse: false };
	}
}

/**
 * Transform Shopify product to LayoutItem
 */
export function toLayoutItem(
	product: ShopifyProduct,
	storeDomain: string,
	includeVariants?: boolean,
): LayoutItem {
	const minPrice = parseShopifyPrice(product.priceRange.minVariantPrice);
	const maxPrice = parseShopifyPrice(product.priceRange.maxVariantPrice);
	const compareAtMin = parseShopifyPrice(
		product.compareAtPriceRange?.minVariantPrice,
	);
	const currency = product.priceRange.minVariantPrice.currencyCode;

	// Get images
	const images = product.images.edges.map((edge) => edge.node.url);
	const featuredImage = product.featuredImage?.url || images[0];

	// Calculate savings if compare-at price exists
	let savings: LayoutItem["savings"] | undefined;
	if (
		compareAtMin !== undefined &&
		minPrice !== undefined &&
		compareAtMin > minPrice
	) {
		const amount = compareAtMin - minPrice;
		const percentage = Math.round((amount / compareAtMin) * 100);
		if (percentage >= 5) {
			savings = { amount, percentage, originalPrice: compareAtMin };
		}
	}

	// Get variants for offers (if enabled)
	const variants = product.variants?.edges.map((edge) => edge.node) || [];
	const availableVariants = variants.filter((v) => v.availableForSale);

	// Build features from variant options (first variant)
	const features: LayoutItem["features"] = [];
	const firstVariant = variants[0];
	if (firstVariant?.selectedOptions) {
		for (const opt of firstVariant.selectedOptions) {
			if (opt.name.toLowerCase() !== "title" && opt.value !== "Default Title") {
				features.push({
					label: opt.name,
					value: opt.value,
				});
			}
		}
	}

	// Add product type as feature if exists
	if (product.productType) {
		features.push({ label: "Type", value: product.productType });
	}

	// Determine stock status
	let stockStatus: LayoutItem["stock"];
	if (!product.availableForSale) {
		stockStatus = { status: "out_of_stock" };
	} else if (
		availableVariants.length < variants.length &&
		variants.length > 0
	) {
		stockStatus = { status: "limited" };
	} else {
		stockStatus = { status: "in_stock" };
	}

	// Build subtitle from vendor and product type
	const subtitleParts: string[] = [];
	if (
		product.vendor &&
		product.vendor !== "Unknown" &&
		product.vendor !== product.title
	) {
		subtitleParts.push(product.vendor);
	}
	if (product.productType) {
		subtitleParts.push(product.productType);
	}

	// Product URL - prefer onlineStoreUrl, fallback to constructed URL
	const productUrl =
		product.onlineStoreUrl || buildProductUrl(storeDomain, product.handle);

	const layoutItem: LayoutItem = {
		id: extractShopifyId(product.id),
		title: product.title,
		subtitle: subtitleParts.length > 0 ? subtitleParts.join(" | ") : undefined,
		description: product.description || undefined,
		image: featuredImage,
		images: images.length > 1 ? images : undefined,
		url: productUrl,

		price:
			minPrice !== undefined
				? {
						amount: minPrice,
						currency,
						original: savings?.originalPrice,
						formatted: undefined, // Let the widget format it
					}
				: undefined,

		badge: !product.availableForSale
			? { text: "Out of Stock", variant: "destructive" }
			: savings && savings.percentage >= 10
				? { text: `${savings.percentage}% off`, variant: "success" }
				: variants.length > 1
					? { text: `${variants.length} options`, variant: "secondary" }
					: undefined,

		seller: product.vendor
			? {
					name: product.vendor,
				}
			: undefined,

		features: features.length > 0 ? features.slice(0, 5) : undefined,

		actions: [
			{
				label: "View Product",
				action: productUrl,
				primary: true,
				icon: "external-link",
			},
		],

		stock: stockStatus,
		savings,

		// Include variants as offers if enabled and multiple variants exist
		offers:
			includeVariants && availableVariants.length > 1
				? availableVariants.slice(0, 5).map((variant) => ({
						merchantId: extractShopifyId(variant.id),
						merchantName:
							variant.title !== "Default Title" ? variant.title : product.title,
						price: parseShopifyPrice(variant.price) ?? minPrice ?? 0,
						currency: variant.price.currencyCode,
						stockStatus: variant.availableForSale
							? ("in_stock" as const)
							: ("out_of_stock" as const),
						url: buildVariantUrl(productUrl, extractShopifyId(variant.id)),
					}))
				: undefined,

		offerCount:
			availableVariants.length > 1 ? availableVariants.length : undefined,

		metadata: omitUndefined({
			source: "shopify",
			handle: product.handle,
			vendor: product.vendor,
			productType: product.productType,
			tags: product.tags,
			shopifyId: product.id,
			hasMultipleVariants: variants.length > 1,
			priceRange:
				minPrice !== undefined &&
				maxPrice !== undefined &&
				minPrice !== maxPrice
					? {
							min: minPrice,
							max: maxPrice,
						}
					: undefined,
			createdAt: product.createdAt,
			updatedAt: product.updatedAt,
		}),
	};

	return layoutItem;
}
