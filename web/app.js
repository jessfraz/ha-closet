"use strict";

import { inventorySearch, shell } from "./shell.js?v=__HA_APP_ASSET_ID__";
import { createAppNavigation, createFilterToolbar, createImageLoader, createStatusBadge, dismissOnBackdrop, isPlainNavigationClick, revealCurrentView, setNotice } from "./app-kit.js?v=__HA_KIT_ASSET_ID__";

import { TrackingController } from "./tracking.js?v=__HA_APP_ASSET_ID__";
import { AnalyticsController } from "./analytics.js?v=__HA_APP_ASSET_ID__";

// The token belongs to this tab only. The JSON file, not this UI, owns the catalog.
const byId = (id) => document.getElementById(id);
let token = null;
let system = null;
let view = "inventory";
let nextPage = null;
let listAbort = null;
let listRevision = 0;
let listLoading = false;
let pageObserver = null;
let autoPagingPaused = false;
let listAutomatic = false;
let todayRevision = 0;
let pollTimer = null;
let pollDeadline = 0;
let todayDraft = false;
let lastToday = null;
let pendingGeneration = null;
const items = new Map();
const inventoryCards = new Map();
// Complete groups carry partial purchases; they must not satisfy getItem's cache.
const inventoryCopies = new Map();
const sourceLabels = new Map();
const filterFields = [["q", "search"], ["brand", "brand"], ["category", "category"], ["source", "source"], ["ready_to_wear", "ready"], ["status", "tracking-status"], ["area", "tracking-area"]];
let appliedFilters = Object.fromEntries(filterFields.map(([key]) => [key, ""]));
let selectedItemId = null;
let selectedVariantId = null;
let detailAbort = null;
let detailRevision = 0;
let detailClosePending = false;
let detailOpener = null;
let locationInitialized = false;
const routeViews = ["inventory", "today", "analytics", "tags", "tracking-settings"];
const routeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/;
const home = { view: "inventory", days: 90 };
let lastLegacyUrl = "";

function formatRoute(route) {
  let path = `/${route.view}`;
  if (route.view === "analytics" && route.days !== 90) path += `/${route.days}`;
  if (route.itemId) path += `/item/${route.itemId}`;
  if (route.variantId) path += `/variant/${route.variantId}`;
  return path === "/inventory" ? "/" : path;
}

function parseRoute(path) {
  if (path === "/") return home;
  const [next, ...parts] = path.slice(1).split("/");
  if (!routeViews.includes(next)) return null;
  const days = next === "analytics" && ["30", "90", "365"].includes(parts[0]) ? Number(parts.shift()) : 90;
  if (!parts.length) return { view: next, days };
  const [kind, id] = parts;
  if (parts.length !== 2 || !routeId.test(id) || !["item", "variant"].includes(kind)) return null;
  return { view: next, days, [kind === "item" ? "itemId" : "variantId"]: id };
}

function legacyPath(path, url) {
  const params = url.searchParams;
  if (path !== "/" || !["closet_view", "closet_item", "closet_variant"].some(key => params.has(key))) return path;
  const next = params.get("closet_view");
  const item = params.get("closet_item");
  const variant = params.get("closet_variant");
  const day = params.get("closet_days");
  return formatRoute({
    view: routeViews.includes(next) ? next : "inventory",
    days: ["30", "90", "365"].includes(day) ? Number(day) : 90,
    itemId: routeId.test(item || "") ? item : null,
    variantId: !item && routeId.test(variant || "") ? variant : null,
  });
}

const navigation = createAppNavigation({
  scope: "closet", parse: parseRoute, format: formatRoute,
  fallback: (path) => {
    const next = path.split("/")[1];
    return routeViews.includes(next) ? { view: next, days: 90 } : home;
  },
  readLocal: (url) => legacyPath(url.hash.startsWith("#/") ? url.hash.slice(1) : "/", url),
  readParent: legacyPath,
  render: applyRoute,
  onHostChange: updateRouteLinks,
});

function updateRouteLinks() {
  for (const name of routeViews) byId(`${name}-tab`).href = navigation.url({ view: name, days: 90 });
  document.querySelector(".wordmark").href = navigation.url(home);
}

