#!/usr/bin/env node
// Dev tool (not shipped): send ONE real request to an AI provider and save the
// exchange, with the key removed, as a test fixture for the engine adapters.
//
// Every run is a real, possibly billed request on the key's account. Run it
// only with the key owner's agreement.
//
//   QAWB_RECORD_KEY=<key> node scripts/ai-record.mjs \
//     --request <request.json> --out <fixture.json> --label "<what this shows>" \
//     --model <model id> --auth bearer|x-api-key|x-goog-api-key|none
//
// <request.json>: {"method":"POST","url":"https://…","headers":{…},"body":{…}}
// with no credential in it; the script adds the key header itself. The key is
// read from the environment only (never argv, which other processes can see).
// Needs Node with type stripping (22.18+, 23.6+ or 24) to load recording.ts;
// Node's MODULE_TYPELESS_PACKAGE_JSON warning on that import is expected.

import { open, readFile, rm } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { assertNoSecret, scrubRecording, RECORDING_SCHEMA } from '../src/main/core/ai/engine/recording.ts';

const AUTH_HEADERS = {
  bearer: (key) => ['authorization', `Bearer ${key}`],
  'x-api-key': (key) => ['x-api-key', key],
  'x-goog-api-key': (key) => ['x-goog-api-key', key],
  none: () => null,
};
const TIMEOUT_MS = 300_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

function fail(message) {
  console.error(`ai-record: ${message}`);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    request: { type: 'string' },
    out: { type: 'string' },
    label: { type: 'string' },
    model: { type: 'string' },
    auth: { type: 'string', default: 'bearer' },
  },
  strict: true,
});
for (const name of ['request', 'out', 'label', 'model']) if (!values[name]) fail(`--${name} is required`);
const makeAuth = AUTH_HEADERS[values.auth];
if (!makeAuth) fail(`--auth must be one of ${Object.keys(AUTH_HEADERS).join(', ')}`);

const key = process.env.QAWB_RECORD_KEY ?? '';
if (values.auth !== 'none' && key.length === 0) fail('set QAWB_RECORD_KEY');
if (/[\s\u0000-\u001f]/.test(key)) fail('the key contains spaces or control characters');

let request;
try {
  request = JSON.parse(await readFile(values.request, 'utf8'));
} catch (e) {
  fail(`cannot read --request: ${e instanceof Error ? e.message : String(e)}`);
}
if (request?.method !== 'GET' && request?.method !== 'POST') fail('request.method must be GET or POST');
let url;
try {
  url = new URL(request.url);
} catch {
  fail('request.url is not a URL');
}
if (url.username || url.password) fail('request.url must not contain user info');
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
  fail('request.url must be https (http only to loopback)');
}
const headers = {};
for (const [k, v] of Object.entries(request.headers ?? {})) {
  if (typeof v !== 'string') fail(`header ${k} must be a string`);
  headers[k.toLowerCase()] = v;
}
for (const h of ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key']) {
  if (h in headers) fail(`request.json must not contain the ${h} header; the script adds the key`);
}
if (key && JSON.stringify(request).includes(key)) fail('request.json contains the key; remove it');
const auth = makeAuth(key);
if (auth) headers[auth[0]] = auth[1];
const body = request.method === 'POST' ? (request.body ?? null) : null;
if (body !== null && !headers['content-type']) headers['content-type'] = 'application/json';

// Claim the output file before sending, so a name clash never costs a request.
let outFile;
try {
  outFile = await open(values.out, 'wx');
} catch (e) {
  fail(`cannot create --out (it must not exist yet): ${e instanceof Error ? e.message : String(e)}`);
}
async function failAndRemove(message) {
  await outFile.close();
  await rm(values.out, { force: true });
  fail(message);
}

console.error(`ai-record: sending one real request to ${url.origin} (model ${values.model})`);
let res;
try {
  res = await fetch(url, {
    method: request.method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
} catch (e) {
  // Error text can echo the URL; it never holds the header-borne key.
  const cause = e instanceof Error && e.cause instanceof Error ? ` (${e.cause.message})` : '';
  await failAndRemove(`request failed: ${e instanceof Error ? e.message : String(e)}${cause}`);
}
const buf = Buffer.from(await res.arrayBuffer());
if (buf.byteLength > MAX_RESPONSE_BYTES) await failAndRemove('response larger than 16 MB; not recorded');
const text = buf.toString('utf8');
let resBody = text;
try {
  resBody = JSON.parse(text);
} catch {
  // keep text
}
const resHeaders = {};
res.headers.forEach((v, k) => {
  resHeaders[k] = v;
});

const secrets = key ? [key] : [];
let recording;
try {
  recording = scrubRecording(
  {
    schema: RECORDING_SCHEMA,
    label: values.label,
    recordedAt: new Date().toISOString(),
    model: values.model,
    request: { method: request.method, url: url.toString(), headers, body },
    response: { status: res.status, headers: resHeaders, body: resBody },
  },
  secrets,
  );
} catch (e) {
  await failAndRemove(`scrub failed, nothing saved: ${e instanceof Error ? e.message : String(e)}`);
}
const out = `${JSON.stringify(recording, null, 2)}\n`;
assertNoSecret(out, secrets);
await outFile.writeFile(out, 'utf8');
await outFile.close();
console.error(`ai-record: HTTP ${res.status}, saved ${values.out}`);
