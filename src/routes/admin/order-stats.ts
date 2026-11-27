import type { RequestContext } from "../../context";

// 統計小幫手：直接從資料庫加總整間店的訂單品項，不受訂單列表分頁影響。
// 已合併的訂單（merged）品項已搬到主單，所以不算。
// 一律只算品項狀態為「待處理」的品項：標成已完成（已叫貨）或已取消的不算，避免叫貨重疊。
const STATS_ORDER_STATUSES = ["pending", "paid", "preparing", "ordered", "shipped", "completed", "cancelled"] as const;

type StatsRow = {
  name: string;
  variant: string;
  qty: number;
  image_url: string | null;
  code: string | null;
  max_item_id: number | null;
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function parseStatsStatuses(raw: string | null): string[] {
  const allowed = new Set<string>(STATS_ORDER_STATUSES);
  const picked = String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => allowed.has(s));
  return Array.from(new Set(picked));
}

export async function handleAdminOrderStats(request: Request, ctx: RequestContext): Promise<Response> {
  if (request.method === "POST") return handleMarkOrdered(request, ctx);
  if (request.method !== "GET") {
    return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405);
  }
  const url = new URL(request.url);
  const statuses = parseStatsStatuses(url.searchParams.get("statuses"));
  if (statuses.length === 0) {
    return jsonResponse({ ok: false, error: "請至少選擇一種訂單狀態" }, 400);
  }

  const result = await ctx.db
    .prepare(
      `
SELECT
  ri.product_name_snapshot AS name,
  COALESCE(NULLIF(TRIM(ri.desired_size), ''), NULLIF(TRIM(ri.desired_color), ''), '') AS variant,
  SUM(ri.quantity) AS qty,
  MAX(ri.selected_image_url) AS image_url,
  MAX(p.source_product_code) AS code,
  MAX(ri.id) AS max_item_id
FROM requirement_items ri
JOIN requirement_forms f ON f.id = ri.requirement_form_id
LEFT JOIN products p ON p.id = ri.product_id
WHERE f.store_id = ?
  AND f.status IN (SELECT value FROM json_each(?))
  AND ri.status = 'pending'
GROUP BY ri.product_name_snapshot, variant
`
    )
    .bind(ctx.storeId, JSON.stringify(statuses))
    .all<StatsRow>();

  const rawRows = Array.isArray(result?.results) ? result.results : [];
  // 標記已叫貨時只動到這次統計看得到的品項，統計後才進來的新單留給下次
  const maxItemId = rawRows.reduce((max, row) => Math.max(max, Number(row.max_item_id) || 0), 0);
  const rows = rawRows.map((row) => ({
    name: row.name,
    variant: row.variant || "",
    qty: Number(row.qty) || 0,
    imageUrl: row.image_url || "",
    code: row.code || "",
  }));

  // 只算真的還有待處理品項的訂單
  const countResult = await ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT f.id) AS n
       FROM requirement_items ri
       JOIN requirement_forms f ON f.id = ri.requirement_form_id
       WHERE f.store_id = ?
         AND f.status IN (SELECT value FROM json_each(?))
         AND ri.status = 'pending'`
    )
    .bind(ctx.storeId, JSON.stringify(statuses))
    .first<{ n: number }>();

  return jsonResponse({
    ok: true,
    statuses,
    orderCount: Number(countResult?.n) || 0,
    maxItemId,
    rows,
  });
}

// 「標記已叫貨」：把這次統計到、仍是待處理的品項一次改成已完成（processed）。
// 只動 id <= maxItemId 的品項，避免把統計之後才下的新單一起標掉。
async function handleMarkOrdered(request: Request, ctx: RequestContext): Promise<Response> {
  let body: { statuses?: unknown; maxItemId?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }
  const statuses = parseStatsStatuses(Array.isArray(body?.statuses) ? body.statuses.join(",") : "");
  if (statuses.length === 0) {
    return jsonResponse({ ok: false, error: "請至少選擇一種訂單狀態" }, 400);
  }
  const maxItemId = Number(body?.maxItemId);
  if (!Number.isInteger(maxItemId) || maxItemId <= 0) {
    return jsonResponse({ ok: false, error: "請先重新統計再標記" }, 400);
  }

  const scope = `
WHERE status = 'pending'
  AND id <= ?
  AND requirement_form_id IN (
    SELECT id FROM requirement_forms
    WHERE store_id = ? AND status IN (SELECT value FROM json_each(?))
  )
`;
  const binds = [maxItemId, ctx.storeId, JSON.stringify(statuses)];
  // 先算件數（數量加總），讓完成訊息跟確認視窗用同一個單位
  const qtyRow = await ctx.db
    .prepare(`SELECT COALESCE(SUM(quantity), 0) AS qty FROM requirement_items ${scope}`)
    .bind(...binds)
    .first<{ qty: number }>();

  const result = await ctx.db
    .prepare(
      `
UPDATE requirement_items
SET status = 'processed'
${scope}`
    )
    .bind(...binds)
    .run();

  return jsonResponse({
    ok: true,
    updated: Number(result?.meta?.changes) || 0,
    updatedQty: Number(qtyRow?.qty) || 0,
  });
}
