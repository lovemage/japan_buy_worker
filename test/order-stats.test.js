import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { groupStatsRows, formatStatsText, hasVariantBreakdown } from "../public/assets/order-stats.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

test("groupStatsRows groups variants under each product and sorts by quantity", () => {
  const products = groupStatsRows([
    { name: "寬褲", variant: "158黑色", qty: 3, imageUrl: "a.jpg", code: "P1" },
    { name: "寬褲", variant: "", qty: 1 },
    { name: "寬褲", variant: "165黑色", qty: 11 },
    { name: "白tee", variant: "", qty: 5 },
    { name: "背心", variant: "深咖", qty: 0 },
  ]);
  assert.equal(products.length, 2);
  assert.equal(products[0].name, "寬褲");
  assert.equal(products[0].qty, 15);
  assert.equal(products[0].imageUrl, "a.jpg");
  assert.deepEqual(products[0].variants.map((v) => [v.name, v.qty]), [["165黑色", 11], ["158黑色", 3], ["", 1]]);
  assert.equal(products[1].name, "白tee");
  assert.equal(hasVariantBreakdown(products[1]), false);
  assert.equal(hasVariantBreakdown(products[0]), true);
});

test("groupStatsRows merges duplicate variant rows and tolerates bad input", () => {
  assert.deepEqual(groupStatsRows(null), []);
  const [p] = groupStatsRows([
    { name: " 裙 ", variant: "S ", qty: "2" },
    { name: "裙", variant: "S", qty: 1 },
  ]);
  assert.equal(p.qty, 3);
  assert.deepEqual(p.variants, [{ name: "S", qty: 3 }]);
});

test("formatStatsText produces a LINE-ready purchasing list", () => {
  const text = formatStatsText(groupStatsRows([
    { name: "寬褲", variant: "165黑色", qty: 2 },
    { name: "寬褲", variant: "", qty: 1 },
    { name: "白tee", variant: "", qty: 5 },
  ]));
  assert.equal(text, "白tee x 5\n寬褲（共 3）\n  165黑色 x 2\n  未選規格 x 1");
});

test("stats API aggregates across all orders server-side, excluding merged and cancelled items", () => {
  const route = read("../src/routes/admin/order-stats.ts");
  const router = read("../src/router.ts");
  const ui = read("../public/assets/app-admin-orders.js");
  assert.ok(router.includes('"/api/admin/requirements/stats"'));
  assert.ok(route.includes("f.store_id = ?"), "must be scoped to the store");
  assert.ok(route.includes("AND ri.status = 'pending'"), "completed (already ordered) items must never be re-counted");
  assert.ok(!route.includes("pendingItemsOnly"), "pending-only is not optional");
  assert.ok(!route.includes('"merged"'), "merged orders are not selectable");
  assert.ok(route.includes("GROUP BY ri.product_name_snapshot, variant"));
  assert.ok(ui.includes("/api/admin/requirements/stats"), "UI must use the server-side stats API, not loaded pages");
  assert.ok(!ui.includes("allForms.filter((f) => f.status === statusFilter)"));
});

test("mark-ordered only touches pending items counted in the last stats run", () => {
  const route = read("../src/routes/admin/order-stats.ts");
  const ui = read("../public/assets/app-admin-orders.js");
  assert.ok(route.includes('request.method === "POST"'));
  assert.ok(route.includes("MAX(ri.id) AS max_item_id"), "stats must return the item id cutoff");
  const update = route.slice(route.indexOf("const scope ="));
  assert.ok(update.includes("SET status = 'processed'"));
  assert.ok(update.includes("WHERE status = 'pending'"), "never re-mark cancelled items");
  assert.ok(update.includes("AND id <= ?"), "items added after the stats run must stay pending");
  assert.ok(update.includes("store_id = ?"), "must be scoped to the store");
  assert.ok(ui.includes("標記已叫貨"));
  assert.ok(ui.includes("window.confirm("), "marking must be confirmed");
  assert.ok(!ui.includes("stats-pending-items-only"), "no opt-in checkbox: counting is always pending-only");
});
