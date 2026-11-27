// Tenant-scoped route dispatcher
// All routes under /s/{slug}/ or subdomain are handled here

import { isStoreOwnerAuthorized, handleStoreLogout, handleAdminLogin } from "./routes/admin/auth";
import { handleAdminCrawl } from "./routes/admin/crawl";
import { handleAdminRequirements } from "./routes/admin/requirements";
import { handleAdminOrderStats } from "./routes/admin/order-stats";
import {
  handleMergeCandidates,
  handleOrderMerge,
  handleOrderUnmerge,
} from "./routes/admin/order-merge";
import {
  handlePublicProductBrands,
  handlePublicProductCategories,
  handlePublicProductDetail,
  handlePublicProductRecommendations,
  handlePublicProducts,
} from "./routes/public/products";
import {
  handlePublicRequirementDetail,
  handlePublicRequirementHistory,
  handlePublicRequirements,
} from "./routes/public/requirements";
import {
  handlePublicRemittanceInfo,
  handlePublicRemittanceReport,
} from "./routes/public/remittance";
import { handleAdminPricing, handlePublicPricing, getPricingConfig } from "./routes/pricing";
import {
  handleAdminProducts,
  handleAdminProductToggle,
  handleAdminProductUpdate,
  handleAdminProductDelete,
  handleAdminProductImageDelete,
} from "./routes/admin/products";
import { handleAdminChangePassword } from "./routes/admin/password";
import { handleAdminCategories } from "./routes/admin/categories";
import { handleAdminRecognize } from "./routes/admin/recognize";
import { handleAdminImageEdit } from "./routes/admin/image-edit";
import {
  handleSellerModerationList,
  handleSellerModerationRespond,
  handleSellerModerationSelfRemove,
} from "./routes/admin/moderation";
import { handleMarketing, handleMarketingUsage } from "./routes/admin/marketing";
import { handleAdminGeminiSettings, handleAdminAiModel } from "./routes/admin/settings";
import {
  handleAdminClearSyncProducts,
  handleAdminClearManualProducts,
} from "./routes/admin/clear-products";
import {
  handleStoreInfo,
  handleStoreNameUpdate,
  handleStoreSlugUpdate,
  handleDisplaySettings,
  handlePublicCheckoutSettings,
  handleCheckoutSocialUpload,
  handleCheckoutSocialDelete,
  handleRemittanceSettings,
  handlePopupAds,
  handlePopupAdUpload,
  handlePopupAdDelete,
  handleTemplate,
  handleBannerSettings,
  handleBannerUpload,
  handleBannerDelete,
  handleBannerGenerate,
  COUNTRY_CONFIG,
} from "./routes/admin/store-info";
import { parseStoredProductPayload } from "./jobs/product-records";
import { buildVisibleProductLimitClause, getPlanProductLimit } from "./shared/product-limits.js";
import { formatThousands, setElementHtmlById, setElementTextById } from "./shared/html-fill.js";
import { calcRetailTwd } from "./shared/retail-price.js";
import { isIndexableProduct, isSensitiveProduct } from "./shared/site-policy.js";
import type { RequestContext } from "./context";

type CrawlEnv = {
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN: string;
  CRAWL_LIST_PAGES?: string;
  CRAWL_MAX_PAGES?: string;
  CRAWL_TIMEOUT_MS?: string;
};

type AssetsBinding = {
  fetch: (request: Request) => Promise<Response>;
};