class APIError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function notice(message = "") {
  setNotice(byId("notice"), message);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const inventoryFilters = createFilterToolbar(byId("inventory-filter-options"), {
  clear: byId("clear-inventory-filters"),
  onClear() {
    byId("search").focus();
    restoreFilters(Object.fromEntries(filterFields.map(([key]) => [key, ""])));
    applyFilters();
  },
  onRemove(key) {
    const search = byId("search");
    const draft = search.value;
    const keepDraft = draft.trim() !== appliedFilters.q;
    navigate({ ...appliedFilters, [key]: "" }, null, { nextView: "inventory" });
    if (keepDraft) search.value = draft;
  },
});

function updateFilterToolbar(filters) {
  const active = [];
  for (const [key, id] of filterFields) {
    const value = filters[key];
    if (!value) continue;
    const field = byId(id);
    const label = field.labels[0].textContent.trim();
    const display = id === "source" ? sourceLabels.get(value) || value : field.selectedOptions?.[0]?.label || value;
    active.push({ id: key, label: `${label}: ${display}` });
  }
  inventoryFilters.update(active);
  inventorySearch?.setActive(active.length > 0);
}

function restoreFilters(filters) {
  for (const [key, id] of filterFields) {
    const control = byId(id);
    if (id !== "search" && filters[key] && ![...control.options].some((option) => option.value === filters[key])) {
      control.add(new Option(id === "category" ? categoryLabel(filters[key]) : sourceLabels.get(filters[key]) || filters[key], filters[key]));
    }
    control.value = filters[key];
  }
  updateFilterToolbar(filters);
}

function applyRoute(route, opener) {
  if (!system) return;
  const current = new URL(navigation.prefix ? window.parent.location.href : location.href);
  const previousFilters = appliedFilters;
  const legacyKeys = [...filterFields.map(([key]) => `closet_${key}`), "closet_item", "closet_variant", "closet_view", "closet_days"];
  if (current.href !== lastLegacyUrl && legacyKeys.some(key => current.searchParams.has(key))) {
    lastLegacyUrl = current.href;
    appliedFilters = Object.fromEntries(filterFields.map(([key]) => [key, current.searchParams.get(`closet_${key}`) || ""]));
    restoreFilters(appliedFilters);
    navigation.go(route, { replace: true });
  }
  const first = !locationInitialized;
  const viewChanged = route.view !== view;
  const rangeChanged = route.days !== analytics.days;
  analytics.setRange(route.days);
  const itemId = route.itemId ?? null;
  const variantId = route.variantId ?? null;
  const itemChanged = itemId !== selectedItemId || variantId !== selectedVariantId;
  selectedItemId = itemId;
  selectedVariantId = variantId;
  locationInitialized = true;
  detailClosePending = false;
  if (first || viewChanged) showView(route.view);
  else if (rangeChanged) updateRouteLinks();
  if (first || previousFilters !== appliedFilters) void loadInventory();
  if (first || itemChanged) void loadDetail(itemId, variantId, opener);
  if (view === "analytics" && (first || viewChanged || rangeChanged)) void analytics.load();
}

function navigate(filters, itemId, { replace = false, nextView = view, days = analytics.days } = {}) {
  const changed = filterFields.some(([key]) => filters[key] !== appliedFilters[key]);
  if (changed) {
    appliedFilters = filters;
    restoreFilters(filters);
  }
  const result = navigation.go({ view: nextView, days, itemId }, { replace });
  if (changed && system) void loadInventory();
  return result;
}

function applyFilters() {
  const filters = Object.fromEntries(filterFields.map(([key, id]) => [key, key === "q" ? byId(id).value.trim() : byId(id).value]));
  const unchanged = filterFields.every(([key]) => filters[key] === appliedFilters[key]);
  navigate(filters, null, { nextView: "inventory" });
  if (unchanged) void loadInventory();
}

function closeDetail() {
  if ((!selectedItemId && !selectedVariantId) || detailClosePending) return;
  detailClosePending = true;
  navigation.backTo({ view, days: analytics.days });
}

async function request(path, options = {}) {
  const headers = new Headers(options.headers);
  headers.set("X-Closet-Request", "1");
  headers.set("Accept", "application/json");
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (options.body !== undefined) headers.set("Content-Type", "application/json");
  let response;
  let text;
  try {
    response = await fetch(new URL(path, document.baseURI), {
      ...options,
      headers,
      redirect: "error",
      credentials: "same-origin",
    });
    text = await response.text();
  } catch (error) {
    if (error.name !== "AbortError" && system) shell.setStatus("App connection lost", "error");
    throw error;
  }
  if (system) shell.setStatus(response.status === 401 ? "App authorization expired" : "App connected", response.status === 401 ? "error" : "ok");
  if (text.length > 8 * 1024 * 1024) throw new APIError(response.status, "response_too_large");
  let data = null;
  if (text) {
    try { data = JSON.parse(text); }
    catch { throw new APIError(response.status, "invalid_response"); }
  }
  if (!response.ok) {
    const code = object(data) && typeof data.error_code === "string" ? data.error_code : object(data) && typeof data.code === "string" ? data.code : "request_failed";
    throw new APIError(response.status, code);
  }
  return data;
}

function errorMessage(error) {
  if (error instanceof APIError) {
    if (error.status === 401) return "The connection is no longer authorized. Reload Closet to reconnect.";
    if (error.status === 403) return "This action needs owner or Home Assistant administrator access.";
    if (error.code === "tracking_revision_conflict") return "Tracking changed elsewhere. Refresh and review the current state before trying again.";
    if (error.code === "reader_capabilities_unavailable") return "Connect this reader and read its supported settings before requesting power or dwell changes.";
    if (error.code === "borrow_unsupported") return "This reader cannot pause a monitored position for enrollment. Add a dedicated enrollment position in Tracking settings.";
    if (error.code === "reader_cleanup_required") return "Disable the reader and wait for its settings to be restored before removing it or importing tracking data.";
    if (["history_would_be_lost", "history_conflict", "coverage_history_conflict"].includes(error.code)) return "This backup would erase newer history. Use a current export or restore it to an empty installation.";
    if (error.code === "simulation_isolation") return "Simulator evidence cannot be used for live tracking.";
    if (error.code === "page_invalidated") return "The inventory changed while paging. Refresh to start from the current catalog.";
    if (error.status === 409) return "Another request is in progress or the inventory changed. Read the current state before trying again.";
    if (error.status === 503) return "Closet or one of its configured services is unavailable.";
  }
  return "The request did not complete. Refresh to read the current state.";
}

function safeLink(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function nativePreviewURL(value, size) {
  const url = new URL(value);
  if (url.search || !/^\/api\/image\/serve\/[a-f0-9]{32}\/original$/.test(url.pathname)) return value;
  url.pathname = url.pathname.replace(/original$/, `${size}x${size}`);
  return url.href;
}

const photos = createImageLoader();

function croppedPhoto(image, crop) {
  const units = 10000;
  const viewport = element("div", "photo-crop");
  viewport.style.setProperty("--crop-aspect", String(image.naturalWidth * crop.width / (image.naturalHeight * crop.height)));
  image.style.width = `${100 * units / crop.width}%`;
  image.style.height = `${100 * units / crop.height}%`;
  image.style.left = `${-100 * crop.x / crop.width}%`;
  image.style.top = `${-100 * crop.y / crop.height}%`;
  viewport.append(image);
  return viewport;
}

function photo(item, index = 0, presentation = "card", onError) {
  const reference = Array.isArray(item.images) ? item.images[index] : null;
  const url = object(reference) ? safeLink(reference.url) : null;
  const crop = object(reference?.crop) ? reference.crop : null;
  const detail = presentation === "detail";
  // A tight garment crop needs original pixels, even at thumbnail size.
  const galleryThumbnail = presentation === "gallery-thumbnail";
  const size = galleryThumbnail || presentation === "thumbnail" ? 256 : 512;
  const source = url && !detail && !crop ? nativePreviewURL(url, size) : url;
  const frame = photos.frame({
    source, fallbackUrl: source !== url ? url : undefined,
    alt: galleryThumbnail ? "" : item.name || "Item",
    eager: detail || presentation === "first",
    emptyText: "No photo", errorText: "Photo unavailable", onError,
    present: crop ? image => croppedPhoto(image, crop) : undefined,
  });
  frame.className = "photo";
  return frame;
}

// Native selects keep their keyboard and touch behavior. When a selected label
// cannot fit, repeat its full text below the control rather than hiding meaning
// behind an ellipsis or relying on a hover tooltip.
function readableSelectValues() {
  const measure = document.createElement("canvas").getContext("2d");
  let frame = 0;
  function refresh() {
    frame = 0;
    if (!measure) return;
    for (const select of document.querySelectorAll("select")) {
      if (!select.getClientRects().length) continue;
      const sibling = select.nextElementSibling;
      const existing = sibling?.classList.contains("select-value") ? sibling : null;
      const text = select.selectedOptions[0]?.textContent || "";
      const style = getComputedStyle(select);
      // The system stack uses font features that cannot be serialized in
      // the font shorthand. An empty assignment leaves canvas at 10px.
      measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      // App Kit draws its chevron inside the trailing padding. Only native
      // appearance (including forced colors) reserves additional arrow space.
      const arrow = style.appearance === "none" ? 0 : 24;
      const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - arrow;
      if (select.dataset.fullValue === "described" || measure.measureText(text).width <= available) {
        existing?.remove();
      } else {
        const full = existing || element("span", "select-value");
        // The native selected option already exposes the complete accessible
        // value. Avoid changing the field's accessible name or reading it twice.
        full.setAttribute("aria-hidden", "true");
        if (full.textContent !== text) full.textContent = text;
        if (!existing) select.after(full);
      }
    }
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(refresh); }
  const mutations = new MutationObserver(schedule);
  const resize = new ResizeObserver(schedule);
  return {
    start() {
      mutations.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["hidden", "open", "selected"] });
      resize.observe(document.documentElement);
      document.addEventListener("change", schedule);
      schedule();
    },
    stop() {
      mutations.disconnect(); resize.disconnect();
      document.removeEventListener("change", schedule);
      cancelAnimationFrame(frame); frame = 0;
    },
  };
}

