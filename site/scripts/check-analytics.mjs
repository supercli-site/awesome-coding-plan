import { chromium } from 'playwright'

const siteUrl = 'https://plan.supercli.site'
const expectedCommit = process.env.ANALYTICS_EXPECTED_COMMIT
const analyticsUrl = 'https://api.webkubor.online/v1/analytics/events'

if (!expectedCommit) throw new Error('ANALYTICS_EXPECTED_COMMIT is required')

async function waitForDeployment() {
  const deadline = Date.now() + 120_000
  let lastCommit = 'unavailable'

  while (Date.now() < deadline) {
    try {
      const response = await fetch(new URL('/deployment.json', siteUrl), { cache: 'no-store' })
      if (response.ok) {
        const deployment = await response.json()
        lastCommit = deployment.commit ?? 'missing'
        if (lastCommit === expectedCommit) return
      }
    } catch (error) {
      lastCommit = error.message
    }
    await new Promise((resolve) => setTimeout(resolve, 5000))
  }

  throw new Error(`Published site did not serve ${expectedCommit}; last commit: ${lastCommit}`)
}

await waitForDeployment()

const browser = await chromium.launch({ headless: true })
try {
  async function monitorCsp(page) {
    await page.addInitScript(() => {
      window.addEventListener('securitypolicyviolation', (event) => {
        if (event.blockedURI.includes('api.webkubor.online')) {
          window.__analyticsCspViolations ??= []
          window.__analyticsCspViolations.push(event.blockedURI)
        }
      })
    })
  }

  const negativeControl = await browser.newPage()
  const siteOrigin = new URL(siteUrl).origin
  const blockedPolicy = "default-src 'self'; script-src 'unsafe-inline'; connect-src 'self'"
  let blockedRequestCount = 0
  await monitorCsp(negativeControl)
  await negativeControl.route((url) => {
    const requestedUrl = new URL(url)
    return requestedUrl.origin === siteOrigin && requestedUrl.pathname === '/'
  }, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      headers: { 'Content-Security-Policy': blockedPolicy },
      body: `<script>fetch('${analyticsUrl}', { method: 'POST', mode: 'no-cors' }).catch(() => {})</script>`,
    })
  })
  await negativeControl.route(analyticsUrl, async (route) => {
    blockedRequestCount += 1
    await route.abort('blockedbyclient')
  })
  const negativeResponse = await negativeControl.goto(siteUrl)
  if (negativeResponse?.headers()['content-security-policy'] !== blockedPolicy) {
    throw new Error('CSP negative control did not serve the restrictive test policy')
  }
  await negativeControl.waitForFunction(() => window.__analyticsCspViolations?.length, undefined, { timeout: 1500 })
  const negativeControlViolations = await negativeControl.evaluate(() => window.__analyticsCspViolations ?? [])
  if (!negativeControlViolations.length || blockedRequestCount) {
    throw new Error('CSP negative control did not detect a blocked analytics connection')
  }
  await negativeControl.close()

  const page = await browser.newPage()
  const pageErrors = []
  let interceptedPosts = 0
  let analyticsResponse

  await monitorCsp(page)
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('response', (response) => {
    if (response.url() === analyticsUrl && response.request().method() === 'POST') {
      analyticsResponse = response
    }
  })
  await page.route(analyticsUrl, async (route) => {
    if (route.request().method() === 'POST') {
      interceptedPosts += 1
      const body = route.request().postDataJSON()
      await route.continue({ postData: JSON.stringify({ ...body, is_probe: true }) })
      return
    }
    await route.continue()
  })

  const response = await page.goto(siteUrl, { waitUntil: 'networkidle', timeout: 30_000 })
  if (!response?.ok()) throw new Error(`Published page returned ${response?.status() ?? 'no response'}`)
  if (new URL(page.url()).hostname !== 'plan.supercli.site') {
    throw new Error(`Expected production host, got ${page.url()}`)
  }

  const observedViolations = await page.evaluate(() => window.__analyticsCspViolations ?? [])
  if (observedViolations.length) throw new Error(`CSP blocked analytics connection: ${observedViolations.join(', ')}`)
  if (pageErrors.length) throw new Error(`Browser page error: ${pageErrors.join('; ')}`)
  if (interceptedPosts !== 1) {
    throw new Error(`Expected one analytics POST, got ${interceptedPosts}`)
  }
  if (!analyticsResponse?.ok()) {
    throw new Error(`Analytics probe failed: HTTP ${analyticsResponse?.status() ?? 'no response'}`)
  }

  console.log(`Browser analytics check passed for ${expectedCommit}; probe returned HTTP ${analyticsResponse.status()}.`)
} finally {
  await browser.close()
}
