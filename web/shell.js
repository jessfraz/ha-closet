import { mountAppShell } from "./app-kit.js?v=__HA_KIT_ASSET_ID__";

const header = document.querySelector(".app-header");
const footer = document.getElementById("app-footer");
if (!(header instanceof HTMLElement) || !(footer instanceof HTMLElement)) {
  throw new Error("The app shell is unavailable.");
}

export const shell = mountAppShell({
  viewBar: document.getElementById("closet-views"),
  refresh: document.getElementById("refresh"),
  name: "Closet",
  header,
  footer,
  sourceUrl: "https://github.com/jessfraz/ha-closet",
  brand: [...header.querySelectorAll("#app-brand > img")],
  actions: [...header.querySelectorAll(":scope > button")],
});
shell.version.id = "app-version";
shell.status.id = "service-status";
