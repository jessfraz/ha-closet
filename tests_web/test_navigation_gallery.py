"""Bookmark real catalog views and browse every product photo."""

import asyncio
import re
from urllib.parse import urlencode, urlsplit

import pytest
from playwright.async_api import Error, Page, Route, async_playwright, expect

from tests_ha.conftest import RustBackend, catalog_item
from tests_web.test_inventory_ui import product_photo
from tests_web.test_sources import source_records


async def connect_at(page: Page, backend: RustBackend, query: str = "") -> None:
    await page.goto(backend.origin + "/" + query)
    await reconnect(page, backend)


async def reconnect(page: Page, backend: RustBackend) -> None:
    await page.get_by_label("API token", exact=True).fill(backend.owner_token)
    await page.get_by_role("button", name="Connect", exact=True).click()
    await expect(page.locator("#inventory-heading")).to_be_visible()


async def test_applied_filters_stay_in_tab_and_out_of_urls(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync(source_records())
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await connect_at(page, rust_backend, "?panel=keep#catalog")
            await page.get_by_label("Brand", exact=True).select_option("Label A")
            await page.get_by_label("Source", exact=True).select_option(
                "shop:demo-atelier"
            )
            await page.get_by_label("Category", exact=True).select_option(
                "clothing.top"
            )
            applied_url = page.url
            await page.get_by_label("Search", exact=True).fill("piece 00")
            assert page.url == applied_url
            await page.get_by_role("button", name="Search", exact=True).click()
            await expect(page.locator(".item-card")).to_have_count(5)
            assert "closet_" not in page.url
            assert "piece" not in page.url
            assert rust_backend.owner_token not in page.url
            await page.get_by_role("link", name="Today", exact=True).click()
            await expect(page).to_have_url(re.compile(r"#/today$"))
            await page.go_back()
            await expect(page.locator(".item-card")).to_have_count(5)
            await expect(page.get_by_label("Search", exact=True)).to_have_value(
                "piece 00"
            )
            await page.reload()
            await reconnect(page, rust_backend)
            await expect(page.get_by_label("Search", exact=True)).to_have_value("")
            await expect(page.get_by_label("Brand", exact=True)).to_have_value("")
            assert not await page.evaluate(
                "localStorage.length + sessionStorage.length"
            )
        finally:
            await browser.close()


async def test_paging_keeps_applied_url_and_does_not_apply_draft_search(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync(source_records())
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await connect_at(page, rust_backend, "?panel=keep")
            await page.locator("#page-sentinel").evaluate(
                "sentinel => { sentinel.style.display = 'none'; }"
            )
            await expect(page.locator(".item-card")).to_have_count(50)
            applied_url = page.url
            await page.get_by_label("Search", exact=True).fill("not submitted")
            await page.get_by_role("button", name="Load more", exact=True).click()
            await expect(page.locator(".item-card")).to_have_count(100)
            assert page.url == applied_url
            await page.get_by_role("button", name="Refresh", exact=True).click()
            await expect(page.locator(".item-card")).to_have_count(50)
            assert page.url == applied_url
        finally:
            await browser.close()


async def test_item_deep_link_outside_filter_and_first_page(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync(source_records())
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            query = urlencode(
                {"closet_brand": "Label A", "closet_item": "source-example-105"}
            )
            await connect_at(page, rust_backend, "?" + query)
            dialog = page.get_by_role("dialog", name="Example piece 105", exact=True)
            await expect(dialog).to_be_visible()
            await expect(page.locator(".item-card")).to_have_count(50)
            await expect(page.get_by_label("Brand", exact=True)).to_have_value(
                "Label A"
            )
            await page.reload()
            await reconnect(page, rust_backend)
            await expect(dialog).to_be_visible()
            await dialog.get_by_role("button", name="Close item details").click()
            await expect(dialog).to_be_hidden()
            assert not urlsplit(page.url).query
            await page.locator(".item-card .item-open").first.click()
            await expect(page.get_by_role("dialog")).to_be_visible()
            item_url = page.url
            assert "/item/" in item_url
            await page.go_back()
            await expect(page.get_by_role("dialog")).to_be_hidden()
            await page.go_forward()
            await expect(page.get_by_role("dialog")).to_be_visible()
            assert page.url == item_url
            await page.keyboard.press("Escape")
            await expect(page.get_by_role("dialog")).to_be_hidden()
            assert "/item/" not in page.url
        finally:
            await browser.close()


@pytest.mark.parametrize("archived", [False, True])
async def test_missing_or_archived_deep_item_is_recoverable(
    rust_backend: RustBackend, archived: bool
) -> None:
    records = [catalog_item("example-current"), catalog_item("example-removed")]
    await rust_backend.sync(records)
    await rust_backend.sync(records[:1], key="archive-example")
    item_id = "example-removed" if archived else "example-never-existed"
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await connect_at(page, rust_backend, "?closet_item=" + item_id)
            dialog = page.get_by_role("dialog", name="Item unavailable", exact=True)
            await expect(dialog).to_be_visible()
            await dialog.get_by_role("button", name="Close item details").click()
            await expect(dialog).to_be_hidden()
            await expect(page.locator(".item-card")).to_have_count(1)
            assert "/item/" not in page.url
        finally:
            await browser.close()


async def test_back_and_new_item_ignore_a_late_detail_response(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync(
        [
            catalog_item("example-slow", name="A slow jacket"),
            catalog_item("example-fast", name="B fast jacket"),
        ]
    )
    started = asyncio.Event()
    release = asyncio.Event()

    async def delayed(route: Route) -> None:
        response = await route.fetch()
        started.set()
        await release.wait()
        try:
            await route.fulfill(response=response)
        except Error:
            # Back aborts the browser request; the real backend reply was held.
            pass

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await page.route("**/v1/items/example-slow", delayed)
            await connect_at(page, rust_backend)
            await page.get_by_role("link", name="View A slow jacket").click()
            async with asyncio.timeout(5):
                await started.wait()
            await page.go_back()
            await expect(page.get_by_role("dialog")).to_be_hidden()
            await page.get_by_role("link", name="View B fast jacket").click()
            await expect(
                page.get_by_role("dialog", name="B fast jacket")
            ).to_be_visible()
            release.set()
            await page.wait_for_timeout(150)
            await expect(
                page.get_by_role("dialog", name="B fast jacket")
            ).to_be_visible()
            await expect(page).to_have_url(
                re.compile(r"#/inventory/item/example-fast$")
            )
        finally:
            release.set()
            await browser.close()


@pytest.mark.parametrize("width", [390, 1100])
async def test_gallery_switches_photos_with_keyboard_and_survives_a_failed_image(
    rust_backend: RustBackend, width: int
) -> None:
    item = catalog_item(name="Example three-view jacket")
    item["images"] = [
        {
            "url": f"https://images.example.invalid/{view}.svg",
            "source_url": f"https://example.invalid/{view}",
            "kind": "official_product_reference",
            "confidence": "high",
        }
        for view in ["front", "back", "broken"]
    ]
    await rust_backend.sync([item])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": width, "height": 900})
            await page.route("https://images.example.invalid/**", product_photo)
            await page.route(
                "https://images.example.invalid/broken.svg", lambda route: route.abort()
            )
            await connect_at(page, rust_backend)
            await page.get_by_role(
                "link", name="View Example three-view jacket"
            ).click()
            dialog = page.get_by_role("dialog")
            counter = dialog.locator(".gallery-counter")
            await expect(counter).to_have_text("1 of 3")
            await dialog.get_by_role("button", name="Next photo", exact=True).click()
            await expect(counter).to_have_text("2 of 3")
            await expect(dialog.locator(".gallery-main img")).to_have_attribute(
                "src", "https://images.example.invalid/back.svg"
            )
            await expect(
                dialog.get_by_role("link", name="View product")
            ).to_have_attribute("href", "https://example.invalid/back")
            thumbnail = dialog.get_by_role("button", name="Show photo 2", exact=True)
            await thumbnail.focus()
            await page.keyboard.press("ArrowRight")
            await expect(counter).to_have_text("3 of 3")
            await expect(
                dialog.locator(".gallery-main").get_by_text(
                    "Photo unavailable", exact=True
                )
            ).to_be_visible()
            await expect(
                dialog.get_by_role("button", name="Show photo 3", exact=True)
            ).to_be_focused()
            await page.keyboard.press("Home")
            await expect(counter).to_have_text("1 of 3")
            await page.keyboard.press("End")
            await expect(counter).to_have_text("3 of 3")
            await dialog.get_by_role("button", name="Next photo", exact=True).click()
            await expect(counter).to_have_text("1 of 3")
            assert not await page.evaluate(
                "document.documentElement.scrollWidth > innerWidth"
            )
            await dialog.get_by_role("button", name="Close item details").click()
            await page.get_by_role(
                "link", name="View Example three-view jacket"
            ).click()
            await expect(counter).to_have_text("1 of 3")
        finally:
            await browser.close()


@pytest.mark.parametrize("mode", ["missing", "single", "failed"])
async def test_single_or_missing_photo_has_no_redundant_gallery_controls(
    rust_backend: RustBackend, mode: str
) -> None:
    item = catalog_item()
    if mode != "missing":
        item["images"] = [
            {
                "url": "https://images.example.invalid/one.svg",
                "kind": "official_product_reference",
                "confidence": "high",
            }
        ]
    await rust_backend.sync([item])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            if mode == "failed":
                await page.route(
                    "https://images.example.invalid/**", lambda route: route.abort()
                )
            else:
                await page.route("https://images.example.invalid/**", product_photo)
            await connect_at(page, rust_backend)
            await page.get_by_role("link", name="View Example cotton tee").click()
            dialog = page.get_by_role("dialog")
            await expect(dialog).to_be_visible()
            await expect(dialog.get_by_role("button", name="Next photo")).to_have_count(
                0
            )
            await expect(
                dialog.locator(".gallery-counter, .photo-thumbnail")
            ).to_have_count(0)
            if mode != "single":
                message = "No photo" if mode == "missing" else "Photo unavailable"
                await expect(dialog.get_by_text(message, exact=True)).to_be_visible()
                await expect(
                    dialog.get_by_role("link", name="Open photo")
                ).to_have_count(0)
        finally:
            await browser.close()


async def test_empty_inventory_can_clear_submitted_search_and_facets(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync(source_records()[:6])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": 390, "height": 844})
            await connect_at(page, rust_backend)
            search = page.get_by_label("Search", exact=True)
            await page.locator("#filters summary").click()
            brand = page.get_by_label("Brand", exact=True)
            await brand.select_option("Label A")
            await search.fill("no fictional garment matches this")
            await search.press("Enter")
            empty = page.get_by_role("heading", name="No matching items")
            await expect(empty).to_be_visible()
            await page.locator("#filters summary").click()
            chips = page.get_by_role("group", name="Active filters")
            await search.fill("another draft")
            await chips.get_by_role("button", name="Remove Brand: Label A").press(
                "Enter"
            )
            await expect(brand).to_have_value("")
            await expect(search).to_have_value("another draft")
            await expect(
                chips.get_by_role(
                    "button", name="Remove Search: no fictional garment matches this"
                )
            ).to_be_focused()
            await expect(empty).to_be_visible()
            await page.get_by_role("button", name="Clear filters").click(timeout=3500)
            await expect(search).to_have_value("")
            await expect(search).to_be_focused()
            await expect(brand).to_have_value("")
            await expect(empty).to_be_hidden()
            await expect(page.locator(".item-card")).to_have_count(6)
            assert "no fictional garment" not in page.url
        finally:
            await browser.close()


async def test_catalog_item_is_a_native_link_to_its_bookmark(
    rust_backend: RustBackend,
) -> None:
    await rust_backend.sync([catalog_item()])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await connect_at(page, rust_backend)
            link = page.get_by_role("link", name="View Example cotton tee")
            await expect(link).to_have_attribute(
                "href", re.compile(r"#/inventory/item/example-tee$"), timeout=3500
            )
            await link.click()
            await expect(page).to_have_url(re.compile(r"#/inventory/item/example-tee$"))
            await expect(
                page.get_by_role("dialog", name="Example cotton tee")
            ).to_be_visible()
        finally:
            await browser.close()


async def test_long_item_modal_keeps_close_visible_and_dismisses_on_backdrop(
    rust_backend: RustBackend,
) -> None:
    item = catalog_item()
    item["notes"] = [f"Fictional fitting note {index}. " * 8 for index in range(8)]
    await rust_backend.sync([item])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": 390, "height": 600})
            await connect_at(page, rust_backend)
            opener = page.locator(".item-open").first
            await opener.click()
            dialog = page.get_by_role("dialog", name="Example cotton tee")
            close = dialog.get_by_role("button", name="Close item details")
            notes = dialog.get_by_text("Fictional fitting note 7.", exact=False)
            await notes.scroll_into_view_if_needed()
            await expect(close).to_be_in_viewport(timeout=3500)
            await page.mouse.click(2, 2)
            await expect(dialog).to_be_hidden(timeout=3500)
            await expect(opener).to_be_focused()
        finally:
            await browser.close()
