// 統計小幫手的純邏輯：把後端回傳的「商品 × 規格」列整理成叫貨清單。
// 後端 /api/admin/requirements/stats 已經在 SQL 端按 (商品名稱, 規格) 加總好，
// 這裡只負責分組、排序與產生可貼到 LINE 的文字。

export const NO_VARIANT_LABEL = "未選規格";

function compareQtyThenName(a, b) {
  if (b.qty !== a.qty) return b.qty - a.qty;
  return a.name.localeCompare(b.name, "zh-Hant");
}

export function groupStatsRows(rows) {
  const products = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = String(row?.name || "").trim() || "未知商品";
    const variant = String(row?.variant || "").trim();
    const qty = Number(row?.qty) || 0;
    if (qty <= 0) continue;
    const product = products.get(name) || { name, qty: 0, imageUrl: "", code: "", variants: [] };
    product.qty += qty;
    if (!product.imageUrl && row?.imageUrl) product.imageUrl = row.imageUrl;
    if (!product.code && row?.code) product.code = row.code;
    const existing = product.variants.find((v) => v.name === variant);
    if (existing) existing.qty += qty;
    else product.variants.push({ name: variant, qty });
    products.set(name, product);
  }
  const list = Array.from(products.values());
  for (const product of list) {
    // 未選規格固定排最後，其餘依數量多到少
    product.variants.sort((a, b) => {
      if (!a.name !== !b.name) return a.name ? -1 : 1;
      return compareQtyThenName(a, b);
    });
  }
  return list.sort(compareQtyThenName);
}

// 只有一種規格且是空白時，不需要再展開規格列
export function hasVariantBreakdown(product) {
  const variants = product?.variants || [];
  return !(variants.length === 1 && !variants[0].name) && variants.length > 0;
}

export function formatStatsText(products) {
  const lines = [];
  for (const product of products || []) {
    if (!hasVariantBreakdown(product)) {
      lines.push(`${product.name} x ${product.qty}`);
      continue;
    }
    lines.push(`${product.name}（共 ${product.qty}）`);
    for (const variant of product.variants) {
      lines.push(`  ${variant.name || NO_VARIANT_LABEL} x ${variant.qty}`);
    }
  }
  return lines.join("\n");
}
