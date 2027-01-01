'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const starter = require('../skills/markdownapi-starter/scripts/convert-url');

const fixture = (name) => fs.readFile(path.join(__dirname, 'fixtures', name), 'utf8');

test('converts a readable fixture into clean Markdown', async () => {
  const result = starter.convertHtml(
    new URL('https://example.com/articles/readable'),
    await fixture('article.html')
  );

  assert.equal(result.title, 'Readable Test Article');
  assert.match(result.markdown, /# Readable Test Article/);
  assert.match(result.markdown, /\*\*useful detail\*\*/);
  assert.doesNotMatch(result.markdown, /Ignore this navigation/);
  assert.match(result.markdown, /(?:- |\*\s+)First point/);
});

test('rejects a page without readable article content', async () => {
  const html = await fixture('empty.html');
  assert.throws(
    () => starter.convertHtml(new URL('https://example.com/empty'), html),
    /Could not extract readable article content/
  );
});

test('rejects non-public or invalid URLs without fetching them', () => {
  assert.throws(() => starter.validatePublicHttpUrl('not a URL'), /valid absolute HTTP/);
  assert.throws(() => starter.validatePublicHttpUrl('ftp://example.com/file'), /Only HTTP and HTTPS/);
  assert.throws(() => starter.validatePublicHttpUrl('http://localhost:3000'), /Only public URLs/);
  assert.throws(() => starter.validatePublicHttpUrl('http://127.0.0.1/admin'), /Only public URLs/);
  assert.throws(() => starter.validatePublicHttpUrl('http://169.254.169.254/latest/meta-data'), /Only public URLs/);
});

test('rejects private IPv6 literals without fetching them', () => {
  for (const url of [
    'http://[::1]/admin',
    'http://[::]/admin',
    'http://[::127.0.0.1]/admin',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[::ffff:7f00:1]/admin',
    'http://[fc00::1]/admin',
    'http://[fd12:3456::1]/admin',
    'http://[fe80::1]/admin',
    'http://[febf::1]/admin'
  ]) {
    assert.throws(() => starter.validatePublicHttpUrl(url), /Only public URLs/, url);
  }
});

test('writes exactly one output file using an injected fixed HTML response', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'markdownapi-starter-'));
  const outputPath = path.join(tempDir, 'article.md');
  const html = await fixture('article.html');
  const fetchImpl = async () => new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  const lookupImpl = (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  const result = await starter.run(['https://example.com/articles/readable', 'article.md'], { cwd: tempDir, fetchImpl, lookupImpl });
  assert.equal(result.outputPath, outputPath);
  assert.match(await fs.readFile(outputPath, 'utf8'), /Readable Test Article/);
  assert.deepEqual((await fs.readdir(tempDir)).sort(), ['article.md']);
});

test('strips nested docs navigation, sidebars, and breadcrumbs from Next.js/Docusaurus HTML', () => {
  const docsHtml = `<!doctype html>
  <html lang="en">
    <head><title>Workers Docs</title></head>
    <body>
      <div id="main-content">
        <nav aria-label="Breadcrumb"><ol><li><a href="/">Home</a></li><li>Workers</li></ol></nav>
        <div role="navigation"><p>Main menu</p><ul><li><a href="/kb">Knowledge base</a></li></ul></div>
        <div class="breadcrumb"><p>PreReadabilityCrumb</p></div>
        <div data-docs-sidebar="true"><p>PreReadabilitySidebar</p></div>
        <ul class="breadcrumbs"><li>Docs</li><li>Guide</li></ul>
        <article>
          <h1>Workers Docs</h1>
          <p>Deploy serverless code across the global edge network with zero configuration overhead.</p>
          <p>This second paragraph ensures sufficient article length after stripping docs navigation chrome.</p>
        </article>
      </div>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://docs.example.test/workers'), docsHtml);
  assert.match(result.markdown, /# Workers Docs/);
  assert.match(result.markdown, /Deploy serverless code/);
  assert.doesNotMatch(result.markdown, /Main menu/);
  assert.doesNotMatch(result.markdown, /Knowledge base/);
  assert.doesNotMatch(result.markdown, /PreReadabilityCrumb/);
  assert.doesNotMatch(result.markdown, /PreReadabilitySidebar/);
  assert.doesNotMatch(result.markdown, /Home/);
  assert.doesNotMatch(result.markdown, /Guide/);

  // Preservation guard + 80-char fail-safe fallback
  const wrapped = '<nav><article><h1>Title</h1><p>Keep main wrapped article.</p></article></nav><p>Auxiliary text exceeding eighty characters so fallback would not trigger on its own.</p>';
  assert.match(starter.stripNavigationBoilerplate(wrapped, 'https://docs.example.test', 80), /Keep main wrapped article/);

  const navOnly = '<nav>Long navigation menu exceeding eighty characters to test starter fallback preservation.</nav><p>Tiny</p>';
  assert.equal(starter.stripNavigationBoilerplate(navOnly, 'https://docs.example.test', 80), navOnly);
});

test('converts HTML tables into Markdown pipes and preserves fenced <pre> code blocks', () => {
  const richDocsHtml = `<!doctype html>
  <html lang="en">
    <head><title>CLI Flags Reference</title></head>
    <body>
      <article>
        <h1>CLI Flags Reference</h1>
        <p>Use the flags below to control Markdown extraction and output formatting safely.</p>
        <table>
          <thead><tr><th>Flag</th><th>Meaning</th></tr></thead>
          <tbody>
            <tr><td><code>--json</code></td><td>Emit JSON | structured output</td></tr>
            <tr><td><code>--quiet</code></td></tr>
          </tbody>
        </table>
        <pre class="language-js"><span>const a = 1;</span>\n<span>console.log(a);</span></pre>
        <p>This concluding paragraph keeps Readability confident about main article extraction.</p>
      </article>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://docs.example.test/flags'), richDocsHtml);
  assert.match(result.markdown, /\| Flag \| Meaning \|/);
  assert.match(result.markdown, /\| --- \| --- \|/);
  assert.match(result.markdown, /\| `--json` \| Emit JSON \\\| structured output \|/);
  assert.match(result.markdown, /\| `--quiet` \| {2}\|/);
  assert.match(result.markdown, /```js\nconst a = 1;\nconsole\.log\(a\);\n```/);
});

