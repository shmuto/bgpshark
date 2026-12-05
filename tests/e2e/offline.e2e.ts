import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { corruptCapture, evpnCapture, loadCapture, loadSample, openMessagesAfterLoad, runSql, waitForDatabase } from './helpers'

const SAMPLE = new URL('../../public/sample.pcapng', import.meta.url).pathname

/**
 * The app makes no third-party requests. The README says so, the production
 * CSP enforces it (`connect-src 'self' blob: data:`), and this is the test
 * that keeps it true.
 *
 * It exists because it once was not. The DuckDB loader inserted rows through
 * `read_json_auto`, and the JSON reader is a DuckDB *extension* — fetched from
 * `extensions.duckdb.org` the first time it is used. In development that
 * download succeeds and everything looks fine; behind the production CSP it
 * cannot, so loading any capture failed and the SQL console was dead on the
 * deployed site. The whole end-to-end suite missed it, because it drives the
 * dev server, and the dev server ships no CSP.
 *
 * So the assertion is not "the CSP is configured" — it is "nothing was asked
 * of the network", which holds whether or not a policy is there to catch it.
 */
test.describe('the app makes no third-party requests', () => {
  test('loading a capture and querying it stays on our own origin', async ({ page, baseURL }) => {
    const origin = new URL(baseURL!).origin
    const foreign: string[] = []

    page.on('request', (request) => {
      const url = request.url()
      // data: and blob: are the app's own bytes under another name.
      if (url.startsWith('data:') || url.startsWith('blob:')) return
      if (!url.startsWith(origin)) foreign.push(`${request.method()} ${url}`)
    })

    await loadSample(page)

    // The SQL console is where the extension fetch used to be triggered, so
    // getting a real answer out of it is part of the assertion rather than a
    // second test: a query that returns rows proves the loader populated the
    // tables without the JSON reader.
    await page.getByRole('link', { name: 'SQL', exact: true }).click()
    const body = await runSql(page, 'select count(*) as n from packets')
    expect(body).not.toContain('Error:')
    expect(body).toContain('Results (1 rows)')

    expect(foreign, `unexpected off-origin requests:\n${foreign.join('\n')}`).toEqual([])
  })

  test('every table the loader writes is populated, extension-free', async ({ page }) => {
    // EVPN exercises the widest set of columns — list columns, nullable
    // integers, the extended-community strings — which is where a transport
    // that is not JSON is most likely to differ from one that was.
    await loadCapture(page, 'evpn-fabric.pcap', evpnCapture())
    await openMessagesAfterLoad(page)
    await expect(page.getByText(/Showing \d+ of \d+ packets/)).toBeVisible()

    await page.getByRole('link', { name: 'SQL', exact: true }).click()
    const body = await runSql(
      page,
      `select
         (select count(*) from packets)              as packets,
         (select count(*) from messages)             as messages,
         (select count(*) from nlri)                 as nlri,
         (select count(*) from withdrawn)            as withdrawn,
         (select count(*) from extended_communities) as ext_comms,
         (select count(*) from as_path)              as as_path`
    )
    expect(body).not.toContain('Error:')
    // A zero in any of these is the failure mode this guards: a load that
    // "succeeded" into empty tables reads as "no packets matched" everywhere.
    expect(body).not.toMatch(/\b0\b/)
  })

  test('a capture with parse warnings still loads its list column', async ({ page }) => {
    // parse_warnings is VARCHAR[], the one column whose literal form differs
    // most between JSON and VALUES — and it is empty on a clean capture, so a
    // capture that actually warns is the only place the difference shows.
    await loadCapture(page, 'truncated.pcapng', corruptCapture(readFileSync(SAMPLE)))
    await expect(page.getByText(/warnings? loading this capture/)).toBeVisible()

    await page.getByRole('link', { name: 'SQL', exact: true }).click()
    const body = await runSql(
      page,
      'select count(*) as rows_loaded, coalesce(max(len(parse_warnings)), 0) as widest from packets'
    )
    expect(body).not.toContain('Error:')
    expect(body).toContain('Results (1 rows)')
  })

  test('loading a capture compiles no strings as code', async ({ page }) => {
    // The production CSP's `script-src 'self' 'wasm-unsafe-eval'` forbids
    // `eval` and `new Function`, and the dev server this suite drives has no
    // CSP — the same gap the extension fetch slipped through. Arrow's
    // builders (`vectorFromArray` and friends) compile their null checks with
    // `new Function`, so a loader that used them worked here and failed on the
    // deployed site. Making both throw is the part of that policy a test can
    // reproduce without one.
    //
    // A Proxy rather than a replacement, so `x instanceof Function` and
    // everything else that reads the global still sees the real constructor.
    await page.addInitScript(() => {
      const refuse = (): never => {
        throw new EvalError('string compiled as code (the production CSP refuses this)')
      }
      globalThis.Function = new Proxy(Function, { apply: refuse, construct: refuse })
      globalThis.eval = refuse
    })
    const refused: string[] = []
    page.on('console', (message) => {
      if (message.text().includes('the production CSP refuses this')) refused.push(message.text())
    })

    await loadSample(page)

    // A load that failed says so here, and disables the editor — which would
    // otherwise surface as a click timing out, not as the reason.
    await page.getByRole('link', { name: 'SQL', exact: true }).click()
    await expect(page.getByText(/could not be loaded into DuckDB/)).toBeHidden()
    const body = await runSql(page, 'select count(*) as n from packets')
    expect(body).not.toContain('Error:')
    expect(body).toContain('Results (1 rows)')
    expect(refused).toEqual([])
  })
})

/**
 * DuckDB is fetched and started only for the SQL Console. It used to load
 * every capture in the background, which held the main thread for seconds on
 * a large one and ran the worker out of memory on a dense one — for a backend
 * only the console needs. Every other screen reads the parsed packets.
 */
test('DuckDB is not fetched until the SQL Console is opened', async ({ page }) => {
  const duckdb: string[] = []
  page.on('request', (request) => {
    if (/duckdb/i.test(new URL(request.url()).pathname)) duckdb.push(request.url())
  })

  await loadSample(page)
  for (const tab of ['Sessions', 'Routes', 'Messages']) {
    await page.getByRole('link', { name: tab, exact: true }).click()
    await page.waitForLoadState('networkidle')
  }
  expect(duckdb, 'DuckDB was requested before the SQL Console opened').toEqual([])

  await page.getByRole('link', { name: 'SQL', exact: true }).click()
  await waitForDatabase(page)
  expect(duckdb.length).toBeGreaterThan(0)
})
