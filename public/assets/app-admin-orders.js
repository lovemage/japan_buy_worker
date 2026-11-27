import { applyProductImageFallback, withProductImageFallback } from "./image-fallback.js";
import { calculateAdminFormTotals } from "./admin-totals.js";
import { showError, hideError } from "./app-admin.js";
import { handleUnauthorized } from "./session-guard.js";
import { groupStatsRows, formatStatsText, hasVariantBreakdown, NO_VARIANT_LABEL } from "./order-stats.js";

function formatCurrency(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "-";
  return Number(value).toLocaleString("en-US");
}

function shippingMethodText(method) {
  if (method === "jp_direct") return "日本直送（需完成EZWAY）";
  if (method === "limited_proxy") return "限時連線代購（固定運費）";
  if (method === "shipping_hidden") return "運費選項隱藏（由客服後續確認）";
  return "集運回台灣（國際+國內）";
}

const STATUS_OPTIONS = [
  { value: "pending", label: "待處理" },
  { value: "paid", label: "已付款" },
  { value: "preparing", label: "待出貨" },
  { value: "ordered", label: "已下單" },
  { value: "shipped", label: "已出貨" },
  { value: "completed", label: "已完成" },
  { value: "cancelled", label: "取消訂單" },
];

const byStatus = (status) => (form) => form.status === status;

const FILTER_TABS = [
  // 被併走的訂單品項都在主單上，列進「全部」會讓同一批商品出現兩次
  { value: "all", label: "全部", match: (form) => form.status !== "merged" },
  { value: "pending", label: "待處理", match: byStatus("pending") },
  // 待核帳看的是匯款回報狀態，不是訂單狀態 — 一張 pending 的單同時會出現在兩個 tab
  { value: "remittance", label: "待核帳", match: (form) => form.remittanceStatus === "reported" },
  { value: "paid", label: "已付款", match: byStatus("paid") },
  { value: "preparing", label: "待出貨", match: byStatus("preparing") },
  { value: "shipped", label: "已出貨", match: byStatus("shipped") },
  { value: "completed", label: "已完成", match: byStatus("completed") },
  { value: "cancelled", label: "已取消", match: byStatus("cancelled") },
  { value: "merged", label: "已合併", match: byStatus("merged") },
];

function matchesFilter(form, filterValue) {
  const tab = FILTER_TABS.find((t) => t.value === filterValue);
  return tab ? tab.match(form) : true;
}

const ITEM_STATUS_OPTIONS = [
  { value: "pending", label: "待處理" },
  { value: "processed", label: "已完成" },
  { value: "cancelled", label: "已取消" },
];

let allForms = [];
let activeFilter = "pending";
let searchQuery = "";
let nextOffset = 0;
let hasMoreForms = false;

const PAGE_SIZE = 100;

function isWholesaleEnabled() {
  if (typeof window === "undefined") return false;
  if (window.__WHOLESALE_ENABLED) return true;
  return !!(window.__DISPLAY_SETTINGS && window.__DISPLAY_SETTINGS.wholesalePriceEnabled);
}

function isPaymentEnabled() {
  if (typeof window === "undefined") return false;
  var plan = (window.__STORE_PLAN || "free").toLowerCase();
  return plan === "pro" || plan === "proplus";
}

function matchesSearch(form, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  const fields = [
    form.customerName,
    form.memberPhone,
    form.lineId,
    form.orderCode,
    form.id,
    form.remittanceLast5,
    form.internalNote,
    form.externalNote,
  ];
  return fields.some((v) => String(v ?? "").toLowerCase().includes(q));
}

function getSearchFiltered() {
  return allForms.filter((f) => matchesSearch(f, searchQuery));
}

function statusSelectHtml(formId, current) {
  const value = String(current || "");
  const hasSelectedValue = STATUS_OPTIONS.some((o) => o.value === value);
  const placeholder = `<option value="" disabled${hasSelectedValue ? "" : " selected"}>訂單狀態</option>`;
  const options = STATUS_OPTIONS.map(
    (o) => `<option value="${o.value}"${o.value === value ? " selected" : ""}>${o.label}</option>`
  ).join("");
  return `<label class="admin-form-status-label"><select class="js-status-select" data-form-id="${formId}">${placeholder}${options}</select></label>`;
}

function itemStatusSelectHtml(itemId, current) {
  const value = String(current || "");
  const hasSelectedValue = ITEM_STATUS_OPTIONS.some((o) => o.value === value);
  const placeholder = `<option value="" disabled${hasSelectedValue ? "" : " selected"}>商品狀態</option>`;
  const options = ITEM_STATUS_OPTIONS.map(
    (o) => `<option value="${o.value}"${o.value === value ? " selected" : ""}>${o.label}</option>`
  ).join("");
  return `<label class="admin-item-status"><select class="js-item-status-select" data-item-id="${itemId}">${placeholder}${options}</select></label>`;
}