test('preserves data-language hints, <pre> line divs, headerless tables, and utility header stripping', () => {
  const html = `<!doctype html>
  <html lang="en">
    <head><title>API Errors</title></head>
    <body>
      <article>
        <header><ul><li><a href="/docs">Docs</a></li><li><a href="/login">Sign in</a></li></ul></header>
        <header><h1>API Errors</h1></header>
        <p>Standard error status codes and client code blocks for automated integrations.</p>
        <table>
          <tbody>
            <tr><td>200</td><td>OK</td></tr>
            <tr><td>400</td><td>Bad Request</td></tr>
          </tbody>
        </table>
        <pre data-language="python"><code><div>def check():</div><div>    return True</div></code></pre>
      </article>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://docs.example.test/errors'), html);
  assert.doesNotMatch(result.markdown, /Sign in/);
  assert.match(result.markdown, /# API Errors/);
  assert.match(result.markdown, /\| {2}\| {2}\|\n\| --- \| --- \|\n\| 200 \| OK \|\n\| 400 \| Bad Request \|/);
  assert.match(result.markdown, /```python\ndef check\(\):\n    return True\n```/);
});

test('strips glossary/tooltip link titles while preserving short meaningful titles', () => {
  const html = `<!doctype html>
  <html lang="en">
    <head><title>Pods Docs</title></head>
    <body>
      <article>
        <h1>Pods</h1>
        <p>A Pod manages one or more <a href="https://kubernetes.io/docs/concepts/containers/" class="glossary-tooltip" title="A lightweight and portable executable image that contains software and all of its dependencies.">containers</a> in a shared context alongside <a href="https://example.test/spec" title="Open RFC">documentation</a>.</p>
        <p>Also strips exact redundant titles like <a href="https://example.test/api" title="API Reference">API Reference</a> from links.</p>
        <p>Additional paragraph text to keep extraction comfortably above the minimum readability threshold.</p>
      </article>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://kubernetes.io/docs/concepts/workloads/pods/'), html);
  assert.match(result.markdown, /\[containers\]\(https:\/\/kubernetes\.io\/docs\/concepts\/containers\/\)/);
  assert.doesNotMatch(result.markdown, /lightweight and portable executable image/);
  assert.match(result.markdown, /\[documentation\]\(https:\/\/example\.test\/spec "Open RFC"\)/);
  assert.match(result.markdown, /\[API Reference\]\(https:\/\/example\.test\/api\)/);
});

test('blocks DNS rebinding SSRF and chunked responses exceeding 10 MB without Content-Length', async () => {
  let fetched = false;
  const fetchImpl = async () => {
    fetched = true;
    return new Response('<html><body>ok</body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    });
  };
  const evilLookup = (_host, _opts, cb) => cb(null, [{ address: '169.254.169.254', family: 4 }]);

  await assert.rejects(
    () => starter.fetchPublicHtml('https://rebind.evil.test/latest/meta-data', { fetchImpl, lookupImpl: evilLookup }),
    /private or reserved network/i
  );
  assert.equal(fetched, false);

  const bigLookup = (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
  const bigStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(starter.MAX_RESPONSE_BYTES + 1024));
      controller.close();
    }
  });
  const bigFetch = async () => new Response(bigStream, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });

  await assert.rejects(
    () => starter.fetchPublicHtml('https://example.test/huge', { fetchImpl: bigFetch, lookupImpl: bigLookup }),
    /exceeds 10 MB limit/
  );
});

