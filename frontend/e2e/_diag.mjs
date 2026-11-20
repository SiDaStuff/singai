import { chromium } from 'playwright-core';
const b = await chromium.launch({ channel: 'msedge', headless: true });
const page = await b.newPage({ viewport: { width: 1000, height: 500 }, deviceScaleFactor: 2 });
await page.goto('http://127.0.0.1:15320/diag.html', { waitUntil: 'networkidle' });
await page.waitForTimeout(700);
await page.screenshot({ path: 'C:/Users/silas/Downloads/singai/frontend/diag-ro.png' });
await b.close();
console.log('saved')