function paymentBadgeHtml(status) {
  const value = String(status || "");
  if (!value) return "";
  const labelMap = {
    paid: "已付款",
    pending: "待付款",
    failed: "付款未完成",
    expired: "付款逾期",
    cancelled: "付款取消",
  };
  const label = labelMap[value];
  if (!label) return "";
  return `<span class="payment-status-badge payment-status-badge--${value}">${label}</span>`;
}

function adjustedValue(value) {
  return value === null || value === undefined ? "" : String(value);
}

function productDetailUrl(code) {
  const value = String(code || "").trim();
  if (!value) return "";
  return `${window.__API_BASE || ""}/product?code=${encodeURIComponent(value)}`;
}

function escapeHtml(value) {
  return String(value === null || value === undefined ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const REMITTANCE_LABELS = {
  reported: "待核帳",
  verified: "已核帳",
  rejected: "已駁回",
};

function remittanceBlockHtml(form, totals) {
  if (!form.remittanceStatus) return "";
  const label = REMITTANCE_LABELS[form.remittanceStatus] || form.remittanceStatus;
  // 與後端 remittanceAmountMatches 同一套判斷：缺值不比較（Number(null) 是 0，不是 NaN）
  const hasAmounts = form.remittanceAmount !== null && form.remittanceAmount !== undefined
    && totals.grandTotalTwd !== null && totals.grandTotalTwd !== undefined;
  const reported = Number(form.remittanceAmount);
  const expected = Number(totals.grandTotalTwd);
  // 金額不符不阻擋核銷（訂金、多筆併匯都是實務上的正常情況），只標記讓店家自己判斷
  const mismatch = hasAmounts && Number.isFinite(reported) && Number.isFinite(expected) && reported !== expected;
  const mismatchHtml = mismatch
    ? `<span class="remittance-mismatch">與應收 NT$${formatCurrency(expected)} 不符</span>`
    : "";
  const actions = form.remittanceStatus === "verified"
    ? ""
    : `<div class="remittance-actions">
        <button class="button js-remit-verify" type="button" data-form-id="${form.id}">核銷（標記已付款）</button>
        <button class="button secondary js-remit-reject" type="button" data-form-id="${form.id}">駁回</button>
      </div>`;
  return `
    <div class="remittance-report" data-remittance="${form.remittanceStatus}">
      <p class="meta"><strong>匯款回報｜${label}</strong></p>
      <p class="meta">帳號後五碼：<strong>${escapeHtml(form.remittanceLast5)}</strong>｜金額：NT$${formatCurrency(form.remittanceAmount)} ${mismatchHtml}</p>
      <p class="meta">匯款日期：${escapeHtml(form.remittancePaidDate)}｜回報時間：${escapeHtml(form.remittanceReportedAt)}</p>
      ${form.remittanceNote ? `<p class="meta">買家備註：${escapeHtml(form.remittanceNote)}</p>` : ""}
      ${actions}
    </div>`;
}

// D1 的 datetime('now') 是不帶時區的 UTC 字串，補上 Z 才會換成使用者本地時間
function formatNoteTime(value) {
  if (!value) return "";
  const date = new Date(`${String(value).replace(" ", "T")}Z`);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-TW");
}

function orderNoteMetaText(kind, form) {
  if (kind === "internal") {
    return form.internalNoteUpdatedAt ? `更新時間：${formatNoteTime(form.internalNoteUpdatedAt)}` : "";
  }
  if (!form.externalNoteCreatedAt) return "";
  return `編輯時間：${formatNoteTime(form.externalNoteCreatedAt)}｜更新時間：${formatNoteTime(form.externalNoteUpdatedAt)}`;
}

// 兩種備註都預設收合，摘要列標出是否已有內容，展開才編輯
function orderNoteBlockHtml(kind, form) {
  const isInternal = kind === "internal";
  const value = isInternal ? form.internalNote : form.externalNote;
  const title = isInternal ? "內部備註" : "外部備註";
  const hint = isInternal ? "僅後台可見，買家看不到" : "買家查詢訂單時會看到";
  return `
    <details class="order-note" data-note-kind="${kind}">
      <summary><strong>${title}</strong><span class="order-note-state">${value ? "已填寫" : ""}</span></summary>
      <p class="meta">${hint}</p>
      <textarea class="input-cute js-order-note" rows="3" maxlength="1000" data-form-id="${form.id}" placeholder="${title}">${escapeHtml(value)}</textarea>
      <div class="order-note-footer">
        <span class="meta js-order-note-meta">${escapeHtml(orderNoteMetaText(kind, form))}</span>
        <button class="button secondary js-save-note" type="button" data-form-id="${form.id}" data-note-kind="${kind}">儲存</button>
      </div>
    </details>`;
}

function mergeBlockHtml(form) {
  if (form.status === "merged") {
    const target = form.mergedIntoOrderCode ? `#${escapeHtml(form.mergedIntoOrderCode)}` : "主訂單";
    return `
      <div class="merge-banner">
        <p class="meta"><strong>已併入 ${target}</strong>｜商品與款項都以主訂單為準</p>
        <button class="button secondary js-unmerge" type="button" data-form-id="${form.id}">拆回此訂單</button>
      </div>`;
  }
  if (!form.memberPhone) return "";
  return `
    <button class="button secondary js-open-merge" type="button" data-form-id="${form.id}">合併同客戶訂單</button>
    <div class="merge-panel" data-merge-panel="${form.id}"></div>`;
}

function mergeCandidatesHtml(data) {
  if (!data.mergeable) {
    return `<p class="meta">${escapeHtml(data.reason || "這張訂單目前無法作為合併主單")}</p>`;
  }
  if (!data.candidates.length) {
    return `<p class="meta">這位客戶（${escapeHtml(data.memberPhone)}）沒有其他可以合併的訂單。</p>`;
  }
  const rows = data.candidates.map((c) => `
    <label class="merge-candidate">
      <input type="checkbox" class="js-merge-pick" value="${c.id}" />
      <span>#${escapeHtml(c.orderCode)}｜${escapeHtml(new Date(c.createdAt).toLocaleDateString("zh-TW"))}｜${c.itemCount} 項｜NT$${formatCurrency(c.itemsTotalTwd)}</span>
    </label>`).join("");
  return `
    <p class="meta">勾選要併入本單的訂單（同一支電話 ${escapeHtml(data.memberPhone)}）：</p>
    ${rows}
    <p class="meta">合併後運費不會自動重算，請用上方「調整訂單金額」自行修正。</p>
    <button class="button js-merge-confirm" type="button" data-form-id="${data.primaryId}">確認合併</button>`;
}

function renderFilterTabs() {
  const tabsEl = document.getElementById("order-filter-tabs");
  if (!tabsEl) return;
  const searchFiltered = getSearchFiltered();
  tabsEl.innerHTML = FILTER_TABS.map((t) => {
    const count = searchFiltered.filter((f) => t.match(f)).length;
    const active = t.value === activeFilter ? " is-active" : "";
    return `<button class="order-filter-tab${active}" data-filter="${t.value}">${t.label}<span class="order-filter-count">${count}</span></button>`;
  }).join("");
  tabsEl.querySelectorAll(".order-filter-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeFilter = btn.getAttribute("data-filter");
      renderFilterTabs();
      renderForms(allForms);
    });
  });
}

