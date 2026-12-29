import { createSearchToggle, createViewMenu, mountAppShell } from "./app-kit.js?v=__HA_KIT_ASSET_ID__";

const header = document.querySelector(".app-header");
const footer = document.getElementById("app-footer");
if (!(header instanceof HTMLElement) || !(footer instanceof HTMLElement)) {
  throw new Error("The app shell is unavailable.");
}

export const shell = mountAppShell({
  viewBar: document.getElementById("closet-views"),
  name: "Closet",
  header,
  footer,
  sourceUrl: "https://github.com/jessfraz/ha-closet",
  brand: [...header.querySelectorAll("#app-brand > img")],
  actions: [...header.querySelectorAll(":scope > button")],
});
shell.version.id = "app-version";
shell.status.id = "service-status";

export const inventorySearch = header.classList.contains("kit-view-bar")
  ? createSearchToggle(document.getElementById("filters"), document.getElementById("search"), "Search and filter inventory")
  : null;
if (inventorySearch) {
  createViewMenu(document.getElementById("closet-views"), { actions: [document.getElementById("refresh")] });
  header.querySelector(".header-actions").append(inventorySearch.button);
  for (const title of document.querySelectorAll("#app section > .page-heading h1")) {
    title.classList.add("kit-visually-hidden");
  }
}
