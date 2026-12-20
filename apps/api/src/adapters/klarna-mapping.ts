import type { LayoutItemSchemaType as LayoutItem } from "@tedix/api-contract/schemas/layout";
import { omitUndefined } from "../lib/json";

const KLARNA_IMAGE_CDN = "https://owp.klarna.com/product";

export interface KlarnaMcpProduct {
	id: string;
	name: string;
	url: string;
	description?: string;
	category?: { id?: string; name?: string; url?: string } | string;
	brand?: { id?: string; name?: string } | string | null;
	rating?: {
		averageRating?: string;
		average?: string;
		count?: number;
		numberOfRatings?: number;
	} | null;
	lowestPrice?: { amount: string; currency: string } | null;
	priceDrop?: {
		oldPrice: { amount: string; currency: string };
		percent: string;
	} | null;
	image?: { id?: string; url: string } | null;
	rank?: { rank: number; trend: string } | null;
	ribbon?: {
		type: string;
		value: string | null;
		description: string | null;
	} | null;
	installment?: {
		price: { amount: string; currency: string };
		termLength: number;
		interval: string;
		frequency: number;
	} | null;
	cheapestOffer?: {
		price: { amount: string; currency: string };
		merchant: { id?: string; name?: string; image?: string | null };
		pricePerUnit?: string | null;
	} | null;
	outOfStock?: boolean;
	previewMerchants?: {
		count: number;
		merchants: Array<{ name: string; logo?: string }>;
	} | null;
	offers?: Array<{
		id: string;
		merchantName: string;
		price: { currency: string; amount: string };
		shipping?: { amount: string; isFree: boolean };
		url: string;
		stockStatus?: string;
	}>;
}

function n2u<T>(value: T | null | undefined): T | undefined {
	return value === null ? undefined : value;
}

function parseAmount(val: string | undefined | null): number | undefined {
	if (!val) return undefined;
	const num = Number.parseFloat(val.replace(/[,\s]/g, ""));
	return Number.isNaN(num) ? undefined : num;
}

export function toLayoutItem(
	product: KlarnaMcpProduct,
	market?: string,
): LayoutItem {
	const priceAmount = parseAmount(n2u(product.lowestPrice)?.amount);
	const currency = n2u(product.lowestPrice)?.currency ?? "EUR";

	let savings: LayoutItem["savings"];
	const drop = n2u(product.priceDrop);
	if (drop && priceAmount !== undefined) {
		const oldPrice = parseAmount(drop.oldPrice.amount);
		const pct = Number.parseFloat(drop.percent);
		if (oldPrice && !Number.isNaN(pct) && pct >= 5) {
			savings = {
				amount: oldPrice - priceAmount,
				percentage: Math.round(pct),
				originalPrice: oldPrice,
			};
		}
	}

	const ratingObj = n2u(product.rating);
	const ratingValue = parseAmount(
		ratingObj?.averageRating ?? ratingObj?.average,
	);

	const imageObj = n2u(product.image);
	const imageId = imageObj?.id;
	const imageUrl = imageObj?.url;
	const image = imageId
		? `${KLARNA_IMAGE_CDN}/${imageId}/image.jpg`
		: imageUrl && !imageUrl.startsWith("data:")
			? imageUrl
			: undefined;

	const ribbon = n2u(product.ribbon);
	const ribbonText = ribbon?.description ?? ribbon?.value;
	const badge: LayoutItem["badge"] | undefined =
		ribbon && ribbonText && ribbon.type !== "NONE"
			? { text: ribbonText, variant: "secondary" }
			: undefined;

	const categoryName =
		typeof product.category === "string"
			? product.category
			: n2u(product.category)?.name;
	const brand =
		typeof product.brand === "string"
			? product.brand
			: n2u(product.brand)?.name || undefined;

	const transformedOffers = product.offers
		?.map((offer) => ({
			merchantName: offer.merchantName,
			price: parseAmount(offer.price.amount) ?? 0,
			currency: offer.price.currency,
			url: offer.url,
			shippingCost: offer.shipping
				? parseAmount(offer.shipping.amount)
				: undefined,
			stockStatus:
				offer.stockStatus === "IN_STOCK"
					? ("in_stock" as const)
					: ("out_of_stock" as const),
			verified: true,
		}))
		.sort((a, b) => a.price - b.price);

	const features: Array<{ label: string; value: string }> = [];
	if (brand) features.push({ label: "Brand", value: brand });
	if (categoryName) features.push({ label: "Category", value: categoryName });
	const inst = n2u(product.installment);
	if (inst) {
		features.push({
			label: "Installment",
			value: `${inst.price.amount} ${inst.price.currency}/mo x${inst.termLength}`,
		});
	}

	const cheapest = n2u(product.cheapestOffer);
	const firstMerchant = n2u(product.previewMerchants)?.merchants?.[0];
	const bestOffer = transformedOffers?.[0];
	const sellerName =
		cheapest?.merchant?.name ||
		bestOffer?.merchantName ||
		firstMerchant?.name ||
		"Klarna";

	return {
		id: product.id,
		title: product.name,
		subtitle: [brand, categoryName].filter(Boolean).join(" | ") || undefined,
		description: n2u(product.description),
		image,
		url: product.url,
		price:
			priceAmount !== undefined
				? {
						amount: priceAmount,
						currency,
						original: savings?.originalPrice,
					}
				: undefined,
		rating:
			ratingValue !== undefined
				? {
						value: ratingValue,
						max: 5,
						count:
							n2u(product.rating)?.count ??
							n2u(product.rating)?.numberOfRatings,
					}
				: undefined,
		badge,
		seller: { name: sellerName },
		features: features.length > 0 ? features : undefined,
		actions: [
			{
				label:
					sellerName !== "Klarna" ? `Buy from ${sellerName}` : "View on Klarna",
				action: product.url,
				primary: true,
				icon: "external-link",
			},
		],
		offers: transformedOffers,
		shipping:
			bestOffer?.shippingCost !== undefined
				? {
						cost: bestOffer.shippingCost,
						free: bestOffer.shippingCost === 0,
						currency,
					}
				: undefined,
		stock: product.outOfStock
			? { status: "out_of_stock" }
			: { status: "in_stock" },
		savings,
		offerCount: product.offers?.length ?? n2u(product.previewMerchants)?.count,
		metadata: omitUndefined({
			source: "klarna",
			market,
			brand,
			category: categoryName,
			rank: n2u(product.rank)?.rank,
			rankTrend: n2u(product.rank)?.trend,
			ribbonType: ribbon?.type,
			cheapestMerchant: cheapest?.merchant?.name || undefined,
			merchantCount: n2u(product.previewMerchants)?.count,
		}),
	};
}
