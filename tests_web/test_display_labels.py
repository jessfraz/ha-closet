"""Readable labels retain stable category and acquisition identities."""

from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect

from tests_ha.conftest import RustBackend, catalog_item
from tests_ha.tracking_fixture import configure
from tests_web.test_app import login
from tests_web.test_group_detail import prepare_group


async def test_inventory_filter_values_only_repeat_when_clipped(
    rust_backend: RustBackend,
) -> None:
    record = catalog_item()
    brand = "Fictional long garment maker and clothing design collective"
    record["brand"] = brand
    await rust_backend.sync([record])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": 1440, "height": 900})
            await login(page, rust_backend)
            await expect(page.locator(".item-card")).to_have_count(1)
            fields = page.locator("#inventory-filter-options")
            if not await fields.evaluate("details => details.open"):
                await fields.locator("summary").click()
            await expect(fields.locator(".select-value")).to_have_count(0)
            brand_select = fields.get_by_label("Brand", exact=True)
            await page.set_viewport_size({"width": 320, "height": 700})
            if not await fields.evaluate("details => details.open"):
                await fields.locator("summary").click()
            await brand_select.select_option(label=brand)
            hint = fields.locator(".select-value")
            await expect(hint).to_have_text(brand)
            await expect(hint).to_be_visible()
            await expect(brand_select).to_have_accessible_name("Brand")
            await brand_select.select_option(label="All brands")
            await expect(hint).to_have_count(0)
        finally:
            await browser.close()


async def test_long_item_name_leaves_the_close_label_inside_its_button(
    rust_backend: RustBackend,
) -> None:
    name = "Example limited edition Supercalifragilisticexpialidocious overcoat"
    await rust_backend.sync([catalog_item(name=name)])
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": 320, "height": 568})
            await login(page, rust_backend)
            await page.get_by_role("link", name=f"View {name}", exact=True).click()
            dialog = page.get_by_role("dialog", name=name, exact=True)
            close = dialog.get_by_role("button", name="Close item details")
            await expect(close).to_be_visible()
            assert await close.evaluate(
                """button => {
                    const text = document.createRange();
                    text.selectNodeContents(button);
                    const label = text.getBoundingClientRect();
                    const box = button.getBoundingClientRect();
                    const title = document.querySelector('#detail-title');
                    return label.left >= box.left && label.right <= box.right &&
                        title.getBoundingClientRect().right <= box.left &&
                        box.right <= innerWidth;
                }"""
            ), "The full Close label must fit its button alongside the item name"
            await close.click()
            await expect(dialog).to_be_hidden()
        finally:
            await browser.close()


async def test_category_labels_and_source_facts_survive_filtering(
    rust_backend: RustBackend,
) -> None:
    record = catalog_item("example-shirt", name="Example linen shirt")
    record["category"] = "clothing.top.shirt"
    await rust_backend.sync([record])
    await configure(rust_backend)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page()
            await login(page, rust_backend)
            category = page.get_by_label("Category", exact=True)
            await category.select_option("clothing.top.shirt")
            await expect(category.locator("option:checked")).to_have_text(
                "Clothing / Top / Shirt"
            )
            await page.get_by_role("button", name="Search", exact=True).click()
            await expect(page.locator(".item-card")).to_have_count(1)
            assert not urlsplit(page.url).query
            assert "clothing.top.shirt" not in page.url
            await page.get_by_role(
                "link", name="View Example linen shirt", exact=True
            ).click()
            dialog = page.get_by_role("dialog")
            await expect(dialog.get_by_text("Source", exact=True)).to_be_visible()
            await expect(dialog.get_by_text("Self-bought", exact=True)).to_be_visible()
            await expect(
                dialog.get_by_text("Clothing / Top / Shirt", exact=True)
            ).to_be_visible()
            await expect(
                dialog.get_by_text("Purchase source", exact=True)
            ).to_have_count(0)
            await page.get_by_role("button", name="Close item details").click()
            await expect(dialog).to_be_hidden()
            await expect(category).to_have_value("clothing.top.shirt")
            bookmark = page.url
            await page.reload()
            await page.get_by_label("API token", exact=True).fill(
                rust_backend.owner_token
            )
            await page.get_by_role("button", name="Connect", exact=True).click()
            await expect(page).to_have_url(bookmark)
            await expect(category).to_have_value("")
            await category.select_option("clothing.top.shirt")
            await expect(category.locator("option:checked")).to_have_text(
                "Clothing / Top / Shirt"
            )
            await page.get_by_role("link", name="Tags", exact=True).click()
            queue_category = page.get_by_label("Category", exact=True).last
            await expect(
                queue_category.locator('option[value="clothing.top.shirt"]')
            ).to_have_text("Clothing / Top / Shirt")
        finally:
            await browser.close()


async def test_purchase_sources_follow_status_in_cards_and_group_details(
    rust_backend: RustBackend,
) -> None:
    await prepare_group(rust_backend)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch()
        try:
            page = await browser.new_page(viewport={"width": 390, "height": 900})
            await login(page, rust_backend, manual_paging=True)
            group = page.locator('[data-variant-id="example-variant"]')
            dialog = page.get_by_role("dialog", name="Example grouped tee")
            for expanded in (False, True):
                if expanded:
                    await group.get_by_role(
                        "link", name="View all copies of Example grouped tee"
                    ).click()
                root = dialog if expanded else group
                purchase = root.locator('[data-copy-id="example-000"]')
                status = purchase.locator(".tracking-pill")
                source = purchase.locator(".source-badge")
                await expect(status).to_have_text("Clean / ready")
                await expect(source).to_have_text("Self-bought")
                gap: float | None = await purchase.evaluate("""purchase => {
                    const status = purchase.querySelector('.tracking-pill');
                    const source = purchase.querySelector('.source-badge');
                    if (!status || !source) return null;
                    return source.getBoundingClientRect().top
                        - status.getBoundingClientRect().bottom;
                }""")
                assert gap is not None and gap >= 0
            assert not await page.evaluate(
                "document.documentElement.scrollWidth > innerWidth"
            )
        finally:
            await browser.close()