function renderForms(forms) {
  const wrapper = document.getElementById("admin-forms");
  if (!wrapper) return;

  const searchFiltered = forms.filter((f) => matchesSearch(f, searchQuery));
  const filtered = searchFiltered.filter((f) => matchesFilter(f, activeFilter));

  if (!Array.isArray(filtered) || filtered.length === 0) {
    const filterLabel = activeFilter === "all" ? "" : FILTER_TABS.find((t) => t.value === activeFilter)?.label || "";
    const trimmedQuery = String(searchQuery || "").trim();
    const message = trimmedQuery
      ? `沒有符合「${trimmedQuery}」的${filterLabel}訂單。`
      : `目前沒有${filterLabel}訂單。`;
    wrapper.innerHTML = `<p class="notice notice--info">${message}</p>`;
    renderLoadMore();
    return;
  }

  wrapper.innerHTML = filtered.map((form) => {
    const totals = calculateAdminFormTotals(form);
    const noteText = String(form.notes || "").trim();
    const itemsHtml = Array.isArray(form.items)
      ? form.items.map((item) => {
          const imageUrl = withProductImageFallback(item.selectedImageUrl || item.imageUrl || "");
          const variantText = item.variantName || item.desiredSize || item.desiredColor || "";
          return `<li class="admin-item-row">
            <img class="admin-item-image" src="${imageUrl}" alt="${item.productNameSnapshot}" data-fallback="product" />
            <div class="admin-item-info">
              <div class="admin-item-head">
                <p><strong>${item.productNameSnapshot}</strong>（${item.code || "無代碼"}）x ${item.quantity}</p>
              </div>
              <p class="meta">規格：${variantText || "未選"}</p>
              <p class="meta">小計 &yen;${formatCurrency(item.subtotalJpy)} / NT$${formatCurrency(item.subtotalTwd)}</p>
              ${item.note ? `<p class="meta">備註：${item.note}</p>` : ""}
              <div class="admin-item-meta-actions">
                ${item.productUrl ? `<a href="${item.productUrl}" target="_blank" rel="noopener noreferrer" class="meta">原商品頁</a>` : "<span></span>"}
                ${itemStatusSelectHtml(item.id, item.itemStatus)}
              </div>
            </div>
          </li>`;
        }).join("")
      : "";
    const displayCode = form.orderCode || String(form.id);
    return `
    <article class="admin-form-card" data-status="${form.status}">
      <div class="admin-form-header">
        <h2 class="product-card__title">訂單 #${displayCode} ${paymentBadgeHtml(form.paymentStatus)}</h2>
        <div class="admin-form-status">${form.status === "merged" ? '<span class="order-adjusted-badge">已合併</span>' : statusSelectHtml(form.id, form.status)}</div>
      </div>
      <p class="meta">建立時間：${new Date(form.createdAt).toLocaleString("zh-TW")}</p>
      <p class="meta">客戶：${form.customerName}｜電話：${form.memberPhone || "無"}</p>
      <p class="meta">Line ID：${form.lineId || "無"}</p>
      <p class="meta">收件：${form.recipientCity || ""} ${form.recipientAddress || ""}</p>
      <p class="meta">配送：${shippingMethodText(form.shippingMethod)}</p>
      <p class="meta">商品合計：&yen;${formatCurrency(totals.itemsTotalJpy)} / NT$${formatCurrency(totals.itemsTotalTwd)}；總金額：NT$${formatCurrency(totals.grandTotalTwd)} ${totals.amountAdjusted ? '<span class="order-adjusted-badge">已調整金額</span>' : ""}</p>
      ${remittanceBlockHtml(form, totals)}
      ${mergeBlockHtml(form)}
      <div class="admin-adjust-box">
        <input class="input-cute js-adjusted-items-total" type="number" min="0" step="1" value="${adjustedValue(form.adjustedItemsTotalTwd)}" placeholder="調整訂單金額" aria-label="調整訂單金額" data-form-id="${form.id}" />
        <button class="button secondary js-save-adjustment" type="button" data-form-id="${form.id}">儲存金額</button>
      </div>
      ${noteText ? `<p class="meta">整單備註：${noteText}</p>` : ""}
      ${orderNoteBlockHtml("internal", form)}
      ${orderNoteBlockHtml("external", form)}
      ${isWholesaleEnabled() ? `<button class="button secondary js-apply-wholesale" type="button" data-form-id="${form.id}">套用批發價</button>` : ""}
      ${isPaymentEnabled() ? `<button class="button secondary js-make-paylink" type="button" data-form-id="${Number(form.id) || 0}" data-amount="${Number(totals.grandTotalTwd) || 0}">產生收款連結</button>` : ""}
      ${form.status === "cancelled" ? `<button class="button secondary js-delete-form" type="button" data-form-id="${form.id}">刪除此訂單</button>` : ""}
      <ul class="admin-form-items">${itemsHtml}</ul>
    </article>`;
  }).join("");

  applyProductImageFallback(wrapper);
  renderLoadMore();

  wrapper.querySelectorAll(".js-status-select").forEach((select) => {
    select.addEventListener("change", async () => {
      const formId = Number(select.getAttribute("data-form-id"));
      hideError();
      const res = await apiFetch("/api/admin/requirements", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: formId, status: select.value }),
      });
      if (handleUnauthorized(res)) return;
      if (!res.ok) { showError(`狀態更新失敗：${res.status}`); return; }
      const target = allForms.find((f) => f.id === formId);
      if (target) target.status = select.value;
      renderFilterTabs();
      renderForms(allForms);
    });
  });

  const bindRemittanceAction = (selector, action, confirmText) => {
    wrapper.querySelectorAll(selector).forEach((btn) => {
      btn.addEventListener("click", async () => {
        const formId = Number(btn.getAttribute("data-form-id"));
        if (confirmText && !window.confirm(confirmText)) return;
        hideError();
        btn.disabled = true;
        const res = await apiFetch("/api/admin/requirements", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: formId, remittanceStatus: action }),
        });
        if (handleUnauthorized(res)) return;
        if (!res.ok) {
          btn.disabled = false;
          showError(`匯款核帳更新失敗：${res.status}`);
          return;
        }
        const target = allForms.find((f) => f.id === formId);
        if (target) {
          target.remittanceStatus = action;
          // 後端核銷時會一併把訂單改成已付款，本地狀態要跟著走，否則畫面會不同步
          if (action === "verified") target.status = "paid";
        }
        renderFilterTabs();
        renderForms(allForms);
      });
    });
  };
  bindRemittanceAction(".js-remit-verify", "verified", "確認已在銀行帳戶看到這筆款項？訂單會同時標記為已付款。");
  bindRemittanceAction(".js-remit-reject", "rejected", "駁回這筆匯款回報？買家可以重新回報。");

  wrapper.querySelectorAll(".js-open-merge").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const formId = Number(btn.getAttribute("data-form-id"));
      const panel = wrapper.querySelector(`.merge-panel[data-merge-panel="${formId}"]`);
      if (!panel) return;
      // 再按一次收合，不用重新查一次候選
      if (panel.innerHTML) { panel.innerHTML = ""; return; }
      hideError();
      panel.innerHTML = '<p class="meta">載入中...</p>';
      const res = await apiFetch(`/api/admin/merge-candidates?formId=${formId}`);
      if (handleUnauthorized(res)) return;
      if (!res.ok) { panel.innerHTML = ""; showError(`合併候選讀取失敗：${res.status}`); return; }
      const data = await res.json();
      panel.innerHTML = mergeCandidatesHtml(data);
      const confirm = panel.querySelector(".js-merge-confirm");
      if (!confirm) return;
      confirm.addEventListener("click", async () => {
        const picked = Array.from(panel.querySelectorAll(".js-merge-pick:checked")).map((el) => Number(el.value));
        if (picked.length === 0) { showError("請先勾選要合併的訂單"); return; }
        const codes = data.candidates.filter((c) => picked.includes(c.id)).map((c) => `#${c.orderCode}`).join("、");
        if (!window.confirm(`確定把 ${codes} 併入本訂單？商品會搬到本單，被併訂單會標記為已合併（可以再拆回）。`)) return;
        confirm.disabled = true;
        const mergeRes = await apiFetch("/api/admin/requirements/merge", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ primaryId: formId, mergeIds: picked }),
        });
        if (handleUnauthorized(mergeRes)) return;
        const mergeData = await mergeRes.json().catch(() => null);
        if (!mergeRes.ok || !mergeData || !mergeData.ok) {
          confirm.disabled = false;
          showError((mergeData && mergeData.error) || `合併失敗：${mergeRes.status}`);
          return;
        }
        // 品項搬家會影響多張訂單，重新整批載入比在前端拼湊安全
        await loadForms();
      });
    });
  });

  wrapper.querySelectorAll(".js-unmerge").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const formId = Number(btn.getAttribute("data-form-id"));
      if (!window.confirm("拆回這張訂單？商品會搬回原訂單，狀態回到待處理。")) return;
      hideError();
      btn.disabled = true;
      const res = await apiFetch("/api/admin/requirements/unmerge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ formId }),
      });
      if (handleUnauthorized(res)) return;
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) {
        btn.disabled = false;
        showError((data && data.error) || `拆回失敗：${res.status}`);
        return;
      }
      await loadForms();
    });
  });

  wrapper.querySelectorAll(".js-item-status-select").forEach((select) => {
    select.addEventListener("change", async () => {
      const itemId = Number(select.getAttribute("data-item-id"));
      hideError();
      const res = await apiFetch("/api/admin/requirements", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ itemId, itemStatus: select.value }),
      });
      if (handleUnauthorized(res)) return;
      if (!res.ok) { showError(`商品狀態更新失敗：${res.status}`); return; }
      for (const form of allForms) {
        const target = Array.isArray(form.items) ? form.items.find((item) => item.id === itemId) : null;
        if (target) {
          target.itemStatus = select.value;
          break;
        }
      }
    });
  });

  wrapper.querySelectorAll(".js-save-note").forEach((button) => {
    button.addEventListener("click", async () => {
      const formId = Number(button.getAttribute("data-form-id"));
      const kind = button.getAttribute("data-note-kind");
      const block = button.closest(".order-note");
      const textarea = block?.querySelector(".js-order-note");
      const target = allForms.find((f) => f.id === formId);
      if (!block || !textarea || !target) return;
      const field = kind === "internal" ? "internalNote" : "externalNote";
      hideError();
      button.disabled = true;
      button.textContent = "儲存中...";
      const res = await apiFetch("/api/admin/requirements", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: formId, [field]: textarea.value }),
      });
      if (handleUnauthorized(res)) return;
      button.disabled = false;
      button.textContent = "儲存";
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        showError((data && data.error) || `備註儲存失敗：${res.status}`);
        return;
      }
      Object.assign(target, {
        internalNote: data.internalNote,
        internalNoteUpdatedAt: data.internalNoteUpdatedAt,
        externalNote: data.externalNote,
        externalNoteCreatedAt: data.externalNoteCreatedAt,
        externalNoteUpdatedAt: data.externalNoteUpdatedAt,
      });
      // 就地更新而不重繪整張清單，否則展開中的備註會被收起來
      textarea.value = target[field];
      const state = block.querySelector(".order-note-state");
      if (state) state.textContent = target[field] ? "已填寫" : "";
      const meta = block.querySelector(".js-order-note-meta");
      if (meta) meta.textContent = ["已儲存", orderNoteMetaText(kind, target)].filter(Boolean).join("｜");
    });
  });

  wrapper.querySelectorAll(".js-save-adjustment").forEach((button) => {
    button.addEventListener("click", async () => {
      const formId = Number(button.getAttribute("data-form-id"));
      const card = button.closest(".admin-form-card");
      const target = allForms.find((f) => f.id === formId);
      if (!target || !card) return;
      const itemsInput = card.querySelector(".js-adjusted-items-total");
      hideError();
      const res = await apiFetch("/api/admin/requirements", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: formId,
          status: target.status,
          adjustedItemsTotalTwd: itemsInput?.value || null,
          adjustedShippingTotalTwd: null,
        }),
      });
      if (handleUnauthorized(res)) return;
      if (!res.ok) { showError(`金額更新失敗：${res.status}`); return; }
      const body = await res.json();
      target.adjustedItemsTotalTwd = body.adjustedItemsTotalTwd;
      target.adjustedShippingTotalTwd = body.adjustedShippingTotalTwd;
      renderForms(allForms);
    });
  });

  wrapper.querySelectorAll(".js-apply-wholesale").forEach((button) => {
    button.addEventListener("click", async () => {
      const formId = Number(button.getAttribute("data-form-id"));
      if (!Number.isInteger(formId) || formId <= 0) return;
      if (!confirm("確定將此訂單金額改為批發價？將以商品批發價重新計算訂單總金額。")) return;
      hideError();
      button.disabled = true;
      const res = await apiFetch("/api/admin/requirements", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: formId, applyWholesale: true }),
      });
      if (handleUnauthorized(res)) return;
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        showError(data?.error || `套用批發價失敗：${res.status}`);
        button.disabled = false;
        return;
      }
      const body = await res.json();
      const target = allForms.find((f) => f.id === formId);
      if (target) target.adjustedItemsTotalTwd = body.adjustedItemsTotalTwd;
      renderForms(allForms);
    });
  });

  wrapper.querySelectorAll(".js-delete-form").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = Number(button.getAttribute("data-form-id") || "");
      if (!Number.isInteger(id) || id <= 0) return;
      if (!confirm(`確定刪除訂單 #${id}？此操作無法復原。`)) return;
      hideError();
      const res = await apiFetch(`/api/admin/requirements?id=${id}`, { method: "DELETE" });
      if (handleUnauthorized(res)) return;
      if (!res.ok) { showError(`刪除失敗：${res.status}`); return; }
      await loadForms();
    });
  });

  wrapper.querySelectorAll(".js-make-paylink").forEach((button) => {
    button.addEventListener("click", async () => {
      const formId = Number(button.getAttribute("data-form-id") || "");
      const defaultAmount = Number(button.getAttribute("data-amount") || "0");
      if (!Number.isInteger(formId) || formId <= 0) return;

      const defaultTitle = `訂單 #${formId} 收款`;
      const inputTitle = prompt("收款說明（帳單名稱）", defaultTitle);
      if (inputTitle === null) return; // 使用者取消

      const inputAmount = prompt("收款金額（NT$，後端為準）", String(defaultAmount));
      if (inputAmount === null) return;
      const amount = parseInt(inputAmount, 10);
      if (!Number.isInteger(amount) || amount < 1 || amount > 9999999) {
        alert("金額必須為 1 到 9,999,999 之間的整數");
        return;
      }

      hideError();
      button.disabled = true;
      try {
        const res = await apiFetch("/api/store-pay/orders", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: inputTitle.trim() || defaultTitle,
            amount,
            expiresInHours: 168, // 7 天
            requirementFormId: formId,
          }),
        });
        if (handleUnauthorized(res)) return;
        const data = await res.json();
        if (!res.ok || !data.ok) {
          showError(data.error || `產生收款連結失敗：${res.status}`);
          return;
        }
        // 顯示 payUrl 並提供複製，不 console.log
        const payUrl = data.payUrl || "";
        const copied = await navigator.clipboard.writeText(payUrl).then(() => true, () => false);
        const msgEl = document.createElement("p");
        msgEl.className = "meta";
        msgEl.style.cssText = "word-break:break-all;margin-top:6px;color:var(--admin-text-muted);";
        msgEl.textContent = payUrl;
        const card = button.closest(".admin-form-card");
        if (card) {
          const old = card.querySelector(".js-paylink-result");
          if (old) old.remove();
          msgEl.classList.add("js-paylink-result");
          button.insertAdjacentElement("afterend", msgEl);
        }
        alert(copied ? "收款連結已複製到剪貼簿！" : "收款連結：" + payUrl);
      } catch (e) {
        showError("產生收款連結失敗，請稍後重試");
      } finally {
        button.disabled = false;
      }
    });
  });
}

