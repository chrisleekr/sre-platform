import type { Page } from 'playwright';

// Links are left to the crawl, except same-page anchors such as evidence citations, which act as
// buttons. Header buttons hold the account and notification menus.
const CONTROLS =
  'main button, main summary, main input[type="checkbox"], main a[href^="#"], header button';
// A select inside a form only takes effect when the form is submitted.
const SELECTS = 'main select:not(form select)';
export const CLICK_SETTLE_MS = 1_000;

/**
 * Clicks every visible control in `<main>` and the header, and picks every option of each
 * standalone select, calling `visit` after each, so the recorder captures, and the replay checks,
 * the requests a visitor's clicks make, not only the page load. `reopen` restores the page after a
 * click navigated away or left a dialog open, so the next click lands on the page itself. The
 * recorder and the replay run the same sequence, so they click the same controls in the same order.
 * Returns the controls that could not be clicked even on a freshly opened page.
 * Limit: controls inside a dialog or a non-default tab are not clicked; text inputs and
 * submitted forms are not exercised.
 */
export async function exerciseControls(
  page: Page,
  reopen: () => Promise<void>,
  visit: (control: string) => Promise<void>,
): Promise<string[]> {
  const url = page.url();
  const unclicked: string[] = [];
  const controls = page.locator(CONTROLS);
  const dialogs = page.locator('[role="dialog"], [aria-modal="true"], dialog[open]');
  const click = (index: number) =>
    controls
      .nth(index)
      .click({ timeout: 2_000 })
      .then(
        () => true,
        () => false,
      );
  // The count is re-read each pass because a click can add or remove controls.
  for (let index = 0; index < (await controls.count()); index++) {
    const control = controls.nth(index);
    if (!(await control.isVisible()) || !(await control.isEnabled())) continue;
    const label = await describe(control);
    // A silent miss would leave the control untested, so a failed click retries on a fresh page.
    if (!(await click(index))) {
      await reopen();
      if (!(await click(index))) {
        unclicked.push(label);
        continue;
      }
    }
    await page.waitForTimeout(CLICK_SETTLE_MS);
    await visit(`"${label}"`);
    await page.keyboard.press('Escape');
    if (page.url() !== url || (await dialogs.count()) > 0) await reopen();
  }
  const selects = page.locator(SELECTS);
  for (let index = 0; index < (await selects.count()); index++) {
    const select = selects.nth(index);
    if (!(await select.isVisible()) || !(await select.isEnabled())) continue;
    const label = await describe(select);
    const values = await select
      .locator('option')
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    for (const value of values) {
      if (
        !(await select.selectOption(value, { timeout: 2_000 }).then(
          () => true,
          () => false,
        ))
      ) {
        unclicked.push(`${label} option ${value}`);
        continue;
      }
      await page.waitForTimeout(CLICK_SETTLE_MS);
      await visit(`"${label}" option ${value}`);
    }
  }
  return unclicked;
}

async function describe(control: ReturnType<Page['locator']>): Promise<string> {
  const text =
    (await control.getAttribute('aria-label')) ?? (await control.innerText().catch(() => '')) ?? '';
  return text.trim().replace(/\s+/g, ' ').slice(0, 60);
}
