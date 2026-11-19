// Fenced code blocks get a copy button, and each button copies ITS OWN block.
// (A `var` in the renderer's loop once made every button copy the last block.)
// Runs the panel's real renderMarkdown/copyButton/CSS in a page: no gateway needed.
const { chromium } = require('playwright');
const fs = require('fs'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../../server/public/panel.html'), 'utf8');
function func(name) {
  const a = src.indexOf('  function ' + name + '(');
  if (a < 0) throw new Error('missing function ' + name);
  let d = 0;
  for (let k = src.indexOf('{', a); k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}' && --d === 0) return src.slice(a, k + 1);
  }
}
const css = src.split('\n').filter((l) => /^\s*(\.copybtn|\.code-block|\.content pre|\.content code|@media \(hover: none\) \{ \.code-block)/.test(l)).join('\n');
const html = `<!doctype html><meta charset=utf-8><style>:root{--surface:#fff;--surface-2:#f6f7f6;--border:#ddd;--faint:#888;--accent:#0a7;--mono:monospace}${css}</style>
<div class="content" id="out"></div><script>
function icon(){return document.createElement('i');}
function renderInline(t){return document.createTextNode(t);}
${func('renderMarkdown')}\n${func('copyButton')}\n${func('fallbackCopy')}
document.getElementById('out').appendChild(renderMarkdown("one\\n\\n\`\`\`sh\\nfirst line\\nsecond line\\n\`\`\`\\n\\ntwo\\n\\n\`\`\`\\nlast block\\n\`\`\`"));
</script>`;
(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const p = await c.newPage();
  // A secure origin (localhost), or navigator.clipboard does not exist.
  await p.route('http://localhost/t', (r) => r.fulfill({ contentType: 'text/html', body: html }));
  await p.goto('http://localhost/t');
  const eq = (a, e, m) => { if (JSON.stringify(a) !== JSON.stringify(e)) throw new Error(m + ': ' + JSON.stringify(a) + ' !== ' + JSON.stringify(e)); };
  eq(await p.locator('.code-block > .copybtn').count(), 2, 'one button per block');
  eq(await p.locator('.code-block > .copybtn').first().evaluate((e) => getComputedStyle(e).opacity), '0', 'hidden at rest on a hover device');
  await p.locator('.code-block').first().hover();
  await p.waitForTimeout(250);
  eq(await p.locator('.code-block > .copybtn').first().evaluate((e) => getComputedStyle(e).opacity), '1', 'shown on hover');
  await p.locator('.code-block > .copybtn').first().click();
  await p.waitForTimeout(150);
  eq(await p.evaluate(() => navigator.clipboard.readText()), 'first line\nsecond line', 'first button copies the first block');
  await p.locator('.code-block').nth(1).hover();
  await p.locator('.code-block > .copybtn').nth(1).click();
  await p.waitForTimeout(150);
  eq(await p.evaluate(() => navigator.clipboard.readText()), 'last block', 'second button copies the second block');
  eq(await p.locator('.code-block > .copybtn').nth(1).getAttribute('aria-label'), 'Copy code', 'accessible name');
  await b.close();
  console.log('code-copy: ok');
})().catch((e) => { console.error(e); process.exit(1); });
