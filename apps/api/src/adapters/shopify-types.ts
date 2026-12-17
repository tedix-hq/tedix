// =============================================================================
// SHOPIFY GRAPHQL TYPES
// =============================================================================

/**
 * Shopify MoneyV2 type
 */
export interface ShopifyMoneyV2 {
	amount: string;
	currencyCode: string;
}

/**
 * Shopify Image type
 */
interface ShopifyImage {
	url: string;
	altText?: string | null;
	width?: number;
	height?: number;
}

/**
 * Shopify Product Variant type
 */
interface ShopifyProductVariant {
	id: string;
	title: string;
	price: ShopifyMoneyV2;
	compareAtPrice?: ShopifyMoneyV2 | null;
	availableForSale: boolean;
	quantityAvailable?: number | null;
	sku?: string | null;
	image?: ShopifyImage | null;
	selectedOptions?: Array<{
		name: string;
		value: string;
	}>;
}

/**
 * Shopify Product type from GraphQL response
 */
export interface ShopifyProduct {
	id: string;
	title: string;
	description: string;
	descriptionHtml?: string;
	handle: string;
	vendor: string;
	productType: string;
	tags: string[];
	availableForSale: boolean;
	onlineStoreUrl?: string | null;
	createdAt: string;
	updatedAt: string;
	priceRange: {
		minVariantPrice: ShopifyMoneyV2;
		maxVariantPrice: ShopifyMoneyV2;
	};
	compareAtPriceRange?: {
		minVariantPrice: ShopifyMoneyV2;
		maxVariantPrice: ShopifyMoneyV2;
	} | null;
	images: {
		edges: Array<{
			node: ShopifyImage;
		}>;
	};
	variants?: {
		edges: Array<{
			node: ShopifyProductVariant;
		}>;
	};
	featuredImage?: ShopifyImage | null;
}

/**
 * Shopify GraphQL search response
 */
export interface ShopifySearchResponse {
	data: {
		products: {
			edges: Array<{
				node: ShopifyProduct;
				cursor: string;
			}>;
			pageInfo: {
				hasNextPage: boolean;
				hasPreviousPage: boolean;
				startCursor?: string | null;
				endCursor?: string | null;
			};
		};
	};
	errors?: Array<{
		message: string;
		locations?: Array<{ line: number; column: number }>;
		path?: string[];
	}>;
}

/**
 * Shopify GraphQL product by handle response
 */
export interface ShopifyProductByHandleResponse {
	data: {
		productByHandle: ShopifyProduct | null;
	};
	errors?: Array<{
		message: string;
	}>;
}

// =============================================================================
// GRAPHQL QUERIES
// =============================================================================

/**
 * Product search query with all necessary fields
 */
export const PRODUCT_SEARCH_QUERY = `
query searchProducts($query: String!, $first: Int!, $after: String, $sortKey: ProductSortKeys, $reverse: Boolean) {
  products(first: $first, after: $after, query: $query, sortKey: $sortKey, reverse: $reverse) {
    edges {
      node {
        id
        title
        description
        handle
        vendor
        productType
        tags
        availableForSale
        onlineStoreUrl
        createdAt
        updatedAt
        priceRange {
          minVariantPrice {
            amount
            currencyCode
          }
          maxVariantPrice {
            amount
            currencyCode
          }
        }
        compareAtPriceRange {
          minVariantPrice {
            amount
            currencyCode
          }
          maxVariantPrice {
            amount
            currencyCode
          }
        }
        images(first: 5) {
          edges {
            node {
              url
              altText
              width
              height
            }
          }
        }
        featuredImage {
          url
          altText
        }
        variants(first: 10) {
          edges {
            node {
              id
              title
              price {
                amount
                currencyCode
              }
              compareAtPrice {
                amount
                currencyCode
              }
              availableForSale
              quantityAvailable
              sku
              image {
                url
                altText
              }
              selectedOptions {
                name
                value
              }
            }
          }
        }
      }
      cursor
    }
    pageInfo {
      hasNextPage
      hasPreviousPage
      startCursor
      endCursor
    }
  }
}
`;

/**
 * Product by handle query (for getById)
 */
export const PRODUCT_BY_HANDLE_QUERY = `
query productByHandle($handle: String!) {
  productByHandle(handle: $handle) {
    id
    title
    description
    handle
    vendor
    productType
    tags
    availableForSale
    onlineStoreUrl
    createdAt
    updatedAt
    priceRange {
      minVariantPrice {
        amount
        currencyCode
      }
      maxVariantPrice {
        amount
        currencyCode
      }
    }
    compareAtPriceRange {
      minVariantPrice {
        amount
        currencyCode
      }
      maxVariantPrice {
        amount
        currencyCode
      }
    }
    images(first: 10) {
      edges {
        node {
          url
          altText
          width
          height
        }
      }
    }
    featuredImage {
      url
      altText
    }
    variants(first: 50) {
      edges {
        node {
          id
          title
          price {
            amount
            currencyCode
          }
          compareAtPrice {
            amount
            currencyCode
          }
          availableForSale
          quantityAvailable
          sku
          image {
            url
            altText
          }
          selectedOptions {
            name
            value
          }
        }
      }
    }
  }
}
`;
