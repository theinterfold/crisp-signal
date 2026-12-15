// Runs bench/index.html in Chrome or WebKit (Playwright) and samples the browser's memory.
//   node bench/run.mjs <chromium|webkit> <preset> [kind] [baseUrl]   (baseUrl defaults to `vite preview -c bench/vite.config.ts`, 5181;
//   the dev server is http://localhost:5180)
// Playwright is not a dependency of the app: `npm i --no-save playwright && npx playwright install webkit`.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(process.env.PLAYWRIGHT_FROM ?? import.meta.url)
const { chromium, webkit } = require('playwright')
const [engine = 'chromium', preset = 'secure-8192', kind = 'vote', base = 'http://localhost:5181'] = process.argv.slice(2)
const timeoutMs = Number(process.env.BENCH_TIMEOUT_MS ?? 1_800_000)

const server = await (engine === 'webkit' ? webkit : chromium).launchServer(
  engine === 'webkit' ? { headless: true } : { headless: true, channel: 'chrome' },
)
const rootPid = server.process().pid
const marker = engine === 'webkit' ? 'ms-playwright/webkit' : undefined

const processes = () =>
  execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [, pid, ppid, rss, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/) ?? []
      return { pid: +pid, ppid: +ppid, rssKiB: +rss, command }
    })
    .filter((p) => p.pid)

let peakTotal = 0
let currentTotal = 0
let peakSingle = { rssKiB: 0, command: '' }
const sample = () => {
  const all = processes()
  const mine = new Set([rootPid])
  for (let grew = true; grew; ) {
    grew = false
    for (const p of all) if (!mine.has(p.pid) && mine.has(p.ppid)) (mine.add(p.pid), (grew = true))
  }
  const own = all.filter((p) => mine.has(p.pid) || (marker && p.command.includes(marker)))
  const total = own.reduce((sum, p) => sum + p.rssKiB, 0)
  currentTotal = total
  peakTotal = Math.max(peakTotal, total)
  for (const p of own) if (p.rssKiB > peakSingle.rssKiB) peakSingle = { rssKiB: p.rssKiB, command: p.command.slice(0, 120) }
}
const phases = {}
let page
let sampling = false
const timer = setInterval(async () => {
  sample()
  if (!page || sampling) return
  sampling = true
  try {
    const name = await page.evaluate(() => window.__phase)
    if (name) (phases[name] ??= []).push(currentTotal)
  } catch {}
  sampling = false
}, 250)

const browser = await (engine === 'webkit' ? webkit : chromium).connect(server.wsEndpoint())
const context = await browser.newContext()
page = await context.newPage()
page.on('console', (message) => process.stderr.write(`[page] ${message.text().slice(0, 300)}\n`))
page.on('pageerror', (error) => process.stderr.write(`[pageerror] ${error}\n`))
page.on('crash', () => process.stderr.write('[page crashed]\n'))
const started = Date.now()
const url = `${base}/bench/?preset=${preset}&kind=${kind}${process.env.BENCH_PASS === '0' ? '&pass=0' : ''}&runs=${process.env.BENCH_RUNS ?? 2}`
await page.goto(url)
let outcome
try {
  await page.waitForFunction(() => window.__bench?.done === true, undefined, { timeout: timeoutMs, polling: 1000 })
  outcome = await page.evaluate(() => window.__bench)
} catch (error) {
  // A page that is still busy must not keep the runner from reporting and closing the browser.
  const partial = await Promise.race([page.evaluate(() => window.__bench).catch(() => null), new Promise((resolve) => setTimeout(() => resolve(null), 5000))])
  outcome = { error: `harness: ${String(error).slice(0, 300)}`, partial }
}
clearInterval(timer)
sample()
console.log(
  JSON.stringify(
    {
      engine,
      ...outcome,
      wallMs: Date.now() - started,
      peakRssTotalGiB: +(peakTotal / 1048576).toFixed(2),
      peakRssSingleProcessGiB: +(peakSingle.rssKiB / 1048576).toFixed(2),
      peakSingleProcess: peakSingle.command,
      rssAtPhaseGiB: Object.fromEntries(
        Object.entries(phases).map(([k, v]) => [k, { first: +(v[0] / 1048576).toFixed(2), last: +(v.at(-1) / 1048576).toFixed(2), min: +(Math.min(...v) / 1048576).toFixed(2) }]),
      ),
      loadAvg: execFileSync('sysctl', ['-n', 'vm.loadavg'], { encoding: 'utf8' }).trim(),
    },
    null,
    2,
  ),
)
await browser.close().catch(() => {})
await server.close().catch(() => {})
process.exit(0)