function sourceOf(item) {
  if (object(item.shop) && typeof item.shop.id === "string") return `shop:${item.shop.id}`;
  if (typeof item.purchase_source === "string") return `purchase:${item.purchase_source}`;
  return null;
}

function sourceLabel(item) {
  const source = sourceOf(item);
  if (source === null) return null;
  if (sourceLabels.has(source)) return sourceLabels.get(source);
  if (object(item.shop) && item.shop.label) return item.shop.label;
  if (item.purchase_source === "self_bought") return "Self-bought";
  return item.purchase_source || null;
}

function categoryLabel(value) {
  return typeof value === "string" ? value.split(".").map((part) => part.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())).join(" / ") : "";
}

function filterFromBadge(field, value, label) {
  for (const [, id] of filterFields) byId(id).value = "";
  const select = byId(field);
  if (![...select.options].some((option) => option.value === value)) select.add(new Option(label, value));
  select.value = value;
  applyFilters();
  if (inventorySearch) {
    inventorySearch.setOpen(true);
    byId("clear-inventory-filters").focus();
  }
}

function filterBadge(field, value, label, accessibleLabel) {
  const button = element("button", `item-badge ${field}-badge`);
  button.type = "button";
  button.setAttribute("aria-label", accessibleLabel);
  button.title = accessibleLabel;
  if (field === "source") button.append(createStatusBadge(label));
  else button.textContent = label;
  button.addEventListener("click", () => filterFromBadge(field, value, label));
  return button;
}

function recordRoute(link) {
  const { closetItemId: itemId, closetVariantId: variantId } = link.dataset;
  return { view, days: analytics.days, itemId, variantId };
}

function recordLink(className, label, id, variant = false) {
  const link = element("a", className, label);
  link.dataset.closetRecord = "";
  link.dataset[variant ? "closetVariantId" : "closetItemId"] = id;
  navigation.bindLink(link, () => recordRoute(link));
  return link;
}

function safetyWorkBadge() {
  const badge = createStatusBadge("Safety work only");
  badge.classList.add("usage-badge");
  return badge;
}

function itemCard(item, compact = false, presentation = "card", variantId = null) {
  const card = element("article", compact ? "item-piece" : "item-card");
  card.dataset.catalogId = item.id;
  const brand = item.brand && filterBadge("brand", item.brand, item.brand, `Show all items by ${item.brand}`);
  const link = recordLink(compact ? "item-open item-name" : "item-open", null, variantId || item.id, Boolean(variantId));
  link.setAttribute("aria-label", variantId ? `View all copies of ${item.name}` : `View ${item.name}`);
  if (variantId) card.dataset.variantId = variantId;
  const image = photo(item, 0, presentation);
  if (compact) {
    card.append(image);
    if (brand) card.append(brand);
    link.textContent = item.name;
  } else {
    link.append(image, element("span", "item-name", item.name));
  }
  const metadata = [item.size, item.color].filter((value) => value !== null && value !== undefined && value !== "");
  const reference = Array.isArray(item.images) ? item.images[0] : null;
  const description = [item.brand];
  if (!compact) description.push(...metadata);
  if (object(reference) && reference.notes) description.push(reference.notes);
  link.setAttribute("aria-description", description.filter(Boolean).join(" · "));
  card.append(link);
  if (!compact && metadata.length) card.append(element("span", "item-meta", metadata.join(" · ")));
  if (object(reference) && reference.notes) card.append(element("span", "image-note", reference.notes));
  if (item.usage?.kind === "safety_work_only") card.append(safetyWorkBadge());
  const trackingBadge = tracking.badge(item);
  if (trackingBadge) card.append(trackingBadge);
  const badges = element("div", "item-badges");
  if (!compact && brand) badges.append(brand);
  const source = sourceOf(item);
  const label = sourceLabel(item);
  if (source !== null && label !== null) {
    sourceLabels.set(source, label);
    badges.append(filterBadge("source", source, label, `Show all items from ${label}`));
  }
  if (badges.childElementCount) card.append(badges);
  return card;
}

function pieceCount(quantity) {
  return Number.isInteger(quantity) ? `${quantity} ${quantity === 1 ? "piece" : "pieces"}` : "Quantity not recorded";
}

function purchaseCount(count) {
  return `${count} ${count === 1 ? "purchase" : "purchases"}`;
}

function copiesContext() {
  return ["source", "ready_to_wear", "status", "area"].some((key) => appliedFilters[key]);
}

function copyList(item, copies, detailed = false) {
  const list = element("ol", "item-copies");
  list.setAttribute("aria-label", `Purchases of ${item.name}`);
  const sizes = new Map();
  for (const copy of copies) {
    if (!sizes.has(copy.size || null)) sizes.set(copy.size || null, []);
    sizes.get(copy.size || null).push(copy);
  }
  for (const [size, purchases] of sizes) {
    const sizeRow = element("li", "size-group");
    const quantity = purchases.every((copy) => Number.isInteger(copy.quantity)) ? purchases.reduce((total, copy) => total + copy.quantity, 0) : null;
    const heading = element("div", "size-heading");
    if (size) heading.append(element("span", "", `Size ${size}`));
    heading.append(element("span", "copy-quantity", pieceCount(quantity)));
    sizeRow.append(heading);
    const rows = element("ol", "size-purchases");
    for (const copy of purchases) {
      const row = element("li", "item-copy");
      row.dataset.catalogId = copy.id;
      row.dataset.copyId = copy.id;
      const actions = element("div", "copy-actions");
      const source = sourceOf(copy), label = sourceLabel(copy);
      const open = recordLink("copy-open", "View copy ›", copy.id);
      const index = copies.indexOf(copy) + 1;
      open.setAttribute("aria-label", `View ${copy.name || item.name}${size ? `, size ${size}` : ""}${label ? `, from ${label}` : ""}, purchase ${index}`);
      open.setAttribute("aria-description", [size ? `Size ${size}` : null, Number.isInteger(copy.quantity) ? `Quantity ${copy.quantity}` : "Quantity unknown", label].filter(Boolean).join(" · "));
      actions.append(open);
      if (source !== null && label !== null) {
        const badge = filterBadge("source", source, label, `Show all items from ${label}`);
        if (appliedFilters.source === source) { badge.classList.add("source-match"); badge.setAttribute("aria-pressed", "true"); }
        actions.append(badge);
      }
      // A size total may span purchases. Keep the quantity of each acquisition
      // explicit without turning a multi-piece purchase into invented records.
      if (purchases.length > 1 || copy.quantity === null) row.append(element("p", "copy-quantity", pieceCount(copy.quantity)));
      if (detailed) {
        const facts = element("dl", "purchase-facts");
        for (const [label, value] of purchaseFacts(copy).filter(([label]) => label !== "Source")) {
          if (value !== null && value !== undefined && value !== "") facts.append(element("dt", "", label), element("dd", "", value));
        }
        if (facts.childElementCount) row.append(facts);
      }
      if (copy.usage?.kind === "safety_work_only") row.append(safetyWorkBadge());
      const badge = tracking.badge(copy);
      if (badge) row.append(badge);
      row.append(actions);
      rows.append(row);
    }
    sizeRow.append(rows);
    list.append(sizeRow);
  }
  return list;
}