test('unwraps nested Shiki/Tailwind code wrappers and strips line-number gutters through Readability', () => {
  const html = `<!doctype html>
  <html lang="en">
    <head><title>Row Level Security</title></head>
    <body>
      <article class="prose max-w-none">
        <h1>Row Level Security</h1>
        <p>Protect PostgreSQL tables with row-level policies scoped to the authenticated user identifier.</p>
        <div class="shiki group relative not-prose border rounded-lg shadow-codeblock">
          <button type="button">Copy</button>
          <div class="code-scroll" role="group" aria-roledescription="code block" aria-label="SQL, 2 lines">
            <pre><code><div class="group/row contents"><div aria-hidden="true" class="code-line-number">1</div><div class="code-line-content"><span>create policy "read own"</span></div></div><div class="group/row contents"><div aria-hidden="true" class="code-line-number">2</div><div class="code-line-content"><span>on todos for select using (true);</span></div></div></code></pre>
          </div>
        </div>
        <p>Additional explanation ensuring Readability treats the page as full technical documentation.</p>
      </article>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://supabase.com/docs/rls'), html);
  assert.match(result.markdown, /```sql\ncreate policy "read own"\non todos for select using \(true\);\n```/);
  assert.doesNotMatch(result.markdown, /^1$/m);
});

test('unwrapCodeWrapperDivs retains non-UI siblings and sanitizes unsafe link/image URLs', async () => {
  const html = `<!doctype html>
  <html lang="en">
    <head><title>Security And Siblings</title></head>
    <body>
      <article>
        <h1>Security And Siblings</h1>
        <p>Always verify <a href="javascript:alert(1)">click here</a> and <img src="data:image/svg+xml,<svg/>" alt="bad"> alongside <a href="https://example.test/ok">safe docs</a>.</p>
        <div class="code-box relative">
          <button type="button">Copy</button>
          <pre><code class="language-bash">echo "ok"</code></pre>
          <span>Important explanation after snippet</span>
        </div>
        <p>Additional documentation paragraph keeping extraction comfortably above the minimum length threshold.</p>
      </article>
    </body>
  </html>`;

  const result = starter.convertHtml(new URL('https://example.test/guide'), html);
  assert.match(result.markdown, /```bash\necho "ok"\n```/);
  assert.match(result.markdown, /Important explanation after snippet/);
  assert.doesNotMatch(result.markdown, /javascript:/i);
  assert.doesNotMatch(result.markdown, /data:image\/svg\+xml/i);
  assert.match(result.markdown, /\[safe docs\]\(https:\/\/example\.test\/ok\)/);

  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await assert.rejects(
      () => starter.fetchPublicHtml('https://example.com', { fetchImpl: async () => new Response('ok') }),
      /Custom fetchImpl is disallowed in production/
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }

  // Gzip decompression bomb test: tiny compressed stream expanding past MAX_RESPONSE_BYTES must fail 413
  const zlib = require('node:zlib');
  const { PassThrough } = require('node:stream');
  const hugePayload = zlib.gzipSync(Buffer.alloc(starter.MAX_RESPONSE_BYTES + 8192, 'a'));
  assert.ok(hugePayload.length < 100_000, 'Compressed fixture should stay tiny');
  const fakeRes = new PassThrough();
  fakeRes.headers = { 'content-encoding': 'gzip', 'content-type': 'text/html' };
  const readPromise = starter.readHttpResponseWithLimit(fakeRes, starter.MAX_RESPONSE_BYTES);
  fakeRes.end(hugePayload);
  await assert.rejects(() => readPromise, /exceeds 10 MB limit/);
});

test('CLI --help exits 0 cleanly and blocks path traversal outside cwd unless --allow-outside is set', async () => {
  const { execFileSync } = require('node:child_process');
  const scriptPath = path.join(__dirname, '../skills/markdownapi-starter/scripts/convert-url.js');
  const helpOut = execFileSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOut, /Usage: node scripts\/convert-url\.js/);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdapi-cli-jail-'));
  const fetchImpl = async () => new Response(`<!doctype html><html><head><title>Safe</title></head><body><article><h1>Safe</h1><p>${'word '.repeat(35)}</p></article></body></html>`, {
    status: 200,
    headers: { 'content-type': 'text/html' }
  });
  const lookupImpl = (_host, _opts, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);

  await assert.rejects(
    () => starter.run(['https://example.com/doc', '../escaped.md'], { cwd: tempDir, fetchImpl, lookupImpl }),
    /must stay inside the current working directory/
  );

  // Symlink / Windows junction escape check
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdapi-cli-outside-'));
  const linkInside = path.join(tempDir, 'escape-link');
  let linkCreated = false;
  try {
    await fs.symlink(outsideDir, linkInside, process.platform === 'win32' ? 'junction' : 'dir');
    linkCreated = true;
  } catch {
    // Skip symlink check if platform prohibits unprivileged symlinks
  }
  if (linkCreated) {
    await assert.rejects(
      () => starter.run(['https://example.com/doc', 'escape-link/pwned.md'], { cwd: tempDir, fetchImpl, lookupImpl }),
      /resolves outside the current working directory/
    );
  }
  await fs.rm(outsideDir, { recursive: true, force: true });

  const outsideTarget = path.resolve(tempDir, '../allowed-outside.md');
  try {
    const allowed = await starter.run(['https://example.com/doc', '../allowed-outside.md', '--allow-outside'], { cwd: tempDir, fetchImpl, lookupImpl });
    assert.equal(allowed.outputPath, outsideTarget);
  } finally {
    await fs.rm(outsideTarget, { force: true });
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