function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function imageProxyHeaders(contentType = "image/webp"): Headers {
  return new Headers({
    "content-type": contentType,
    "cache-control": "public, max-age=31536000, immutable",
    "X-Robots-Tag": "noindex, nofollow",
  });
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Serialise an object to JSON safe for embedding inside <script> tags.
 * Replaces "<" with < so "</script>" can never appear in the output.
 */
function buildJsonLd(obj: unknown): string {
  return JSON.stringify(obj).replace(/</g, "\\u003c");
}

/**
 * Serialise an arbitrary value to a complete JS string literal that is safe to
 * embed inside an inline <script>: JSON.stringify quotes/escapes it, and "<" is
 * neutralised so a "</script>" inside the value can't terminate the tag.
 */
function jsStringLiteral(value: string): string {
  return JSON.stringify(String(value)).replace(/</g, "\\u003c");
}

/**
 * Neutralise "</script>" breakouts in an already-serialised JSON string before
 * it is embedded as a raw JS value inside an inline <script>. In valid JSON "<"
 * only appears inside string values, where < is an equivalent escape.
 */
function safeInlineJson(json: string): string {
  return json.replace(/</g, "\\u003c");
}

// Serve tenant HTML pages with __API_BASE and __STORE_SLUG injection
async function serveTenantHtml(
  request: Request,
  ctx: RequestContext,
  filename: string,
  assets: AssetsBinding
): Promise<Response> {
  const assetUrl = new URL(`/${filename}`, request.url);
  const assetReq = new Request(assetUrl.toString(), {
    method: "GET",
    headers: request.headers,
  });

  const resp = await assets.fetch(assetReq);
  if (!resp.ok) return resp;

  let html = await resp.text();

  // Fetch store info for context injection
  const storeRow = await ctx.db
    .prepare("SELECT destination_country, name, description, template FROM stores WHERE id = ?")
    .bind(ctx.storeId)
    .first<{ destination_country: string; name: string; description: string; template: string }>();
  const country = storeRow?.destination_country || "tw";
  const storeName = storeRow?.name || "vovosnap";
  const storeDesc = storeRow?.description || "";
  const template = storeRow?.template || "default";
  const countryConf = COUNTRY_CONFIG[country] || COUNTRY_CONFIG["tw"];
  const canonicalUrl = new URL(request.url);
  canonicalUrl.search = "";
  canonicalUrl.hash = "";
  // Normalise the canonical to match the URLs published in the sitemap so each
  // tenant page declares a single, self-consistent canonical instead of many
  // variants collapsing onto a shared one.
  if (filename === "store.html") {
    // Store root is listed as `${baseUrl}/`; both `/` and `/index.html` land here.
    canonicalUrl.pathname = `${ctx.basePath}/`;
  } else if (filename === "product.html") {
    // Products are listed as `${baseUrl}/product?code=…`. Without the code every
    // product would share one canonical and fail to index; also drop the optional
    // `.html` so `/product` and `/product.html` don't compete as duplicates.
    const code = new URL(request.url).searchParams.get("code") || "";
    canonicalUrl.pathname = `${ctx.basePath}/product`;
    if (code) canonicalUrl.searchParams.set("code", code);
  }
  if (ctx.storePlan === "proplus" && (filename === "store.html" || filename === "product.html")) {
    canonicalUrl.protocol = "https:";
    canonicalUrl.hostname = `${ctx.storeSubdomain || ctx.storeSlug}.${ctx.mainDomain}`;
    canonicalUrl.port = "";
    canonicalUrl.pathname = filename === "store.html" ? "/" : "/product";
  }
  const canonicalTag = `<link rel="canonical" href="${escapeHtmlAttr(canonicalUrl.toString())}" />`;
  const noIndexPages = new Set(["request.html", "success.html", "order-history.html", "admin.html", "admin-login.html", "pay.html", "pay-result.html"]);
  let indexable = false;
  let pageStatus = 200;

  // Replace page title: "原標題" → "商店名稱" or "原標題 — 商店名稱"
  html = html.replace(/<title>([^<]*)<\/title>/, (_, orig) => {
    const trimmed = orig.trim();
    const nameEsc = escapeHtmlAttr(storeName);
    // If original title is generic/default, just use store name
    if (!trimmed || trimmed === "vovosnap 商品列表") return `<title>${nameEsc}</title>`;
    return `<title>${nameEsc} — ${trimmed}</title>`;
  });

  // Read all presentation settings in one round trip.
  const settingsResult = await ctx.db.prepare(
    "SELECT key, value FROM app_settings WHERE (store_id = ? AND key IN ('display_settings','tutorial_state','banner_settings')) OR (store_id = 0 AND key = 'tutorial_avatar')"
  ).bind(ctx.storeId).all<{ key: string; value: string }>();
  const settings = new Map((settingsResult.results || []).map(row => [row.key, row.value]));
  const displaySettings = settings.get("display_settings") || '{"viewMode":"2card","promoEnabled":true}';
  const tutorialState = settings.get("tutorial_state") || "null";
  const tutorialAvatar = settings.get("tutorial_avatar") || "";
  const bannerSettings = settings.get("banner_settings") || '{"enabled":false,"images":[]}';

  // Inject store context before </head>
  const inject = `<script>
window.__API_BASE=${jsStringLiteral(ctx.basePath)};
window.__STORE_SLUG=${jsStringLiteral(ctx.storeSlug)};
window.__STORE_PLAN=${jsStringLiteral(ctx.storePlan)};
window.__MAX_IMAGES=${{ free: 4, plus: 6, pro: 8, proplus: 8 }[ctx.storePlan] || 3};
window.__STORE_NAME=${jsStringLiteral(storeName)};
window.__STORE_DESC=${jsStringLiteral(storeDesc)};
window.__STORE_COUNTRY=${jsStringLiteral(country)};
window.__MAIN_DOMAIN=${jsStringLiteral(ctx.mainDomain)};
window.__COUNTRY_CONFIG=${safeInlineJson(JSON.stringify(countryConf))};
window.__DISPLAY_SETTINGS=${safeInlineJson(displaySettings)};
window.__TUTORIAL_STATE=${safeInlineJson(tutorialState)};
window.__TUTORIAL_AVATAR=${jsStringLiteral(tutorialAvatar)};
window.__BANNER_SETTINGS=${safeInlineJson(bannerSettings)};
window.apiFetch=function(p,o){return fetch((window.__API_BASE||"")+p,o)};
</script>`;
  html = html.replace("</head>", () => inject + "\n</head>");

  // Inject template data attribute on <body>
  if (template && template !== "default") {
    html = html.replace("<body>", `<body data-template="${escapeHtmlAttr(template)}">`);
  }

  // Inject OG meta tags for storefront pages
  if (filename === "store.html") {
    // Parse banner and display settings for OG tags
    let bannerData: { enabled?: boolean; images?: string[] } = {};
    try { bannerData = JSON.parse(bannerSettings); } catch {}
    let displayData: { storeRules?: string; storeLogo?: string } = {};
    try { displayData = JSON.parse(displaySettings); } catch {}

    // OG description: store description > store rules > sensible zh-Hant default
    const ogDesc = escapeHtmlAttr(storeDesc || displayData.storeRules || `歡迎光臨 ${storeName}，瀏覽商品與下單資訊`);

    // OG image: first hero/banner image if enabled, else member logo, else default logo
    const requestUrl = new URL(request.url);
    const origin = requestUrl.origin;
    let ogImage = `${origin}/assets/images/logo-3.png`;
    const bannerImage = bannerData.enabled && Array.isArray(bannerData.images)
      ? (bannerData.images.find((image) => typeof image === "string" && image.trim()) || "").trim()
      : "";
    const storeLogo = typeof displayData.storeLogo === "string" ? displayData.storeLogo.trim() : "";
    if (bannerImage) {
      ogImage = `${origin}${ctx.basePath}/api/images/${bannerImage}`;
    } else if (storeLogo) {
      ogImage = `${origin}${ctx.basePath}/api/images/${storeLogo}`;
    }

    const ogTags = `<meta name="description" content="${ogDesc}" />
<meta property="og:title" content="${escapeHtmlAttr(storeName)}" />
<meta property="og:description" content="${ogDesc}" />
<meta property="og:image" content="${escapeHtmlAttr(ogImage)}" />
<meta property="og:type" content="website" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${escapeHtmlAttr(storeName)}" />
<meta name="twitter:description" content="${ogDesc}" />
<meta name="twitter:image" content="${escapeHtmlAttr(ogImage)}" />`;
    html = html.replace("</head>", () => ogTags + "\n</head>");

    // JSON-LD: BreadcrumbList for the store root
    const storeRootUrl = new URL(ctx.storePlan === "proplus" ? "/" : `${ctx.basePath}/`, canonicalUrl).href;
    const storeBreadcrumb = {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: storeName, item: storeRootUrl },
      ],
    };
    const jsonLdStoreBreadcrumb = buildJsonLd(storeBreadcrumb);
    html = html.replace("</head>", () => `<script type="application/ld+json">${jsonLdStoreBreadcrumb}</script>\n</head>`);

    // ── Pre-render the storefront body ──
    // The grid is a client-rendered shell, so crawlers currently receive a page
    // with no product names at all. Fill the same nodes the inline scripts and
    // app-list.js write to; hydration replaces them with the interactive grid.
    html = setElementTextById(html, "store-header-name", storeName);
    if (storeDesc) {
      html = setElementHtmlById(html, "store-desc", escapeHtmlAttr(storeDesc));
      html = html.replace(
        /<p id="store-desc" class="store-desc" style="display:none;">/,
        '<p id="store-desc" class="store-desc">'
      );
    }

    const visible = buildVisibleProductLimitClause({
      storeId: ctx.storeId,
      limit: await getPlanProductLimit(ctx.db, ctx.storePlan),
    });
    const listRows = await ctx.db
      .prepare(
        `SELECT source_product_code, title_zh_tw, title_ja, brand, category, price_jpy_tax_in, image_url, source_payload_json
         FROM products p
         WHERE store_id = ? AND is_active = 1 AND source_product_code IS NOT NULL${visible.sql}
         ORDER BY created_at DESC, id DESC
         LIMIT 1000`
      )
      .bind(ctx.storeId, ...visible.params)
      .all<{
        source_product_code: string;
        title_zh_tw: string | null;
        title_ja: string | null;
        brand: string | null;
        category: string | null;
        price_jpy_tax_in: number | null;
        image_url: string | null;
        source_payload_json: string | null;
      }>();
    const products = Array.isArray(listRows?.results) ? listRows.results : [];

    if (products.length > 0) {
      const pricing = await getPricingConfig(ctx.db, ctx.storeId);
      const seoProducts = products.map(row => {
        const payload = parseStoredProductPayload(row.source_payload_json);
        return { ...row, description: payload.description, image_url: payload.gallery[0] || row.image_url };
      });
      indexable = Boolean(storeDesc.trim()) && products.length < 1000 && !seoProducts.some(isSensitiveProduct)
        && seoProducts.some(row => isIndexableProduct(row,
          row.price_jpy_tax_in == null ? null : calcRetailTwd(Number(row.price_jpy_tax_in), pricing)));
      // Use a real product image if the store has no custom banner or logo.
      const firstImage = seoProducts.find(row => row.image_url)?.image_url;
      if (!bannerImage && !storeLogo && firstImage) {
        const imageUrl = firstImage.startsWith("/api/images/") ? `${origin}${ctx.basePath}${firstImage}` : firstImage;
        if (/^https?:\/\//i.test(imageUrl)) {
          html = html.replace(/(<meta (?:property="og:image"|name="twitter:image") content=")[^"]*(" \/>)/g,
            (_, prefix, suffix) => prefix + escapeHtmlAttr(imageUrl) + suffix);
        }
      }
      const items = products.slice(0, 60)
        .map((row) => {
          const name = row.title_zh_tw || row.title_ja || "未命名商品";
          const href = `${ctx.basePath}/product?code=${encodeURIComponent(row.source_product_code)}`;
          const retail =
            row.price_jpy_tax_in != null ? calcRetailTwd(Number(row.price_jpy_tax_in), pricing) : null;
          const meta = [row.brand, row.category].filter(Boolean).join("・");
          const price = retail != null && retail > 0 ? `NT$${formatThousands(retail)}` : "價格未提供";
          return (
            `<article class="product-card"><div class="product-card__body">` +
            `<h2 class="product-card__title"><a href="${escapeHtmlAttr(href)}">${escapeHtmlAttr(name)}</a></h2>` +
            `<p class="product-card__price">${price}</p>` +
            (meta ? `<p class="product-card__category">${escapeHtmlAttr(meta)}</p>` : "") +
            `</div></article>`
          );
        })
        .join("");
      html = setElementHtmlById(html, "product-grid", items);
    }
  }

  // Inject product-specific OG meta tags so social shares show product image
  if (filename === "product.html") {
    const requestUrl = new URL(request.url);
    const origin = requestUrl.origin;
    const code = requestUrl.searchParams.get("code") || "";
    let ogImage = `${origin}/assets/images/logo-3.png`;
    let ogTitle = storeName;
    let ogDesc = storeDesc || `${storeName} 商店商品詳情`;

    // track resolved product data for JSON-LD reuse below
    let jsonLdProductName = "";
    let jsonLdProductImage = "";
    let jsonLdProductDesc = "";
    let jsonLdPriceJpy: number | null = null;
    // Product fields mirrored into the static HTML further down
    let ssrProduct: {
      name: string;
      brand: string;
      category: string;
      colorCount: number | null;
      description: string;
      specRows: Array<[string, string]>;
    } | null = null;
    let ssrImageUrl = "";
    let seoProduct: Parameters<typeof isIndexableProduct>[0] | null = null;

    if (code) {
      // Match the visibility rule handlePublicProductDetail applies to anonymous
      // visitors, so the cached HTML never describes a product the public API
      // would answer 404 for.
      const visible = buildVisibleProductLimitClause({
        storeId: ctx.storeId,
        limit: await getPlanProductLimit(ctx.db, ctx.storePlan),
      });
      const productRow = await ctx.db
        .prepare(
          `SELECT title_zh_tw, title_ja, brand, category, color_count, image_url, source_payload_json, price_jpy_tax_in
           FROM products p
           WHERE store_id = ? AND is_active = 1 AND source_product_code = ?${visible.sql}
           LIMIT 1`
        )
        .bind(ctx.storeId, code, ...visible.params)
        .first<{
          title_zh_tw: string | null;
          title_ja: string | null;
          brand: string | null;
          category: string | null;
          color_count: number | null;
          image_url: string | null;
          source_payload_json: string | null;
          price_jpy_tax_in: number | null;
        }>();

      if (productRow) {
        const payload = parseStoredProductPayload(productRow.source_payload_json);
        seoProduct = { ...productRow, description: payload.description, image_url: payload.gallery[0] || productRow.image_url };
        // Pick first image: gallery[0] from payload, else image_url column
        let firstImage = productRow.image_url || "";
        if (payload.gallery.length > 0) firstImage = payload.gallery[0];

        if (firstImage) {
          if (firstImage.startsWith("/api/images/")) {
            ogImage = `${origin}${ctx.basePath}${firstImage}`;
          } else if (/^https?:\/\//i.test(firstImage)) {
            ogImage = firstImage;
          }
        }

        const productName = productRow.title_zh_tw || productRow.title_ja || "";
        if (productName) {
          ogTitle = `${productName}｜${storeName}`;
          html = html.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtmlAttr(ogTitle)}</title>`);
          ogDesc = payload.description || [productRow.brand, productName].filter(Boolean).join("｜");
        }

        // Capture values for JSON-LD (raw, not HTML-escaped)
        jsonLdProductName = productName || storeName;
        jsonLdProductImage = ogImage;
        jsonLdProductDesc = payload.description || [productRow.brand, productName].filter(Boolean).join("｜");
        jsonLdPriceJpy = productRow.price_jpy_tax_in != null ? Number(productRow.price_jpy_tax_in) : null;

        // Mirror what renderProduct() in app-product.js writes into the page, so
        // the served HTML already carries the product copy instead of an empty
        // shell. Field defaults follow handlePublicProductDetail exactly.
        const specRows: Array<[string, string]> = [
          ["商品編號", code],
          ["品牌", productRow.brand !== productRow.category ? productRow.brand || "" : ""],
          ["分類", productRow.category || ""],
          ["色數", Number(productRow.color_count) > 0 ? String(productRow.color_count) : ""],
          ...Object.entries(payload.specs),
        ].filter((row): row is [string, string] => Boolean(row[1] && row[1].trim()));

        ssrProduct = {
          name: productName || "未命名商品",
          brand: productRow.brand !== productRow.category ? productRow.brand || "" : "",
          category: productRow.category || "未分類",
          colorCount: productRow.color_count,
          description: payload.description || "請向賣家確認商品規格與交付方式。",
          specRows,
        };
        ssrImageUrl = firstImage ? ogImage : "";
      }
    }

    const ogTitleEsc = escapeHtmlAttr(ogTitle);
    const ogDescEsc = escapeHtmlAttr(ogDesc);
    const ogImageEsc = escapeHtmlAttr(ogImage);
    const ogTags = `<meta name="description" content="${ogDescEsc}" />
<meta property="og:title" content="${ogTitleEsc}" />
<meta property="og:description" content="${ogDescEsc}" />
<meta property="og:image" content="${ogImageEsc}" />
<meta property="og:type" content="product" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${ogTitleEsc}" />
<meta name="twitter:description" content="${ogDescEsc}" />
<meta name="twitter:image" content="${ogImageEsc}" />`;
    html = html.replace("</head>", () => ogTags + "\n</head>");

    // JSON-LD: Product schema + BreadcrumbList
    const storeRootUrl = new URL(ctx.storePlan === "proplus" ? "/" : `${ctx.basePath}/`, canonicalUrl).href;
    const productPageUrl = canonicalUrl.toString();

    // Retail TWD price shoppers actually see (server-side mirror of the client
    // price calc), never the wholesale/source cost. Shared by the Offer schema
    // and the pre-rendered price block.
    let retailTwd: number | null = null;
    if (jsonLdPriceJpy != null) {
      const pricing = await getPricingConfig(ctx.db, ctx.storeId);
      retailTwd = calcRetailTwd(jsonLdPriceJpy, pricing);
    }

    indexable = Boolean(seoProduct && isIndexableProduct(seoProduct, retailTwd));
    if (!ssrProduct) pageStatus = 404;

    // Product schema — only inject when we have an actual product
    if (jsonLdProductName) {
      const productSchema: Record<string, unknown> = {
        "@context": "https://schema.org",
        "@type": "Product",
        name: jsonLdProductName,
        image: jsonLdProductImage,
      };
      if (jsonLdProductDesc) productSchema.description = jsonLdProductDesc;
      // Product is queried with is_active = 1, so it is in stock / for sale.
      if (retailTwd != null && retailTwd > 0) {
        productSchema.offers = {
          "@type": "Offer",
          price: String(retailTwd),
          priceCurrency: "TWD",
          availability: "https://schema.org/InStock",
          url: productPageUrl,
        };
      }
      const jsonLdProduct = buildJsonLd(productSchema);
      html = html.replace("</head>", () => `<script type="application/ld+json">${jsonLdProduct}</script>\n</head>`);
    }

    // BreadcrumbList: Home → Store → Product
    const breadcrumbItems: Array<Record<string, unknown>> = [
      { "@type": "ListItem", position: 1, name: storeName, item: storeRootUrl },
    ];
    if (jsonLdProductName) {
      // productPageUrl is the normalised canonical, which already carries ?code=.
      breadcrumbItems.push({ "@type": "ListItem", position: 2, name: jsonLdProductName, item: productPageUrl });
    }
    const productBreadcrumb = {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: breadcrumbItems,
    };
    const jsonLdBreadcrumb = buildJsonLd(productBreadcrumb);
    html = html.replace("</head>", () => `<script type="application/ld+json">${jsonLdBreadcrumb}</script>\n</head>`);

    // ── Pre-render the product body ──
    // app-product.js overwrites every one of these nodes with the same values
    // once it hydrates, so this only changes what non-JS clients receive.
    const product = ssrProduct;
    if (product) {
      html = setElementTextById(html, "store-header-name", storeName);
      html = setElementTextById(html, "detail-title", product.name);
      html = setElementHtmlById(html, "detail-brand", escapeHtmlAttr(product.brand));
      html = setElementTextById(html, "detail-category", `分類：${product.category}`);
      html = setElementTextById(
        html,
        "detail-color-count",
        Number(product.colorCount) > 0 ? `顏色數：${product.colorCount}` : ""
      );
      html = setElementTextById(html, "detail-description", product.description);
      if (retailTwd != null && retailTwd > 0) {
        html = setElementHtmlById(
          html,
          "detail-price",
          `<p class="detail-price-twd"><span class="detail-price-symbol">NT$</span>` +
            `<span class="detail-price-amount">${formatThousands(retailTwd)}</span></p>`
        );
      }
      if (product.specRows.length > 0) {
        html = setElementHtmlById(
          html,
          "detail-spec-list",
          product.specRows
            .map(([label, value]) => `<li>${escapeHtmlAttr(label)}：${escapeHtmlAttr(value)}</li>`)
            .join("")
        );
      }
      if (ssrImageUrl) {
        html = html.replace(
          /<img id="detail-main-image"[^>]*>/,
          () =>
            `<img id="detail-main-image" class="detail-main-image" src="${escapeHtmlAttr(ssrImageUrl)}" ` +
            `alt="${escapeHtmlAttr(product.name)}" />`
        );
      }
    }
  }

  const robots = noIndexPages.has(filename) ? "noindex, nofollow" : indexable ? "index, follow" : "noindex, follow";
  const robotsTag = `<meta name="robots" content="${robots}" /><meta property="og:url" content="${escapeHtmlAttr(canonicalUrl.href)}" />`;
  html = html.replace(/<meta\s+name=["']robots["'][^>]*>/gi, "");
  if (!/<link\s+rel=["']canonical["']/i.test(html)) {
    html = html.replace("</head>", () => `${canonicalTag}\n${robotsTag}\n</head>`);
  } else if (!/<meta\s+name=["']robots["']/i.test(html)) {
    html = html.replace("</head>", () => `${robotsTag}\n</head>`);
  }

  // Rewrite internal navigation links to be store-scoped
  if (ctx.basePath) {
    html = html.replace(/href="\/index\.html"/g, `href="${ctx.basePath}/"`);
    html = html.replace(/href="\/store\.html"/g, `href="${ctx.basePath}/"`);
    html = html.replace(/href="\/request\.html"/g, `href="${ctx.basePath}/request.html"`);
    html = html.replace(/href="\/order-history\.html"/g, `href="${ctx.basePath}/order-history.html"`);
    html = html.replace(/href="\/product\.html/g, `href="${ctx.basePath}/product.html`);
    html = html.replace(/href="\/admin-login\.html"/g, `href="${ctx.basePath}/admin-login.html"`);
    html = html.replace(/href="\/admin\.html"/g, `href="${ctx.basePath}/admin"`);
    html = html.replace(/href="\/admin"/g, `href="${ctx.basePath}/admin"`);
    html = html.replace(/href="\/success\.html/g, `href="${ctx.basePath}/success.html`);
  }

  // Public storefront pages are identical for every visitor of a given URL
  // (tenant content is keyed by host/path/query), so let the edge cache them.
  // Auth/transaction pages (admin, login, request, success, order-history)
  // must never be cached.
  const publicCacheable = filename === "store.html" || filename === "product.html";
  return new Response(html, {
    status: pageStatus,
    headers: {
      "content-type": "text/html; charset=UTF-8",
      "X-Robots-Tag": robots,
      "cache-control": publicCacheable
        ? "public, max-age=0, s-maxage=60, must-revalidate"
        : "no-store",
    },
  });
}

export async function routeTenantRequest(
  request: Request,
  ctx: RequestContext,
  subPath: string,
  crawlEnv: CrawlEnv,
  assets?: AssetsBinding
): Promise<Response> {
  // ── Auth routes ──
  if (subPath === "/api/admin/login") {
    // Bootstrap store (id=1) supports password login for backward compat
    if (ctx.storeId === 1) {
      return handleAdminLogin(request, { DB: ctx.db });
    }
    return json({ ok: false, error: "Use Google login at /auth/google" }, 400);
  }
  if (subPath === "/api/admin/logout") {
    return handleStoreLogout(request, ctx);
  }

  // ── Public API routes (no auth) ──
  if (subPath === "/api/products") return handlePublicProducts(request, ctx);
  if (subPath === "/api/product-categories") return handlePublicProductCategories(request, ctx);
  if (subPath === "/api/product-brands") return handlePublicProductBrands(request, ctx);
  if (subPath === "/api/product") return handlePublicProductDetail(request, ctx);
  if (subPath === "/api/product-recommendations") return handlePublicProductRecommendations(request, ctx);
  if (subPath === "/api/requirements") return handlePublicRequirements(request, ctx);
  if (subPath === "/api/requirement") return handlePublicRequirementDetail(request, ctx);
  if (subPath === "/api/requirement-history") return handlePublicRequirementHistory(request, ctx);
  if (subPath === "/api/remittance-info") return handlePublicRemittanceInfo(request, ctx);
  if (subPath === "/api/remittance-report") return handlePublicRemittanceReport(request, ctx);
  if (subPath === "/api/pricing") return handlePublicPricing(request, ctx);
  if (subPath === "/api/checkout-settings") return handlePublicCheckoutSettings(request, ctx);

  // ── R2 image proxy ──
  if (subPath.startsWith("/api/images/")) {
    const key = subPath.slice("/api/images/".length);
    if (!key) {
      return new Response("Not Found", {
        status: 404,
        headers: imageProxyHeaders("text/plain; charset=UTF-8"),
      });
    }
    if (!ctx.r2) {
      return json(
        { ok: false, error: "R2 not configured" },
        500,
        { "X-Robots-Tag": "noindex, nofollow" }
      );
    }
    const object = await ctx.r2.get(key);
    if (!object) {
      return new Response("Not Found", {
        status: 404,
        headers: imageProxyHeaders("text/plain; charset=UTF-8"),
      });
    }
    return new Response(object.body, {
      headers: imageProxyHeaders(object.httpMetadata?.contentType || "image/webp"),
    });
  }

  // ── Admin routes (auth required) ──
  const isOwner = await isStoreOwnerAuthorized(request, ctx);

  if (subPath === "/admin/crawl") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminCrawl(request, ctx, crawlEnv);
  }
  if (subPath === "/api/admin/requirements") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminRequirements(request, ctx);
  }
  if (subPath === "/api/admin/requirements/stats") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminOrderStats(request, ctx);
  }
  if (subPath === "/api/admin/merge-candidates") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleMergeCandidates(request, ctx);
  }
  if (subPath === "/api/admin/requirements/merge") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleOrderMerge(request, ctx);
  }
  if (subPath === "/api/admin/requirements/unmerge") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleOrderUnmerge(request, ctx);
  }
  if (subPath === "/api/admin/pricing") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminPricing(request, ctx);
  }
  if (subPath === "/api/admin/settings/gemini") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminGeminiSettings(request, ctx);
  }
  if (subPath === "/api/admin/ai-model") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminAiModel(request, ctx);
  }
  if (subPath === "/api/admin/change-password") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminChangePassword(request, ctx);
  }
  if (subPath === "/api/admin/categories") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminCategories(request, ctx);
  }
  if (subPath === "/api/admin/recognize") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminRecognize(request, ctx);
  }
  if (subPath === "/api/admin/ai-image-edit") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminImageEdit(request, ctx);
  }
  if (subPath === "/api/admin/ai-marketing") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleMarketing(request, ctx);
  }
  if (subPath === "/api/admin/ai-marketing/usage") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleMarketingUsage(request, ctx);
  }
  if (subPath === "/api/admin/products") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminProducts(request, ctx);
  }
  if (subPath === "/api/admin/moderation") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleSellerModerationList(request, ctx);
  }
  if (subPath === "/api/admin/moderation/respond") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleSellerModerationRespond(request, ctx);
  }
  if (subPath === "/api/admin/moderation/self-remove") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleSellerModerationSelfRemove(request, ctx);
  }
  if (subPath === "/api/admin/products/toggle") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminProductToggle(request, ctx);
  }
  if (subPath === "/api/admin/products/update") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminProductUpdate(request, ctx);
  }
  if (subPath === "/api/admin/products/delete") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminProductDelete(request, ctx);
  }
  if (subPath === "/api/admin/products/image-delete") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminProductImageDelete(request, ctx);
  }
  if (subPath === "/api/admin/store-info") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleStoreInfo(request, ctx);
  }
  if (subPath === "/api/admin/display-settings") {
    // GET is public (store front reads it), POST requires auth
    if (request.method === "POST" && !isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleDisplaySettings(request, ctx);
  }
  if (subPath === "/api/admin/checkout-social/upload") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleCheckoutSocialUpload(request, ctx);
  }
  if (subPath === "/api/admin/checkout-social/delete") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleCheckoutSocialDelete(request, ctx);
  }
  if (subPath === "/api/admin/remittance-settings") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleRemittanceSettings(request, ctx);
  }
  if (subPath === "/api/admin/tutorial") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    if (request.method === "GET") {
      const row = await ctx.db.prepare("SELECT value FROM app_settings WHERE store_id = ? AND key = 'tutorial_state'").bind(ctx.storeId).first<{ value: string }>();
      return json({ ok: true, state: row?.value ? JSON.parse(row.value) : null });
    }
    if (request.method === "POST") {
      const body = (await request.json()) as { completed?: boolean; dismissed?: boolean };
      const existing = await ctx.db.prepare("SELECT value FROM app_settings WHERE store_id = ? AND key = 'tutorial_state'").bind(ctx.storeId).first<{ value: string }>();
      const state = existing?.value ? JSON.parse(existing.value) : {};
      if (body.completed !== undefined) state.completed = body.completed;
      if (body.dismissed !== undefined) state.dismissed = body.dismissed;
      state.updatedAt = new Date().toISOString();
      await ctx.db.prepare("INSERT INTO app_settings (store_id, key, value, updated_at) VALUES (?, 'tutorial_state', ?, datetime('now')) ON CONFLICT(store_id, key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')").bind(ctx.storeId, JSON.stringify(state)).run();
      return json({ ok: true, state });
    }
    return json({ ok: false, error: "Method Not Allowed" }, 405);
  }
  if (subPath === "/api/admin/store-name") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleStoreNameUpdate(request, ctx);
  }
  if (subPath === "/api/admin/store-slug") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleStoreSlugUpdate(request, ctx);
  }
  if (subPath === "/api/admin/template") {
    if (request.method === "POST" && !isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleTemplate(request, ctx);
  }
  if (subPath === "/api/admin/popup-ads") {
    // GET is public (store front needs to read ads), POST requires auth
    if (request.method === "POST" && !isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handlePopupAds(request, ctx);
  }
  if (subPath === "/api/admin/popup-ads/upload") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handlePopupAdUpload(request, ctx);
  }
  if (subPath === "/api/admin/popup-ads/delete") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handlePopupAdDelete(request, ctx);
  }
  // Banner routes
  if (subPath === "/api/admin/banner") {
    // GET is public (store front reads it), POST requires auth
    if (request.method === "POST" && !isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleBannerSettings(request, ctx);
  }
  if (subPath === "/api/admin/banner/upload") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleBannerUpload(request, ctx);
  }
  if (subPath === "/api/admin/banner/delete") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleBannerDelete(request, ctx);
  }
  if (subPath === "/api/admin/banner/generate") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleBannerGenerate(request, ctx);
  }
  if (subPath === "/api/admin/clear-sync-products") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminClearSyncProducts(request, ctx);
  }
  if (subPath === "/api/admin/clear-manual-products") {
    if (!isOwner) return json({ ok: false, error: "Unauthorized" }, 401);
    return handleAdminClearManualProducts(request, ctx);
  }

  // ── HTML pages (serve with store context injection) ──
  if (!assets) return json({ ok: false, error: "No assets configured" }, 500);

  if (subPath === "/admin" || subPath === "/admin.html") {
    if (!isOwner) {
      // Redirect to Google login
      const loginUrl = new URL("/auth/google", request.url);
      return Response.redirect(loginUrl.toString(), 302);
    }
    return serveTenantHtml(request, ctx, "admin.html", assets);
  }
  if (subPath === "/admin-login.html") {
    return serveTenantHtml(request, ctx, "login.html", assets);
  }
  if (subPath === "/" || subPath === "/index.html") {
    return serveTenantHtml(request, ctx, "store.html", assets);
  }
  if (subPath === "/request.html" || subPath === "/request") {
    return serveTenantHtml(request, ctx, "request.html", assets);
  }
  if (subPath === "/product.html" || subPath === "/product") {
    return serveTenantHtml(request, ctx, "product.html", assets);
  }
  if (subPath === "/success.html" || subPath === "/success") {
    return serveTenantHtml(request, ctx, "success.html", assets);
  }
  if (subPath === "/order-history.html" || subPath === "/order-history") {
    return serveTenantHtml(request, ctx, "order-history.html", assets);
  }
  if (subPath === "/pay-result.html" || subPath === "/pay-result") {
    return serveTenantHtml(request, ctx, "pay-result.html", assets);
  }
  if (subPath === "/pay.html" || subPath === "/pay") {
    return serveTenantHtml(request, ctx, "pay.html", assets);
  }

  // ── Static assets (CSS, JS, images) ──
  if (subPath.startsWith("/assets/")) {
    const assetReq = new Request(new URL(subPath, request.url).toString(), request);
    return assets.fetch(assetReq);
  }

  return json({ ok: false, error: "Not Found" }, 404);
}