function renderCopies(card, item, group) {
  card.querySelector(":scope > .owned-count")?.remove();
  card.querySelector(":scope > .item-copies")?.remove();
  card.querySelector(":scope > .copies-context")?.remove();
  card.querySelector(":scope > .usage-badge")?.remove();
  card.append(element("p", "owned-count", `${pieceCount(group.quantity)} · ${purchaseCount(group.copies.length)}`));
  if (copiesContext()) card.append(element("p", "muted copies-context", "All purchases shown"));
  for (const copy of group.copies) inventoryCopies.set(copy.id, copy);
  card.append(copyList(item, group.copies));
}

function inventoryCard(item, group, first) {
  const key = group ? `variant:${group.identity.variant_id}` : `item:${item.id}`;
  const grouped = group && (group.copies.length > 1 || group.quantity > 1);
  const existing = inventoryCards.get(key);
  if (existing) {
    // Group summaries contain every active purchase, including later pages.
    // Repeated rows must not replace a focused card or count its copies twice.
    if (grouped && existing.summary !== JSON.stringify(group)) {
      renderCopies(existing.card, existing.item, group);
      existing.summary = JSON.stringify(group);
    }
    return existing.card;
  }
  const card = itemCard(item, false, first ? "first" : "card", group?.identity.variant_id);
  if (grouped) {
    card.querySelector(":scope > .tracking-pill")?.remove();
    const filters = card.querySelector(":scope > .item-badges");
    filters?.querySelector(".source-badge")?.remove();
    if (filters && !filters.childElementCount) filters.remove();
    const metadata = card.querySelector(":scope > .item-meta");
    if (metadata) { metadata.textContent = item.color || ""; metadata.hidden = !item.color; }
    const reference = Array.isArray(item.images) ? item.images[0] : null;
    card.querySelector(".item-open").setAttribute("aria-description", [item.brand, item.color, object(reference) ? reference.notes : null].filter(Boolean).join(" · "));
    renderCopies(card, item, group);
  }
  inventoryCards.set(key, { card, item, summary: group ? JSON.stringify(group) : null });
  return card;
}

function fillOptions(select, values, allLabel, label = (value) => value) {
  const selected = select.value;
  const options = [new Option(allLabel, "")];
  for (const value of values) if (typeof value === "string") options.push(new Option(label(value), value));
  if (selected && !values.includes(selected)) options.push(new Option(label(selected), selected));
  select.replaceChildren(...options);
  select.value = selected;
}

function fillSources(facets) {
  const select = byId("source");
  let selected = select.value;
  const options = [];
  for (const facet of facets) {
    if (!object(facet) || typeof facet.source !== "string" || typeof facet.label !== "string" || !Number.isInteger(facet.count) || facet.count < 0) throw new APIError(200, "invalid_response");
    sourceLabels.set(facet.source, facet.label);
    options.push(new Option(`${facet.label} (${facet.count})`, facet.source));
  }
  if (selected && !facets.some((facet) => facet.source === selected)) {
    const label = sourceLabels.get(selected) || selected;
    options.push(new Option(`${label} (0)`, selected));
  }
  options.sort((left, right) => left.label.localeCompare(right.label));
  select.replaceChildren(new Option("All sources", ""), ...options);
  select.value = selected;
}

function stopAutoPaging() {
  pageObserver?.disconnect();
  pageObserver = null;
}

function observeNextPage() {
  stopAutoPaging();
  if (view !== "inventory" || !system || document.hidden || listLoading || autoPagingPaused || !nextPage || typeof IntersectionObserver !== "function") return;
  const revision = listRevision;
  const observer = new IntersectionObserver((entries) => {
    if (pageObserver !== observer || revision !== listRevision || !entries.some((entry) => entry.isIntersecting)) return;
    stopAutoPaging();
    void loadInventory(true, { automatic: true });
  }, { rootMargin: "240px 0px" });
  pageObserver = observer;
  observer.observe(byId("page-sentinel"));
}

async function loadInventory(append = false, { automatic = false } = {}) {
  if (append && (!nextPage || listLoading)) return;
  const more = byId("load-more");
  const moveFocus = !automatic && append && document.activeElement === more;
  stopAutoPaging();
  listAbort?.abort();
  const controller = new AbortController();
  listAbort = controller;
  const revision = ++listRevision;
  listLoading = true;
  listAutomatic = automatic;
  if (!append) autoPagingPaused = false;
  const query = new URLSearchParams({ limit: "50" });
  if (append) {
    // The cursor carries the applied filters, not any unsubmitted search text.
    query.set("page_token", nextPage);
  } else {
    for (const [key] of filterFields) {
      const value = appliedFilters[key];
      if (value) query.set(key, value);
    }
  }
  if (!append) { nextPage = null; more.hidden = true; byId("page-sentinel").hidden = true; }
  more.setAttribute("aria-disabled", "true");
  more.setAttribute("aria-busy", "true");
  more.textContent = "Loading more…";
  try {
    const data = await request(`v1/items?${query}`, { signal: controller.signal });
    if (revision !== listRevision) return;
    if (!object(data) || !Array.isArray(data.items) || !object(data.facets) || !Array.isArray(data.facets.sources) || !Number.isInteger(data.total)) throw new APIError(200, "invalid_response");
    fillSources(data.facets.sources);
    const groups = new Map();
    if (data.variant_groups !== undefined && !Array.isArray(data.variant_groups)) throw new APIError(200, "invalid_response");
    for (const group of data.variant_groups || []) {
      if (!object(group) || !object(group.identity) || typeof group.identity.variant_id !== "string" || !Array.isArray(group.copies) || !group.copies.length || !(group.quantity === null || Number.isInteger(group.quantity))) throw new APIError(200, "invalid_response");
      for (const copy of group.copies) if (!object(copy) || typeof copy.id !== "string") throw new APIError(200, "invalid_response");
      groups.set(group.identity.variant_id, group);
    }
    if (!append) { byId("item-grid").replaceChildren(); inventoryCards.clear(); inventoryCopies.clear(); }
    let firstAddedButton = null;
    let existingButton = null;
    for (const item of data.items) {
      if (!object(item) || typeof item.id !== "string" || typeof item.name !== "string") throw new APIError(200, "invalid_response");
      items.set(item.id, item);
      const group = typeof item.identity?.variant_id === "string" ? groups.get(item.identity.variant_id) : null;
      if (item.identity && !group) throw new APIError(200, "invalid_response");
      const card = inventoryCard(item, group, !append && firstAddedButton === null);
      if (card.isConnected) { existingButton ||= card.querySelector(".item-open"); continue; }
      firstAddedButton ||= card.querySelector(".item-open");
      byId("item-grid").append(card);
    }
    nextPage = typeof data.next_page === "string" ? data.next_page : null;
    autoPagingPaused = false;
    more.hidden = nextPage === null;
    byId("page-sentinel").hidden = nextPage === null;
    if (moveFocus && nextPage === null && [document.body, more].includes(document.activeElement)) (firstAddedButton || existingButton)?.focus();
    byId("inventory-empty").hidden = data.total !== 0;
    byId("inventory-empty").querySelector("h2").textContent = data.scope_total === 0 ? "No items yet" : "No matching items";
    byId("inventory-empty").querySelector("p").textContent = data.scope_total === 0 ? "Sync a TOML catalog to fill the closet." : "Try another search or clear the filters.";
    byId("inventory-count").textContent = `${data.total} ${data.total === 1 ? "item" : "items"}${data.total !== data.scope_total ? ` · ${data.scope_total} in inventory` : ""}`;
    fillOptions(byId("brand"), data.facets.brands || [], "All brands");
    fillOptions(byId("category"), data.facets.categories || [], "All categories", categoryLabel);
    updateFilterToolbar(appliedFilters);
    notice();
  } catch (error) {
    if (error.name !== "AbortError" && revision === listRevision) {
      const previous = byId("item-grid").childElementCount ? " The previous inventory result is still shown." : "";
      autoPagingPaused = true;
      notice(errorMessage(error) + previous + (automatic ? " Use Load more to try again." : ""));
    }
  } finally {
    if (revision === listRevision) {
      listLoading = false;
      listAutomatic = false;
      more.removeAttribute("aria-disabled");
      more.removeAttribute("aria-busy");
      more.textContent = "Load more";
      if (moveFocus && nextPage !== null && document.activeElement === document.body) more.focus();
      observeNextPage();
    }
  }
}

