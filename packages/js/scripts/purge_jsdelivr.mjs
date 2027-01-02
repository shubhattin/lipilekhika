// Purges jsDelivr's cache of the unversioned and `@latest` lipilekhika URLs after a release, so
// `https://cdn.jsdelivr.net/npm/lipilekhika` (and the other files the docs link without a version)
// serve the new version right away instead of after jsDelivr's cache expires (up to 7 days for
// version aliases like `latest`, per jsDelivr's README). The purge API needs no key, but jsDelivr
// rate-limits it and says access is given on request (d@jsdelivr.com), so it may stop working.
// Versioned URLs (`lipilekhika@1.2.0/...`) never need this: they are immutable.
//
// Runs in `release_js.yml` after `npm publish` to the `latest` tag, best effort: the release is
// already published, so a failed purge only warns. It can also be run by hand (or the URLs pasted
// in https://www.jsdelivr.com/tools/purge):
//
//   node scripts/purge_jsdelivr.mjs                       purge now
//   node scripts/purge_jsdelivr.mjs --version 1.2.0       first wait until jsDelivr resolves
//                                                         `latest` to 1.2.0 (purging before that
//                                                         would cache the old version again)
//   node scripts/purge_jsdelivr.mjs --list                print the URLs, purge nothing
const PACKAGE = 'lipilekhika';

// the files linked without a version (README, docs, docs examples, the `jsdelivr` field of
// package.json for the bare package URL); '' is the package itself
const FILES = [
  '',
  '/dist/lipilekhika.umd.js',
  '/dist/esm/index.mjs',
  '/dist/esm/typing.mjs',
  '/dist/esm/wasm.browser.mjs',
  '/dist/esm/wasm_slim.mjs',
  '/dist/lipilekhika.wasm'
];
const PATHS = FILES.flatMap((file) => [`/npm/${PACKAGE}${file}`, `/npm/${PACKAGE}@latest${file}`]);

const WAIT_TIMEOUT_MS = 5 * 60_000;
const WAIT_INTERVAL_MS = 15_000;
const PURGE_ATTEMPTS = 3;

const IN_CI = process.env.GITHUB_ACTIONS === 'true';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function warn(message) {
  console.warn(IN_CI ? `::warning title=jsDelivr purge::${message}` : `warning: ${message}`);
}

function parseArgs(argv) {
  const opts = { version: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--version') opts.version = argv[++i];
    else if (arg === '--list') opts.list = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (opts.version === undefined) throw new Error('--version needs a value');
  return opts;
}

async function resolvedLatest() {
  const res = await fetch(
    `https://data.jsdelivr.com/v1/packages/npm/${PACKAGE}/resolved?specifier=latest`,
    { headers: { 'cache-control': 'no-cache' } }
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).version;
}

/** Waits until jsDelivr resolves `latest` to `version`; false on timeout. */
async function waitForVersion(version) {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    let seen;
    try {
      seen = await resolvedLatest();
    } catch (err) {
      seen = `error (${err.message})`;
    }
    if (seen === version) {
      console.log(`jsDelivr resolves ${PACKAGE}@latest to ${version}`);
      return true;
    }
    if (Date.now() >= deadline) return false;
    console.log(`jsDelivr resolves ${PACKAGE}@latest to ${seen}, waiting for ${version}...`);
    await sleep(WAIT_INTERVAL_MS);
  }
}

/** Purges one path, retrying; returns an error message or null. */
async function purge(path) {
  let error = null;
  for (let attempt = 1; attempt <= PURGE_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(5_000 * attempt);
    try {
      const res = await fetch(`https://purge.jsdelivr.net${path}`);
      const body = await res.text();
      if (!res.ok) {
        error = `HTTP ${res.status}: ${body.slice(0, 200)}`;
        continue;
      }
      let json;
      try {
        json = JSON.parse(body);
      } catch {
        error = `unexpected response: ${body.slice(0, 200)}`;
        continue;
      }
      // { id, status, timestamp, paths: { [path]: { throttled, providers } } }
      const result = json.paths?.[path];
      if (result?.throttled) {
        error = 'throttled';
        continue;
      }
      return null;
    } catch (err) {
      error = err.message;
    }
  }
  return error;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    for (const path of PATHS) console.log(`https://cdn.jsdelivr.net${path}`);
    return;
  }

  if (opts.version && !(await waitForVersion(opts.version))) {
    warn(
      `jsDelivr did not resolve ${PACKAGE}@latest to ${opts.version} within ` +
        `${WAIT_TIMEOUT_MS / 60_000} min; purging anyway (if the old version is cached again, ` +
        `run this again later)`
    );
  }

  const failed = [];
  for (const path of PATHS) {
    const error = await purge(path);
    const url = `https://cdn.jsdelivr.net${path}`;
    if (error) {
      failed.push(url);
      console.log(`  FAIL  ${url} (${error})`);
    } else {
      console.log(`  ok    ${url}`);
    }
  }

  if (failed.length) {
    warn(
      `${failed.length} of ${PATHS.length} URLs were not purged; purge them at ` +
        `https://www.jsdelivr.com/tools/purge or run scripts/purge_jsdelivr.mjs again: ` +
        failed.join(' ')
    );
    process.exitCode = 1;
    return;
  }
  console.log(`purged ${PATHS.length} jsDelivr URLs`);
}

main().catch((err) => {
  warn(err.message);
  process.exitCode = 1;
});
