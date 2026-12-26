import { test, expect, type Page } from '@playwright/test'

// The colour and brightness picker, on a light's own page. Each test opens a
// mocked light that is on, so the picker is always there: these used to look
// for an older picker on an unmocked page and skipped themselves every run.

const COLOUR_LIGHT = {
  id: 'lifx-colour',
  uuid: 'uuid-colour',
  label: 'Reading Lamp',
  connected: true,
  power: 'on',
  brightness: 0.6,
  color: { hue: 200, saturation: 0.8, kelvin: 3500 },
  group: { id: 'g1', name: 'Living' },
  location: { id: 'l1', name: 'Home' },
  product: {
    name: 'LIFX Colour',
    capabilities: { has_color: true, has_variable_color_temp: true, min_kelvin: 1500, max_kelvin: 9000 },
  },
}

const WHITE_LIGHT = {
  ...COLOUR_LIGHT,
  id: 'lifx-white',
  uuid: 'uuid-white',
  label: 'Hall Light',
  color: { hue: 0, saturation: 0, kelvin: 2700 },
  product: {
    name: 'LIFX White',
    capabilities: { has_color: false, has_variable_color_temp: true, min_kelvin: 2700, max_kelvin: 6500 },
  },
}

async function mockLightPage(page: Page) {
  // Anything not mocked below answers empty, so nothing reaches a server
  await page.route('**/api/**', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  )
  await page.route('**/api/auth/get-session', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        session: { id: 'test-session', userId: 'test-user', expiresAt: '2099-01-01T00:00:00.000Z' },
        user: { id: 'test-user', name: 'Test User', email: 'test@example.com', role: 'admin' },
      }),
    }),
  )
  await page.route('**/api/system/notifications/count', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ count: 0 }) }),
  )
  await page.route('**/api/lifx/lights', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([COLOUR_LIGHT, WHITE_LIGHT]) }),
  )
  await page.route('**/api/lifx/lights/*/usage', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ lightId: 'x', room: null, scenes: [], indicatorRole: null }),
    }),
  )
}

async function openLight(page: Page, light: typeof COLOUR_LIGHT) {
  await mockLightPage(page)
  await page.goto(`/lights/${light.id}`)
  await expect(page.getByRole('heading', { name: light.label, level: 1 })).toBeVisible()
}

test.describe('ColorBrightnessPicker', () => {
  test('a colour light shows the colour wheel, with Colours and Whites to switch between', async ({ page }) => {
    await openLight(page, COLOUR_LIGHT)

    const colours = page.getByRole('button', { name: 'Colours', exact: true })
    const whites = page.getByRole('button', { name: 'Whites', exact: true })
    await expect(colours).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('group', { name: /^Colour wheel/ })).toBeVisible()

    await whites.click()
    await expect(whites).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('listbox', { name: 'Colour temperature presets' })).toBeVisible()
    await expect(page.getByRole('group', { name: /^Colour wheel/ })).toHaveCount(0)
  })

  test('the colour wheel is large enough to drag on a phone', async ({ page }) => {
    await openLight(page, COLOUR_LIGHT)
    const box = await page.getByRole('group', { name: /^Colour wheel/ }).boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(160)
    expect(box!.height).toBeGreaterThanOrEqual(160)
  })

  test('brightness runs from 0 to 100 and shows the light\'s level', async ({ page }) => {
    await openLight(page, COLOUR_LIGHT)
    const slider = page.getByRole('slider', { name: 'Brightness' })
    await expect(slider).toHaveAttribute('aria-valuemin', '0')
    await expect(slider).toHaveAttribute('aria-valuemax', '100')
    await expect(slider).toHaveAttribute('aria-orientation', 'vertical')
    // The mocked light is at 60%
    await expect(slider).toHaveAttribute('aria-valuenow', '60')
    await expect(page.getByText('☀ 60%')).toBeVisible()
  })

  test('the brightness thumb is touch-friendly (>= 24px)', async ({ page }) => {
    await openLight(page, COLOUR_LIGHT)
    const box = await page.getByRole('slider', { name: 'Brightness' }).boundingBox()
    expect(box).not.toBeNull()
    expect(box!.width).toBeGreaterThanOrEqual(24)
    expect(box!.height).toBeGreaterThanOrEqual(24)
  })

  test('a white-only light shows colour temperature presets and no colour controls', async ({ page }) => {
    await openLight(page, WHITE_LIGHT)
    await expect(page.getByRole('listbox', { name: 'Colour temperature presets' })).toBeVisible()
    await expect(page.getByText('Temp: 2700K')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Colours', exact: true })).toHaveCount(0)
    await expect(page.getByRole('group', { name: /^Colour wheel/ })).toHaveCount(0)
  })
})