function openDetail(item) {
  navigate(appliedFilters, item.id);
}

async function loadDetail(itemId, variantId = null, opener = null) {
  detailAbort?.abort();
  const revision = ++detailRevision;
  const dialog = byId("detail");
  // The tracking controller owns one exact-purchase detail root at a time.
  tracking.detail = null;
  if (!itemId && !variantId) {
    if (dialog.open) {
      dialog.close();
      if (detailOpener && !detailOpener.isConnected) {
        const replacement = [...byId(view).querySelectorAll("a[data-closet-record]")]
          .find((link) => link.href === detailOpener.href);
        (replacement || byId("closet-views").querySelector("summary") || byId(`${view}-tab`)).focus();
      }
    }
    detailOpener = null;
    return;
  }
  const controller = new AbortController();
  detailAbort = controller;
  byId("detail-brand").textContent = "";
  byId("detail-title").textContent = "Loading item…";
  if (dialog.open && byId("detail-content").contains(document.activeElement)) byId("close-detail").focus();
  byId("detail-content").replaceChildren(element("p", "muted", "Loading item…"));
  if (!dialog.open) {
    detailOpener = opener;
    dialog.showModal();
  }
  byId("detail-content").scrollTop = 0;
  const current = () => revision === detailRevision && selectedItemId === itemId && selectedVariantId === variantId;
  try {
    if (variantId) {
      const group = await request(`v1/variants/${encodeURIComponent(variantId)}/items`, { signal: controller.signal });
      if (!current()) return;
      if (!object(group) || group.identity?.variant_id !== variantId || !Array.isArray(group.items) || !group.items.length || group.items.some((item) => !object(item) || item.identity?.variant_id !== variantId || item.archived)) throw new APIError(200, "invalid_response");
      for (const item of group.items) items.set(item.id, item);
      renderGroupDetail(group);
    } else {
      const item = await request(`v1/items/${encodeURIComponent(itemId)}`, { signal: controller.signal });
      if (!current()) return;
      if (!object(item) || item.id !== itemId) throw new APIError(200, "invalid_response");
      if (item.archived) throw new APIError(404, "item_not_found");
      items.set(itemId, item);
      renderDetail(item);
    }
  } catch (error) {
    if (error.name === "AbortError" || !current()) return;
    byId("detail-title").textContent = error instanceof APIError && error.status === 404 ? "Item unavailable" : "Unable to load item";
    byId("detail-content").replaceChildren(element("p", "muted", error instanceof APIError && error.status === 404 ? "This item is not in the active inventory." : errorMessage(error)));
  }
}