async function loadForms(append = false) {
  hideError();
  const offset = append ? nextOffset : 0;
  const res = await apiFetch(`/api/admin/requirements?limit=${PAGE_SIZE}&offset=${offset}`);
  if (handleUnauthorized(res)) return;
  if (!res.ok) { showError(`讀取失敗：${res.status}`); return; }
  const body = await res.json();
  const page = body.forms || [];
  allForms = append ? allForms.concat(page) : page;
  nextOffset = Number.isFinite(Number(body.nextOffset)) ? Number(body.nextOffset) : allForms.length;
  hasMoreForms = !!body.hasMore;
  renderFilterTabs();
  renderForms(allForms);
}

// 「載入更多」放在列表外的獨立容器 — renderForms 有「篩選後為空」的提前 return，
// 放在裡面會在還有舊訂單可載時被一起吃掉。
function renderLoadMore() {
  const el = document.getElementById("orders-load-more");
  if (!el) return;
  if (!hasMoreForms) {
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<button class="button secondary" type="button" id="orders-load-more-btn" style="width:100%;margin-top:12px;">載入更多訂單（已載入 ${allForms.length} 筆）</button>`;
  const btn = document.getElementById("orders-load-more-btn");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "載入中...";
    await loadForms(true);
  });
}

const STATS_PREFS_KEY = "vovosnap_order_stats_prefs";

// 統計只看「還沒出貨」的訂單最常用，預設勾這幾個
const STATS_STATUS_OPTIONS = [
  { value: "pending", label: "待處理", defaultOn: true },
  { value: "paid", label: "已付款", defaultOn: true },
  { value: "preparing", label: "待出貨", defaultOn: true },
  { value: "ordered", label: "已下單", defaultOn: true },
  { value: "shipped", label: "已出貨", defaultOn: false },
  { value: "completed", label: "已完成", defaultOn: false },
];

let lastStatsProducts = [];
let lastStatsMeta = null;

function loadStatsPrefs() {
  const fallback = {
    statuses: STATS_STATUS_OPTIONS.filter((o) => o.defaultOn).map((o) => o.value),
    pendingItemsOnly: false,
  };
  try {
    const raw = JSON.parse(localStorage.getItem(STATS_PREFS_KEY) || "null");
    if (!raw || !Array.isArray(raw.statuses)) return fallback;
    const valid = raw.statuses.filter((s) => STATS_STATUS_OPTIONS.some((o) => o.value === s));
    return { statuses: valid.length ? valid : fallback.statuses, pendingItemsOnly: raw.pendingItemsOnly === true };
  } catch {
    return fallback;
  }
}

function readStatsForm() {
  const statuses = Array.from(document.querySelectorAll(".js-stats-status:checked")).map((el) => el.value);
  const pendingItemsOnly = !!document.getElementById("stats-pending-items-only")?.checked;
  return { statuses, pendingItemsOnly };
}

function renderStatsPanel() {
  const wrapper = document.getElementById("stats-content");
  if (!wrapper) return;
  const prefs = loadStatsPrefs();

  const statusChecks = STATS_STATUS_OPTIONS.map((o) => {
    const checked = prefs.statuses.includes(o.value) ? " checked" : "";
    return `<label class="stats-check"><input type="checkbox" class="js-stats-status" value="${o.value}"${checked} /><span>${o.label}</span></label>`;
  }).join("");

  wrapper.innerHTML = `
    <div class="stats-helper">
      <p class="stats-field-label">要統計的訂單狀態</p>
      <div class="stats-checks">${statusChecks}</div>
      <label class="stats-check stats-check-wide"><input type="checkbox" id="stats-pending-items-only"${prefs.pendingItemsOnly ? " checked" : ""} /><span>只算品項狀態為「待處理」的商品（已標記完成的不算）</span></label>
      <div class="stats-actions">
        <button class="button primary" id="btn-run-stats">統計</button>
        <button class="button secondary" id="btn-copy-stats" disabled>複製叫貨清單</button>
      </div>
      <div id="stats-result"><p class="meta">勾選訂單狀態後按「統計」，會加總所有符合的訂單（不用先載入全部訂單）。</p></div>
      <div class="stats-mark">
        <button class="button secondary" id="btn-mark-ordered" disabled>標記已叫貨</button>
        <p class="meta" id="stats-mark-hint">叫完貨後按「標記已叫貨」，這次統計到的品項會改為「已完成」，下次只會算到追加的數量。需先勾選「只算品項狀態為待處理的商品」再統計。</p>
      </div>
    </div>
  `;

  const runBtn = document.getElementById("btn-run-stats");
  const copyBtn = document.getElementById("btn-copy-stats");
  const resultEl = document.getElementById("stats-result");
  const markBtn = document.getElementById("btn-mark-ordered");
  const markHint = document.getElementById("stats-mark-hint");

  const runStats = async () => {
    const { statuses, pendingItemsOnly } = readStatsForm();
    if (statuses.length === 0) {
      resultEl.innerHTML = `<p class="meta">請至少勾選一種訂單狀態。</p>`;
      return;
    }
    localStorage.setItem(STATS_PREFS_KEY, JSON.stringify({ statuses, pendingItemsOnly }));
    runBtn.disabled = true;
    runBtn.textContent = "統計中...";
    copyBtn.disabled = true;
    markBtn.disabled = true;
    lastStatsMeta = null;
    try {
      const params = new URLSearchParams({ statuses: statuses.join(","), pendingItemsOnly: pendingItemsOnly ? "1" : "0" });
      const res = await apiFetch(`/api/admin/requirements/stats?${params}`);
      if (handleUnauthorized(res)) return;
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        resultEl.innerHTML = `<p class="meta">統計失敗：${escapeStatsHtml(body.error || res.status)}</p>`;
        return;
      }
      lastStatsProducts = groupStatsRows(body.rows);
      const totalQty = lastStatsProducts.reduce((sum, item) => sum + item.qty, 0);
      lastStatsMeta = { statuses, pendingItemsOnly, maxItemId: Number(body.maxItemId) || 0, totalQty };
      resultEl.innerHTML = buildStatsHtml(lastStatsProducts, body.orderCount);
      applyProductImageFallback(resultEl);
      copyBtn.disabled = lastStatsProducts.length === 0;
      markBtn.disabled = !(pendingItemsOnly && totalQty > 0 && lastStatsMeta.maxItemId > 0);
    } catch {
      resultEl.innerHTML = `<p class="meta">統計失敗，請檢查網路後再試一次。</p>`;
    } finally {
      runBtn.disabled = false;
      runBtn.textContent = "統計";
    }
  };

  // 條件一改，上次的統計結果就不能拿來標記
  wrapper.querySelectorAll(".js-stats-status, #stats-pending-items-only").forEach((el) => {
    el.addEventListener("change", () => { markBtn.disabled = true; });
  });

  markBtn.addEventListener("click", async () => {
    const meta = lastStatsMeta;
    if (!meta || !meta.pendingItemsOnly || !meta.maxItemId) return;
    const ok = window.confirm(`確定將這次統計的 ${meta.totalQty} 件商品標記為已叫貨？\n\n這些品項會改為「已完成」，下次統計只會算到之後追加的數量。統計之後才下的新訂單不會被標記。`);
    if (!ok) return;
    markBtn.disabled = true;
    markBtn.textContent = "標記中...";
    try {
      const res = await apiFetch("/api/admin/requirements/stats", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ statuses: meta.statuses, maxItemId: meta.maxItemId }),
      });
      if (handleUnauthorized(res)) return;
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        markHint.textContent = `標記失敗：${body.error || res.status}`;
        markBtn.disabled = false;
        return;
      }
      await runStats();
      markHint.textContent = `已將 ${body.updated} 筆品項標記為已叫貨。上方為目前尚未叫貨的數量。`;
      refreshOrders();
    } catch {
      markHint.textContent = "標記失敗，請檢查網路後再試一次。";
      markBtn.disabled = false;
    } finally {
      markBtn.textContent = "標記已叫貨";
    }
  });

  runBtn.addEventListener("click", runStats);

  copyBtn.addEventListener("click", () => {
    if (!lastStatsProducts.length) return;
    navigator.clipboard.writeText(formatStatsText(lastStatsProducts)).then(() => {
      const orig = copyBtn.textContent;
      copyBtn.textContent = "已複製！";
      setTimeout(() => { copyBtn.textContent = orig; }, 1500);
    });
  });
}

function escapeStatsHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildStatsHtml(products, orderCount) {
  if (!products || products.length === 0) return `<p class="meta">沒有符合條件的商品。</p>`;
  const totalItems = products.reduce((sum, item) => sum + item.qty, 0);
  const rows = products.map((item, i) => {
    const name = escapeStatsHtml(item.name);
    const imageUrl = withProductImageFallback(item.imageUrl);
    const detailUrl = productDetailUrl(item.code);
    const imageHtml = `<img class="stats-thumb" src="${escapeStatsHtml(imageUrl)}" alt="${name}" data-fallback="product" />`;
    const nameHtml = detailUrl
      ? `<a class="stats-product-link" href="${detailUrl}">${imageHtml}<span>${name}</span></a>`
      : `<span class="stats-product-link">${imageHtml}<span>${name}</span></span>`;
    const productRow = `<tr class="stats-product-row"><td class="stats-rank">${i + 1}</td><td class="stats-product-cell">${nameHtml}</td><td class="stats-qty">x ${item.qty}</td></tr>`;
    if (!hasVariantBreakdown(item)) return productRow;
    const variantRows = item.variants.map((v) => {
      const label = v.name ? escapeStatsHtml(v.name) : `<span class="stats-variant-empty">${NO_VARIANT_LABEL}</span>`;
      return `<tr class="stats-variant-row"><td></td><td class="stats-variant-name">${label}</td><td class="stats-variant-qty">x ${v.qty}</td></tr>`;
    }).join("");
    return productRow + variantRows;
  }).join("");
  return `
    <p class="stats-summary">共 <strong>${Number(orderCount) || 0}</strong> 筆訂單、<strong>${products.length}</strong> 種商品，合計 <strong>${totalItems}</strong> 件</p>
    <table class="stats-table">
      <thead><tr><th>#</th><th>商品名稱／規格</th><th>數量</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

export function refreshOrders() {
  loadForms();
}

let statsInitialized = false;

export function initOrders() {
  loadForms();

  const searchInput = document.getElementById("order-search-input");
  if (searchInput) {
    searchInput.value = searchQuery;
    searchInput.addEventListener("input", () => {
      searchQuery = searchInput.value;
      renderFilterTabs();
      renderForms(allForms);
    });
  }

  const toggle = document.getElementById("orders-stats-toggle");
  const label = document.getElementById("orders-mode-label");
  const listView = document.getElementById("orders-list-view");
  const statsView = document.getElementById("orders-stats-view");

  if (toggle) {
    toggle.addEventListener("change", () => {
      const isStats = toggle.checked;
      label.textContent = isStats ? "切換至訂單管理" : "切換至統計小幫手";
      listView.classList.toggle("hidden", isStats);
      statsView.classList.toggle("hidden", !isStats);
      if (isStats && !statsInitialized) {
        statsInitialized = true;
        renderStatsPanel();
      }
    });
  }
}