function gallery(item) {
  const panel = element("div", "detail-gallery");
  const main = element("div", "gallery-main");
  const information = element("div");
  const references = Array.isArray(item.images) ? item.images : [];
  const thumbnails = [];
  const counter = element("span", "gallery-counter");
  let selected = 0;
  const select = (index, focus = false) => {
    selected = (index + references.length) % references.length || 0;
    let originalLink;
    const picture = photo(item, selected, "detail", () => originalLink?.remove());
    main.replaceChildren(picture);
    information.replaceChildren();
    const reference = references[selected];
    if (object(reference)) {
      if (reference.notes) information.append(element("p", "image-note", reference.notes));
      const source = safeLink(reference.source_url || reference.url);
      if (source) {
        const link = element("a", "reference-link", reference.source_url ? "View product ↗" : "Open photo ↗");
        link.href = source; link.target = "_blank"; link.rel = "noopener noreferrer";
        information.append(link);
        if (!reference.source_url) originalLink = link;
      }
    }
    counter.textContent = `${selected + 1} of ${references.length}`;
    thumbnails.forEach((button, index) => {
      button.setAttribute("aria-pressed", String(index === selected));
      button.tabIndex = index === selected ? 0 : -1;
    });
    if (focus) thumbnails[selected]?.focus();
  };
  panel.append(main);
  if (references.length > 1) {
    const controls = element("div", "gallery-controls");
    const previous = element("button", "quiet", "←");
    previous.type = "button"; previous.setAttribute("aria-label", "Previous photo");
    previous.addEventListener("click", () => select(selected - 1));
    const next = element("button", "quiet", "→");
    next.type = "button"; next.setAttribute("aria-label", "Next photo");
    next.addEventListener("click", () => select(selected + 1));
    counter.setAttribute("role", "status");
    counter.setAttribute("aria-live", "polite");
    controls.append(previous, counter, next);
    const strip = element("div", "gallery-thumbnails");
    strip.setAttribute("role", "group"); strip.setAttribute("aria-label", "Item photos");
    references.forEach((reference, index) => {
      const button = element("button", "photo-thumbnail");
      button.type = "button"; button.setAttribute("aria-label", `Show photo ${index + 1}`);
      const preview = photo(item, index, "gallery-thumbnail");
      button.append(preview);
      button.addEventListener("click", () => select(index));
      thumbnails.push(button); strip.append(button);
    });
    strip.addEventListener("keydown", (event) => {
      const index = { ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: references.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault(); select(index, true);
    });
    panel.append(controls, strip);
  }
  panel.append(information);
  select(0);
  return panel;
}

function purchaseFacts(item) {
  const values = [];
  const source = sourceLabel(item);
  if (source) values.push(["Source", source]);
  if (object(item.shop)) {
    if (item.shop.season) values.push(["Season", item.shop.season]);
    if (Array.isArray(item.shop.years) && item.shop.years.length) values.push(["Years", item.shop.years.join(", ")]);
  }
  if (object(item.price) && typeof item.price.amount === "number" && typeof item.price.currency === "string") {
    let price = `${item.price.amount} ${item.price.currency}`;
    try { price = new Intl.NumberFormat(undefined, { style: "currency", currency: item.price.currency }).format(item.price.amount); }
    catch { /* Keep the recorded amount/currency if this browser cannot format it. */ }
    values.push(["Recorded price", price]);
    if (item.price.basis) values.push(["Price basis", item.price.basis]);
    if (item.price.quantity_basis) values.push(["Quantity basis", item.price.quantity_basis]);
  }
  return values;
}

function renderGroupDetail(group) {
  const item = group.items[0];
  byId("detail-brand").textContent = item.brand || "";
  byId("detail-title").textContent = item.name;
  const layout = element("div", "detail-layout");
  const images = new Map();
  for (const purchase of group.items) for (const image of purchase.images || []) images.set(JSON.stringify(image), image);
  const copy = element("div", "group-detail");
  copy.append(element("p", "owned-count", `${pieceCount(group.quantity)} · ${purchaseCount(group.items.length)}`));
  const definition = element("dl");
  for (const [label, value] of [["Category", categoryLabel(item.category)], ["Color", item.color], ["Material", item.material]]) {
    if (value !== null && value !== undefined && value !== "") definition.append(element("dt", "", label), element("dd", "", value));
  }
  copy.append(definition, element("h3", "copies-heading", "Purchases"));
  if (copiesContext()) copy.append(element("p", "muted copies-context", "All purchases shown"));
  copy.append(copyList(item, group.items, true));
  layout.append(gallery({ ...item, images: [...images.values()] }), copy);
  byId("detail-content").replaceChildren(layout);
}

function renderDetail(item) {
  byId("detail-brand").textContent = item.brand || "";
  byId("detail-title").textContent = item.name;
  const layout = element("div", "detail-layout");
  const imagePanel = gallery(item);
  const values = [
    ["Category", categoryLabel(item.category)], ["Color", item.color], ["Size", item.size],
    ["Quantity", item.quantity], ["Material", item.material], ["SKU", item.sku],
  ];
  if (item.usage?.kind === "safety_work_only") {
    values.push(["Use", "Safety work only"]);
    if (item.usage.requirement === "steel_toe") values.push(["Requirement", "Steel toe"]);
  }
  values.push(...purchaseFacts(item));
  const definition = element("dl");
  for (const [label, value] of values) {
    if (value !== null && value !== undefined && value !== "") definition.append(element("dt", "", label), element("dd", "", value));
  }
  const copy = element("div");
  if (item.identity?.variant_id) {
    const all = element("button", "all-copies", "‹ All copies");
    all.type = "button";
    all.addEventListener("click", () => navigation.backTo({
      view, days: analytics.days, variantId: item.identity.variant_id,
    }));
    copy.append(all);
  }
  copy.append(definition);
  if (Array.isArray(item.notes) && item.notes.length) {
    const notes = element("div", "detail-notes");
    notes.append(element("h3", "", "Notes"));
    for (const note of item.notes) notes.append(element("p", "", note));
    copy.append(notes);
  }
  copy.append(tracking.detailSection(item));
  layout.append(imagePanel, copy);
  byId("detail-content").replaceChildren(layout);
}

function inputValues() {
  return { occasion: byId("occasion").value, weather_mode: byId("weather-mode").value, ...(byId("steel-toe").checked && byId("occasion").value !== "bedtime" ? { footwear_requirement: "steel_toe" } : {}) };
}

function todayControls(locked = false) {
  for (const id of ["occasion", "weather-mode"]) byId(id).disabled = locked;
  const bedtime = byId("occasion").value === "bedtime";
  if (bedtime) byId("steel-toe").checked = false;
  byId("steel-toe").disabled = locked || bedtime;
}

const occasionLabels = { all: "All occasions", everyday: "Everyday", work: "Work", dinner: "Evening", bedtime: "Bedtime" };

function inputLabel(inputs) {
  const occasion = occasionLabels[inputs.occasion] || "Unknown occasion";
  return `${occasion} · ${inputs.weather_mode === "ignored" ? "Weather ignored" : "Uses forecast"}${inputs.footwear_requirement === "steel_toe" ? " · Steel-toe footwear required" : ""}`;
}

function generationMessage(generation) {
  if (!generation) return "";
  if (generation.status === "running") return "Choosing from the inventory… The previous result stays below until this finishes.";
  if (generation.status === "succeeded") return "";
  const messages = {
    today_unconfigured: "Today isn't configured. Inventory still works.",
    weather_unavailable: "Weather is unavailable. Choose Ignore forecast to explicitly request a non-weather suggestion.",
    model_rate_limited: "The outfit assistant reached its request limit. Try again later.",
    model_unavailable: "The configured outfit assistant is unavailable. Inventory still works.",
    timeout: "The request timed out. Upstream processing may still finish; it will not be retried automatically.",
    generation_timeout: "The request timed out. Upstream processing may still finish; it will not be retried automatically.",
    interrupted: "The request was interrupted by a restart. No automatic retry was made.",
    catalog_changed: "Referenced inventory changed while the suggestion was being made. Refresh before requesting another.",
    generation_context_changed: "The day, configuration or inventory changed during the request. No result was published as current.",
    insufficient_inventory: "There are not enough eligible pieces for a complete outfit.",
    no_eligible_footwear: "The last attempt found no available steel-toe footwear. Try again after availability changes.",
    no_outfit_suggested: "The outfit assistant returned no outfits for this request.",
    invalid_catalog: "The inventory could not be prepared for an outfit suggestion.",
    invalid_timezone: "Check the Closet time zone before requesting new outfits.",
    catalog_too_large: "Too many pieces matched this request. Try a more specific occasion.",
    referenced_items_changed: "A suggested piece changed during the request. Request new outfits to use the current inventory.",
    referenced_items_unavailable: "A suggested piece became unavailable. Request new outfits to use the current inventory.",
    invalid_model_output: "The assistant returned a combination that did not pass validation.",
  };
  return messages[generation.error_code] || "The last attempt did not complete. A new request is a deliberate new attempt.";
}

async function getItem(id) {
  if (items.has(id)) return items.get(id);
  const item = await request(`v1/items/${encodeURIComponent(id)}`);
  if (!object(item) || item.id !== id) throw new APIError(200, "invalid_response");
  items.set(id, item);
  return item;
}

function renderWeather(result) {
  const holder = byId("weather"); holder.replaceChildren();
  if (!result) return;
  if (result.inputs.weather_mode === "ignored") { holder.textContent = "Forecast not used for this result."; return; }
  const weather = result.weather;
  if (!object(weather)) return;
  const fields = [];
  const entries = Array.isArray(weather.entries) ? weather.entries : [];
  const condition = entries.find((entry) => object(entry) && typeof entry.condition === "string")?.condition;
  if (condition) fields.push(condition.replaceAll("-", " "));
  const temperatures = entries.flatMap((entry) => object(entry) ? [entry.temperature, entry.templow].filter((value) => typeof value === "number" && Number.isFinite(value)) : []);
  const unit = weather.temperature_unit || "";
  if (temperatures.length) fields.push(`${Math.min(...temperatures)}–${Math.max(...temperatures)} ${unit}`);
  holder.append(element("p", "", fields.join(" · ") || "Forecast context supplied"));
  const metadata = [];
  if (weather.coverage === "partial") metadata.push("Partial forecast coverage");
  if (weather.coverage === "complete") metadata.push("Full forecast coverage");
  if (weather.forecast_type) metadata.push(`${weather.forecast_type} forecast samples`);
  const time = (value) => new Date(value).toLocaleTimeString([], { timeZone: lastToday?.timezone, hour: "2-digit", minute: "2-digit" });
  if (weather.window_start && weather.window_end) metadata.push(`${time(weather.window_start)}–${time(weather.window_end)} window`);
  if (weather.retrieved_at) {
    const checked = new Date(weather.retrieved_at);
    if (!Number.isNaN(checked.getTime())) metadata.push(`Last checked ${time(weather.retrieved_at)}`);
  }
  if (metadata.length) holder.append(element("small", "", metadata.join(" · ")));
}

async function renderToday(data, revision) {
  if (!object(data) || typeof data.date !== "string" || typeof data.timezone !== "string") throw new APIError(200, "invalid_response");
  const firstVisit = lastToday === null;
  lastToday = data;
  byId("today-date").textContent = `${data.date} · ${data.timezone}`;
  const generation = object(data.generation) ? data.generation : null;
  const result = generation?.error_code === "no_eligible_footwear" ? null : object(data.result) ? data.result : null;
  if (!todayDraft && !pendingGeneration) {
    const inputs = result?.inputs || generation?.inputs;
    if (object(inputs)) {
      byId("weather-mode").value = inputs.weather_mode;
      byId("steel-toe").checked = inputs.footwear_requirement === "steel_toe";
    }
  }
  const running = generation?.status === "running";
  todayControls(running || pendingGeneration !== null);
  byId("suggest").disabled = running || system?.role !== "owner";
  byId("suggest").textContent = pendingGeneration ? "Retry same request" : result ? "Suggest again" : "Suggest outfits";
  const message = pendingGeneration ? "The last request was not acknowledged. Retry the same request to recover it before changing the controls." : system?.role !== "owner" ? "Owner access is needed to request suggestions. Reading existing results is available." : generationMessage(generation);
  byId("generation-state").textContent = message;
  byId("generation-state").hidden = !message;
  byId("today-empty").hidden = result !== null || running;
  byId("today-result-label").textContent = result ? `${inputLabel(result.inputs)}${result.freshness === "stale" ? " · Stale result" : ""}` : "";
  byId("today-input-note").hidden = !result || JSON.stringify(inputValues()) === JSON.stringify(result.inputs);
  renderWeather(result);
  const cards = document.createDocumentFragment();
  if (result && Array.isArray(result.suggestions)) {
    const groups = result.inputs.occasion === "all"
      ? ["everyday", "work", "dinner", ...(result.inputs.footwear_requirement === "steel_toe" ? [] : ["bedtime"])]
      : [result.inputs.occasion];
    for (const occasion of groups) {
      const suggestions = result.suggestions.filter((suggestion) => object(suggestion) && (suggestion.occasion || result.inputs.occasion) === occasion).slice(0, 3);
      if (!suggestions.length) continue;
      const section = element("section", "today-group");
      const heading = element("h2", "today-group-heading", occasionLabels[occasion] || "Suggestions");
      heading.id = `today-group-${occasion}`;
      section.setAttribute("aria-labelledby", heading.id);
      section.append(heading);
      for (const suggestion of suggestions) {
        if (!object(suggestion) || !Array.isArray(suggestion.item_ids)) throw new APIError(200, "invalid_response");
        const card = element("article", `suggestion${result.freshness === "stale" ? " stale" : ""}`);
        const pieces = element("div", "pieces");
        const records = await Promise.all([...new Set(suggestion.item_ids)].slice(0, 5).map(getItem));
        if (revision !== todayRevision || view !== "today") return;
        for (const item of records) pieces.append(itemCard(item, true));
        const copy = element("div", "suggestion-copy");
        copy.append(element("h3", "", suggestion.label || "Another combination"), element("p", "muted", suggestion.advisory_reason || ""));
        const warnings = Array.isArray(suggestion.warnings) ? suggestion.warnings.filter((warning) => warning !== "unknown_quantity" && warning !== "qualified_image_reference") : [];
        if (warnings.length) copy.append(element("p", "qualifier", warnings.join(" · ").replaceAll("_", " ")));
        card.append(pieces, copy); section.append(card);
      }
      cards.append(section);
    }
  }
  if (revision !== todayRevision || view !== "today") return;
  byId("suggestions").replaceChildren(cards);
  // A saved outfit is the destination. Keep the request open on errors or
  // while editing so the wearer can check the exact footwear requirement.
  const options = byId("outfit-options");
  if (!result || message || pendingGeneration) options.open = true;
  else if (firstVisit && !todayDraft && !options.contains(document.activeElement)) options.open = false;
  clearTimeout(pollTimer);
  if (running && view === "today" && !document.hidden) {
    if (!pollDeadline) pollDeadline = Date.now() + 90000;
    if (Date.now() < pollDeadline) pollTimer = setTimeout(() => loadToday(), 1800);
    else { byId("generation-state").textContent = "The request is still running. Refresh to read its current status; no new generation will be started."; byId("generation-state").hidden = false; }
  } else pollDeadline = 0;
}

async function loadToday() {
  const revision = ++todayRevision;
  try {
    const requirement = inputValues().footwear_requirement;
    const data = await request(`v1/today${requirement ? `?footwear_requirement=${requirement}` : ""}`);
    if (revision === todayRevision && view === "today") await renderToday(data, revision);
  } catch (error) {
    if (revision === todayRevision && view === "today") { notice(errorMessage(error)); clearTimeout(pollTimer); }
  }
}

async function generate(event) {
  event.preventDefault();
  if (!pendingGeneration) {
    const random = crypto.getRandomValues(new Uint8Array(16));
    const key = Array.from(random, (value) => value.toString(16).padStart(2, "0")).join("");
    pendingGeneration = { key, inputs: inputValues() };
  }
  byId("suggest").disabled = true;
  todayControls(true);
  try {
    await request("v1/today/generate", { method: "POST", headers: { "Idempotency-Key": pendingGeneration.key }, body: JSON.stringify(pendingGeneration.inputs) });
    pendingGeneration = null; todayDraft = false; notice(); pollDeadline = 0;
    await loadToday();
  } catch (error) {
    // A gateway/timeout failure may arrive after Rust has reserved the attempt.
    // Only a definitive client rejection permits a new key and edited inputs.
    if (error instanceof APIError && error.status >= 400 && error.status < 500 && error.status !== 408) pendingGeneration = null;
    notice(pendingGeneration ? "The request was not acknowledged. Retry the same request to recover its result without starting another attempt." : errorMessage(error));
    byId("suggest").disabled = false;
    byId("suggest").textContent = pendingGeneration ? "Retry same request" : "Suggest outfits";
    if (!pendingGeneration) todayControls();
  }
}

async function connect() {
  const data = await request("v1/system");
  if (!object(data) || typeof data.version !== "string" || !["owner", "integration"].includes(data.role)) throw new APIError(200, "invalid_response");
  system = data;
  byId("login").hidden = true;
  byId("token").value = "";
  byId("app").hidden = false;
  byId("refresh").hidden = false;
  byId("app-footer").hidden = false;
  byId("analytics-tab").hidden = data.role !== "owner";
  shell.setVersion(data.version);
  shell.setStatus("App connected", "ok");
  locationInitialized = false;
  navigation.restore();
  void tracking.refresh();
}

function selectView(next) {
  navigate(appliedFilters, null, { nextView: next });
}

function showView(next) {
  todayRevision += 1;
  analytics.suspend();
  stopAutoPaging();
  view = next;
  updateRouteLinks();
  if (view !== "inventory" && listAutomatic) listAbort?.abort();
  for (const name of ["inventory", "today", "analytics", "tags", "tracking-settings"]) {
    byId(name).hidden = view !== name;
    if (view === name) byId(`${name}-tab`).setAttribute("aria-current", "page");
    else byId(`${name}-tab`).removeAttribute("aria-current");
  }
  if (inventorySearch) inventorySearch.button.hidden = view !== "inventory";
  else revealCurrentView(byId("closet-views"));
  tracking.setView(view);
  clearTimeout(pollTimer);
  notice();
  if (view === "today") { pollDeadline = 0; void loadToday(); }
  else if (view === "inventory") observeNextPage();
}

let knownTrackingRevision = null;
const tracking = new TrackingController({
  request, element, photo, getItem, openItem: openDetail, sourceLabel, categoryLabel, errorMessage, role: () => system?.role,
  timezone: () => system?.timezone || "UTC",
  changed: () => {
    const revision = tracking.snapshot?.tracking_revision;
    const changed = knownTrackingRevision !== null && revision !== knownTrackingRevision;
    knownTrackingRevision = revision ?? null;
    if (changed && view === "inventory" && ["ready_to_wear", "status", "area"].some((key) => appliedFilters[key])) void loadInventory();
    for (const card of document.querySelectorAll("[data-catalog-id]")) {
      if (card.closest(".analytics-ranked")) continue;
      if (card.dataset.variantId && card.querySelector(":scope > .item-copies")) continue;
      card.querySelector(":scope > .tracking-pill")?.remove();
      const item = items.get(card.dataset.catalogId) || inventoryCopies.get(card.dataset.catalogId);
      const badge = item && tracking.badge(item);
      if (badge) card.insertBefore(badge, card.querySelector(":scope > .item-badges, :scope > .copy-actions"));
    }
  },
});

const analytics = new AnalyticsController({
  request, element, errorMessage, role: () => system?.role,
  card: (item) => { items.set(item.id, item); return itemCard(item, true, "thumbnail"); },
  changeRange: (days) => navigate(appliedFilters, null, { nextView: "analytics", days }),
  openTracking: () => selectView("tracking-settings"),
  active: () => view === "analytics" && !document.hidden,
});

byId("login").addEventListener("submit", async (event) => {
  event.preventDefault(); token = byId("token").value;
  try { await connect(); notice(); }
  catch (error) { token = null; notice(errorMessage(error)); }
});
document.querySelector(".wordmark").addEventListener("click", (event) => {
  if (!isPlainNavigationClick(event) || !system) return;
  event.preventDefault();
  selectView("inventory");
});
byId("refresh").addEventListener("click", async () => {
  items.clear();
  if (view === "today") { pollDeadline = 0; await loadToday(); }
  else if (view === "analytics") await analytics.load();
  else if (view === "inventory") await loadInventory();
  else { tracking.catalogFacets = null; tracking.workspaceKey = null; if (view === "tracking-settings") tracking.settingsKey = null; await tracking.refresh(); }
  if (selectedItemId || selectedVariantId) void loadDetail(selectedItemId, selectedVariantId);
});
byId("filters").addEventListener("submit", (event) => { event.preventDefault(); applyFilters(); });
byId("brand").addEventListener("change", applyFilters);
byId("category").addEventListener("change", applyFilters);
byId("source").addEventListener("change", applyFilters);
for (const id of ["ready", "tracking-status", "tracking-area"]) byId(id).addEventListener("change", applyFilters);
byId("load-more").addEventListener("click", () => void loadInventory(true));
for (const name of routeViews) byId(`${name}-tab`).addEventListener("click", (event) => {
  if (!isPlainNavigationClick(event)) return;
  event.preventDefault();
  selectView(name);
});
byId("close-detail").addEventListener("click", closeDetail);
byId("detail").addEventListener("cancel", (event) => { event.preventDefault(); closeDetail(); });
dismissOnBackdrop(byId("detail"), closeDetail);
byId("generate").addEventListener("submit", generate);
byId("generate").addEventListener("change", (event) => {
  const wasRequired = byId("steel-toe").checked;
  todayControls();
  todayDraft = true;
  byId("today-input-note").hidden = !lastToday?.result || JSON.stringify(inputValues()) === JSON.stringify(lastToday.result.inputs);
  if (event.target === byId("steel-toe") || wasRequired !== byId("steel-toe").checked) {
    byId("suggestions").replaceChildren();
    byId("today-result-label").textContent = "";
    void loadToday();
  }
});
document.addEventListener("visibilitychange", () => {
  clearTimeout(pollTimer);
  stopAutoPaging();
  if (document.hidden) { tracking.suspend(); analytics.suspend(); }
  else if (system) void tracking.refresh();
  if (document.hidden && listAutomatic) listAbort?.abort();
  if (!document.hidden && view === "today" && system) void loadToday();
  if (!document.hidden && view === "analytics" && system) void analytics.load();
  if (!document.hidden && view === "inventory") observeNextPage();
});
const selectValues = readableSelectValues();
window.addEventListener("pagehide", () => { selectValues.stop(); tracking.suspend(); analytics.suspend(); clearTimeout(pollTimer); stopAutoPaging(); listAbort?.abort(); detailAbort?.abort(); detailRevision += 1; });
window.addEventListener("pageshow", () => { selectValues.start(); if (system) void tracking.refresh(); if (system) { locationInitialized = false; navigation.restore(); } observeNextPage(); });
selectValues.start();
updateRouteLinks();
navigation.start();
connect().catch((error) => { if (error instanceof APIError && error.status === 401) byId("login").hidden = false; else notice(errorMessage(error)); });
