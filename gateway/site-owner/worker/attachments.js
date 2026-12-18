/* Compiled into the Worker by build.mjs. Do not export functions from this file. */
const attachmentLimit = 512 * 1024;
const attachmentChunk = 48 * 1024;
const attachmentUri = 'ui://local-bridge/save-file.html';
const attachmentImports = 'import_chatgpt_file';
const attachmentExports = 'prepare_chatgpt_download';
const attachmentPathSchema = { type: 'string', minLength: 1, maxLength: 4096 };
const attachmentDescriptors = [
  {
    name: attachmentImports, title: 'Save ChatGPT file to Windows',
    description: 'Save one explicitly selected ChatGPT file (up to 512 KiB) at an explicit Windows path. Creates only; never overwrites. Reuse the key to resume the same transfer.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        path: attachmentPathSchema,
        idempotency_key: { type: 'string', minLength: 1, maxLength: 120 },
        file: {
          type: 'object', additionalProperties: false, required: ['download_url', 'file_id'],
          properties: { download_url: { type: 'string' }, file_id: { type: 'string' }, mime_type: { type: 'string' }, file_name: { type: 'string' } },
        },
      },
      required: ['path', 'file', 'idempotency_key'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { 'openai/fileParams': ['file'] },
  },
  {
    name: attachmentExports, title: 'Prepare Windows file for ChatGPT',
    description: 'Read one Windows file up to 512 KiB and show a private Save to ChatGPT button. Nothing is saved to the ChatGPT Library until the owner presses Save.',
    inputSchema: {
      type: 'object', additionalProperties: false, properties: { path: attachmentPathSchema }, required: ['path'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri: attachmentUri }, 'openai/outputTemplate': attachmentUri },
  },
];

const attachmentPage = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{color-scheme:light dark;--ink:light-dark(#191714,#ede6db);--muted:light-dark(#51473e,#bdb5a9);--edge:light-dark(#795035,#c39675);--surface:light-dark(#ede6db,#191919)}*{box-sizing:border-box}body{font:1rem/1.5 system-ui,sans-serif;margin:0;padding:1rem;color:var(--ink);overflow-wrap:anywhere}.widget-brand{display:flex;align-items:center;gap:8px;font:400 1.05rem "Bodoni MT",Didot,"Times New Roman",serif;letter-spacing:.14em;margin-bottom:14px}.widget-brand .mark{width:25px;height:23px;color:var(--edge)}.widget-brand:after{content:"";height:3px;flex:1;background:linear-gradient(90deg,#795035,#d4a27c,#795035);clip-path:polygon(0 0,74% 0,78% 55%,100% 55%,100% 100%,77% 100%,73% 45%,0 45%)}h2{font-size:1.15rem;margin:0 0 .45rem;font-weight:600}p{margin:.45rem 0 .85rem;overflow-wrap:anywhere;color:var(--muted)}button{font:inherit;min-height:44px;padding:.65rem 1rem;border:1px solid var(--edge);border-radius:3px;background:var(--surface);color:var(--ink);cursor:pointer}button:disabled{cursor:default;opacity:.55}button:focus-visible{outline:2px solid var(--edge);outline-offset:3px}#meta{font-size:.85rem;color:var(--muted);margin-top:-.35rem}.row{display:flex;flex-wrap:wrap;gap:.5rem}@media (max-width:480px){body{padding:.75rem}.row{flex-direction:column}button{width:100%}}@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
</style>
<div class="widget-brand"><svg class="mark" viewBox="0 0 96 80" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 8H39L87 72H70L33 19H5Z"/><path d="M39 32L47 44L23 72H9Z"/></svg><span>SYNAPSE</span></div>
<h2>Save Windows file</h2>
<p id="filename">Waiting for the private transfer.</p>
<p id="meta"></p>
<button type="button" id="save" disabled>Save to ChatGPT</button>
<p id="status" role="status" aria-live="polite"></p>
<script>
const filename = document.querySelector('#filename');
const meta = document.querySelector('#meta');
const save = document.querySelector('#save');
const status = document.querySelector('#status');
function sizeLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
}
function attachmentFromHost() {
  const m = window.openai?.toolResponseMetadata;
  return m?.mcp_tool_result?._meta?.localBridgeAttachment ??
         m?.call_tool_result?._meta?.localBridgeAttachment ??
         m?.localBridgeAttachment;
}
function update() {
  const item = attachmentFromHost();
  if (!item?.filename || typeof item.data_base64 !== 'string') return;
  filename.textContent = item.filename;
  if (meta) meta.textContent = [sizeLabel(item.bytes), typeof item.sha256 === 'string' ? 'SHA-256 ' + item.sha256.slice(0, 12) + '…' : ''].filter(Boolean).join(' · ');
  save.disabled = typeof window.openai?.uploadFile !== 'function';
  if (save.disabled) status.textContent = 'Saving files is unavailable in this ChatGPT client.';
}
window.addEventListener('openai:set_globals', update);
update();
save.addEventListener('click', async () => {
  const item = attachmentFromHost();
  if (!item || typeof window.openai?.uploadFile !== 'function') return;
  save.disabled = true;
  status.textContent = 'Saving…';
  try {
    const bytes = Uint8Array.from(atob(item.data_base64), ch => ch.charCodeAt(0));
    if (bytes.length !== item.bytes) throw new Error('Invalid length');
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('');
    if (hex !== item.sha256) throw new Error('Invalid checksum');
    const file = new File([bytes], item.filename, { type: 'application/octet-stream' });
    const result = await window.openai.uploadFile(file, { library: true });
    if (!result?.fileId) throw new Error('No file ID');
    status.textContent = 'File uploaded to ChatGPT.';
  } catch {
    status.textContent = 'The file could not be saved. You can retry.';
    save.disabled = false;
  }
});
</script>`;

function attachmentError(category, message, outcome) {
  return new GatewayError(category, message, outcome);
}

function checkAttachmentPath(path) {
  if (typeof path !== 'string' || !path.trim() || path.length > 4096 || /[\u0000-\u001f]/.test(path)) {
    throw attachmentError('invalid_arguments', 'Provide an explicit Windows file path.');
  }
}

function attachmentSource(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw attachmentError('attachment_source_invalid', 'ChatGPT passed no selected-file object. Attach the file with the file picker, not a file ID or URL in the prompt.');
  }
  if (typeof file.download_url !== 'string' || !file.download_url || typeof file.file_id !== 'string' || !file.file_id) {
    throw attachmentError('attachment_source_invalid', 'ChatGPT did not supply both required selected-file fields. Reattach the actual file with the file picker.');
  }
  if (!file || typeof file.download_url !== 'string' || file.download_url.length > 8192 ||
      typeof file.file_id !== 'string' || !/^[A-Za-z0-9_-]{6,200}$/.test(file.file_id)) {
    throw attachmentError('attachment_source_invalid', 'The selected-file URL or ID did not match the supported format.');
  }
  let url;
  try { url = new URL(file.download_url); } catch {}
  // No general URL fetcher. Expand this exact list only after verifying a host
  // used by ChatGPT file parameters, and never follow redirects.
  if (!url || url.protocol !== 'https:') {
    throw attachmentError('attachment_source_invalid', 'ChatGPT did not supply a valid HTTPS file address.');
  }
  if (url.port || url.username || url.password || url.hash) {
    throw attachmentError('attachment_source_invalid', 'The HTTPS file address contained an unsupported port, credential or fragment.');
  }
  if (!new Set(['files.oaiusercontent.com', 'sdmntprnortheu.oaiusercontent.com', 'sdmntprdenmarkeast.oaiusercontent.com']).has(url.hostname)) {
    // Diagnostic only. A hostname never authorizes a fetch; do not include
    // the path/query, which can contain the signed attachment credential.
    const host = /^[a-z0-9.-]{1,100}$/.test(url.hostname) ? url.hostname : 'unrecognized hostname';
    throw attachmentError('attachment_source_invalid', 'The ChatGPT file address used an unapproved host: ' + host + '.');
  }
  return url;
}

async function attachmentReadSource(url) {
  const signal = AbortSignal.timeout(8000);
  let reader;
  try {
    const response = await fetch(url, { method: 'GET', redirect: 'manual', signal });
    if (!response.ok || !response.body) throw new Error('Download not available');
    const limit = Number(response.headers.get('content-length'));
    if (limit > attachmentLimit) throw attachmentError('attachment_too_large', 'Attachments are limited to 512 KiB.');
    reader = response.body.getReader();
    const result = new Uint8Array(attachmentLimit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) return result.subarray(0, size);
      if (size + value.byteLength > result.length) throw attachmentError('attachment_too_large', 'Attachments are limited to 512 KiB.');
      result.set(value, size);
      size += value.byteLength;
    }
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw attachmentError('attachment_source_unavailable', 'Could not read the selected ChatGPT file. Select it again and reuse the same transfer key.');
  } finally {
    if (reader) void reader.cancel().catch(() => {});
  }
}

function encodeAttachment(bytes) {
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

async function attachmentHash(bytes) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

async function attachmentGateway(name, args, env) {
  const result = await forwardToGateway(name, args, env);
  if (result.isError) {
    // Do not repeat upstream messages: transport errors may include private paths.
    const err = result.structuredContent?.error;
    const category = typeof err?.code === 'string' && /^[a-z0-9_]{1,70}$/.test(err.code) ? err.code : 'gateway_tool_failed';
    throw attachmentError(category, `The Windows gateway could not complete ${name}.`, err?.outcome === 'unknown' ? 'unknown' : 'failed');
  }
  return result.structuredContent;
}

async function importAttachment(input, env, fixture) {
  checkAttachmentPath(input.path);
  if (typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(input.idempotency_key)) {
    throw attachmentError('invalid_arguments', 'Provide a stable transfer key using letters, digits or . _ : -');
  }
  const bytes = await attachmentReadSource(attachmentSource(input.file));
  const sha256 = await attachmentHash(bytes);
  if (fixture && (sha256 !== fixture.sha256 || Date.now() >= fixture.expiresAt)) {
    throw attachmentError('upload_fixture_mismatch', 'Only the supplied disposable test file can be saved during the test window.');
  }
  return writeAttachmentBytes(input, bytes, sha256, env);
}

async function writeAttachmentBytes(input, bytes, sha256, env) {
  const begin = await attachmentGateway('fs_upload_begin', {
    path: input.path, size_bytes: bytes.length, sha256, mode: 'create', idempotency_key: 'chatgpt-file:' + input.idempotency_key,
  }, env);
  if (typeof begin.upload_id !== 'string' || !Number.isInteger(begin.next_offset) ||
      begin.next_offset < 0 || begin.next_offset > bytes.length) {
    throw attachmentError('gateway_contract_error', 'Windows returned an invalid upload receipt.', 'unknown');
  }
  for (let offset = begin.next_offset; offset < bytes.length;) {
    const chunk = bytes.subarray(offset, offset + attachmentChunk);
    const next = await attachmentGateway('fs_upload_chunk', {
      upload_id: begin.upload_id, offset, data_base64: encodeAttachment(chunk),
    }, env);
    if (next.next_offset !== offset + chunk.length) throw attachmentError('gateway_contract_error', 'Windows returned an invalid upload offset.', 'unknown');
    offset = next.next_offset;
  }
  const receipt = await attachmentGateway('fs_upload_commit', { upload_id: begin.upload_id }, env);
  if (receipt.status !== 'committed' || receipt.sha256 !== sha256 || receipt.expected_bytes !== bytes.length) {
    throw attachmentError('gateway_contract_error', 'Windows returned an invalid commit receipt.', 'unknown');
  }
  return toolResult({ path: receipt.path, bytes: bytes.length, sha256, status: 'committed', deduplicated: !!receipt.deduplicated });
}

function uploadFixtureSettings(env) {
  const path = env.BRIDGE_UPLOAD_FIXTURE_DESTINATION;
  const sha256 = env.BRIDGE_UPLOAD_FIXTURE_SHA256;
  const expiresAt = Number(env.BRIDGE_UPLOAD_FIXTURE_EXPIRES_AT);
  if (typeof path !== 'string' || !/^[A-Za-z]:[\\/]/.test(path) ||
      !/^[a-f0-9]{64}$/.test(sha256 ?? '') || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() || expiresAt > Date.now() + 40 * 60_000) {
    throw attachmentError('upload_fixture_unavailable', 'The disposable upload test is not available.');
  }
  return { path, sha256, expiresAt };
}

async function importUploadFixture(input, env) {
  const fixture = uploadFixtureSettings(env);
  if (input.path !== 'fixture') {
    throw attachmentError('invalid_arguments', 'The upload test accepts only the destination alias fixture.');
  }
  return importAttachment({ path: fixture.path, file: input.file, idempotency_key: 'private-upload-fixture-v1' }, env, fixture);
}

async function readAttachmentBytes(input, env, limit = attachmentLimit) {
  checkAttachmentPath(input.path);
  const first = await attachmentGateway('fs_read_bytes', { path: input.path, offset: 0, length: attachmentChunk }, env);
  if (!Number.isInteger(first.size) || first.size < 0 || typeof first.version_token !== 'string') {
    throw attachmentError('gateway_contract_error', 'Windows returned an invalid file version.');
  }
  if (first.size > limit) throw attachmentError('attachment_too_large', 'The file exceeds this transfer limit.');
  const bytes = new Uint8Array(first.size);
  const version_token = first.version_token;
  let chunk = first;
  let offset = 0;
  while (true) {
    let data;
    try { data = Uint8Array.from(atob(chunk.data_base64), ch => ch.charCodeAt(0)); } catch {}
    if (!data || encodeAttachment(data) !== chunk.data_base64 || chunk.offset !== offset ||
        chunk.size !== bytes.length || chunk.version_token !== version_token || chunk.next_offset !== offset + data.length ||
        data.length > attachmentChunk || chunk.next_offset > bytes.length ||
        chunk.eof !== (chunk.next_offset === bytes.length) || (!chunk.eof && !data.length)) {
      throw attachmentError('gateway_contract_error', 'Windows returned an inconsistent file chunk.');
    }
    bytes.set(data, offset);
    offset = chunk.next_offset;
    if (chunk.eof) break;
    chunk = await attachmentGateway('fs_read_bytes', { path: input.path, offset, version_token, length: attachmentChunk }, env);
  }
  // Don't repackage the gateway bearer in metadata, even if it was read as bytes.
  const protectedValues = [env.BRIDGE_TOKEN, env.BRIDGE_DOWNLOAD_KEY].filter(Boolean);
  if (protectedValues.length) {
    const utf8 = new TextDecoder().decode(bytes);
    const utf16 = new TextDecoder('utf-16le').decode(bytes);
    if (protectedValues.some(secret => utf8.includes(secret) || utf16.includes(secret))) {
      throw attachmentError('gateway_contract_error', 'The file contains a protected bridge credential.');
    }
  }
  const filename = input.path.split(/[\\/]/).pop().replace(/[<>:"|?*]/g, '_').slice(-160) || 'windows-file.bin';
  return { filename, bytes, sha256: await attachmentHash(bytes), version_token };
}

async function exportAttachment(input, env) {
  const { filename, bytes, sha256 } = await readAttachmentBytes(input, env);
  return {
    ...toolResult({ filename, bytes: bytes.length, sha256, status: 'ready_to_save' }, false, 'The file is ready. Use the private Save to ChatGPT button.'),
    _meta: { localBridgeAttachment: { filename, bytes: bytes.length, sha256, data_base64: encodeAttachment(bytes) } },
  };
}

const fixtureFormPath = '/upload/android-fixture';
const fixtureFormLimit = 4096;

function fixturePage(status, heading, description, formProof = '') {
  // Messages are fixed text. Only server-minted base64url proof enters markup.
  const proof = /^[A-Za-z0-9_-]{45,2000}$/.test(formProof) ? formProof : '';
  const content = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Private Windows upload test</title><main><h1>' +
    heading + '</h1><p>' + description + '</p>' +
    (proof ? '<form method="post" enctype="multipart/form-data" action="/upload/android-fixture"><input type="hidden" name="proof" value="' + proof + '"><p><label>Test file <input name="file" type="file" accept=".txt,text/plain" required></label></p><button type="submit">Upload test file</button></form>' : '') +
    '</main></html>';
  return new Response(content, { status, headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  } });
}

async function readBoundedFixtureForm(request) {
  const type = request.headers.get('Content-Type') ?? '';
  const declared = request.headers.get('Content-Length');
  if (!/^multipart\/form-data;\s*boundary=/i.test(type) || type.length > 220 || !request.body ||
      declared !== null && (!/^[0-9]{1,6}$/.test(declared) || Number(declared) > fixtureFormLimit)) {
    throw Error('Not a bounded fixture form.');
  }
  const reader = request.body.getReader();
  const buffer = new Uint8Array(fixtureFormLimit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > buffer.length) throw Error('Form is too large.');
      buffer.set(value, length);
      length += value.length;
    }
  } finally { void reader.cancel().catch(() => {}); }
  const form = await new Response(buffer.subarray(0, length), { headers: { 'Content-Type': type } }).formData();
  const items = [...form.entries()];
  const file = form.get('file');
  const proof = form.get('proof');
  if (items.length !== 2 || !(file instanceof File) || file.size !== 78 ||
      typeof proof !== 'string' || proof.length > 2000) throw Error('Select only the exact disposable file.');
  return { bytes: new Uint8Array(await file.arrayBuffer()), proof };
}

async function serveBrowserUploadFixture(request, env) {
  const denied = authorizeSite(request, env);
  if (denied) return fixturePage(denied.status, 'Owner sign-in required', 'Open this private test as the Site owner.');
  if (env.BRIDGE_UPLOADS_ENABLED !== 'fixture' || env.BRIDGE_ENABLED !== 'true') {
    return fixturePage(404, 'Test unavailable', 'The disposable upload test is not enabled.');
  }
  let fixture, settings;
  try {
    fixture = uploadFixtureSettings(env);
    const base = privateDownloadSettings(env);
    // Separate the upload proof from the download ticket authentication domain.
    settings = { ...base, aad: downloadText.encode(JSON.stringify(
      ['local-bridge-upload-form-v1', base.origin, env.OWNER_EMAIL.trim().toLowerCase(), fixture.sha256, fixture.expiresAt],
    )) };
  } catch {
    return fixturePage(410, 'Test closed', 'The disposable upload test has expired or is unavailable.');
  }
  if (request.method === 'GET') return fixturePage(200, 'Upload the Windows test file',
    'Choose Local-Bridge-Live-Windows-Test.txt from Android Downloads. This test can only create the disposable Windows copy.',
    await sealDownload({ expires: Math.min(Date.now() + 5 * 60_000, fixture.expiresAt) }, settings));
  if (request.method !== 'POST') return fixturePage(405, 'Method not allowed', 'Open the test page to select the file.');
  // Android can omit Origin or send null. An explicit foreign origin still
  // fails, and a short-lived authenticated form proof is mandatory either way.
  const origin = request.headers.get('Origin');
  if (origin && origin !== 'null' && origin !== settings.origin) {
    return fixturePage(403, 'Open the test page first', 'Submit the form directly from the private Local Bridge page.');
  }
  let input;
  try { input = await readBoundedFixtureForm(request); } catch {
    return fixturePage(400, 'Wrong file or missing form', 'Reopen the test page and select the original 78-byte Windows test file.');
  }
  try {
    const proof = await openSealedTicket(input.proof, settings);
    if (!Number.isSafeInteger(proof.expires) || proof.expires <= Date.now() ||
        proof.expires > Date.now() + 5 * 60_000 || proof.expires > fixture.expiresAt) throw Error('Expired form proof.');
  } catch {
    return fixturePage(403, 'Open a fresh test page', 'The form proof is invalid or expired. Open the private upload test link again.');
  }
  const digest = await attachmentHash(input.bytes);
  if (digest !== fixture.sha256 || Date.now() >= fixture.expiresAt) {
    return fixturePage(409, 'Wrong file or expired test', 'Reopen the test page and use the original file before the test window closes.');
  }
  try {
    await writeAttachmentBytes({ path: fixture.path, idempotency_key: 'private-upload-fixture-v1' }, input.bytes, digest, env);
    return fixturePage(200, 'Test file saved to Windows', 'The Windows gateway confirmed the exact bytes. You can close this page.');
  } catch {
    return fixturePage(502, 'Upload not confirmed', 'You can retry the same file. This test cannot overwrite an existing file.');
  }
}

const androidPickerResource = {
  uri: 'ui://local-bridge/android-upload-picker-v1.html',
  name: 'Private Android upload test picker',
  mimeType: 'text/html;profile=mcp-app',
};
const androidPickerDescriptor = {
  name: 'open_android_upload_picker',
  title: 'Open the Android upload test picker',
  description: 'Show the private in-chat picker for the disposable Windows upload test. Do not ask the model for any file ID or path. Opening it does not save a file.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { ui: { resourceUri: androidPickerResource.uri }, 'openai/outputTemplate': androidPickerResource.uri },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};
const androidPickerPage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pick the Windows test file</title>
<style>
:root{color-scheme:light dark;--ink:light-dark(#191714,#ede6db);--muted:light-dark(#51473e,#bdb5a9);--edge:light-dark(#795035,#c39675);--surface:light-dark(#ede6db,#191919)}*{box-sizing:border-box}body{font:1rem/1.5 system-ui,sans-serif;margin:0;padding:1rem;color:var(--ink);overflow-wrap:anywhere}.widget-brand{display:flex;align-items:center;gap:8px;font:400 1.05rem "Bodoni MT",Didot,"Times New Roman",serif;letter-spacing:.14em;margin-bottom:14px}.widget-brand .mark{width:25px;height:23px;color:var(--edge)}.widget-brand:after{content:"";height:3px;flex:1;background:linear-gradient(90deg,#795035,#d4a27c,#795035);clip-path:polygon(0 0,74% 0,78% 55%,100% 55%,100% 100%,77% 100%,73% 45%,0 45%)}h2{font-size:1.15rem;margin:0 0 .45rem;font-weight:600}p{margin:.45rem 0 .85rem;overflow-wrap:anywhere;color:var(--muted)}button{font:inherit;min-height:44px;padding:.65rem 1rem;border:1px solid var(--edge);border-radius:3px;background:var(--surface);color:var(--ink);cursor:pointer}button:disabled{cursor:default;opacity:.55}button:focus-visible{outline:2px solid var(--edge);outline-offset:3px}#meta{font-size:.85rem;color:var(--muted);margin-top:-.35rem}.row{display:flex;flex-wrap:wrap;gap:.5rem}@media (max-width:480px){body{padding:.75rem}.row{flex-direction:column}button{width:100%}}@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
</style>
<div class="widget-brand"><svg class="mark" viewBox="0 0 96 80" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 8H39L87 72H70L33 19H5Z"/><path d="M39 32L47 44L23 72H9Z"/></svg><span>SYNAPSE</span></div>
<h2>Save the test file to Windows</h2>
<p>Select Local-Bridge-Live-Windows-Test.txt from your ChatGPT files. Nothing is saved until you press Save.</p>
<div class="row"><button id="pick" type="button">Choose from ChatGPT</button>
<button id="save" type="button" disabled>Save test file</button></div>
<p id="status" role="status" aria-live="polite"></p>
<script>
const pick = document.querySelector('#pick');
const save = document.querySelector('#save');
const status = document.querySelector('#status');
let selected;
pick.addEventListener('click', async () => {
  const host = window.openai;
  selected = undefined;
  save.disabled = true;
  if (typeof host?.selectFiles !== 'function' || typeof host?.getFileDownloadUrl !== 'function' ||
      typeof host?.callTool !== 'function') {
    status.textContent = 'This ChatGPT client does not expose its file picker to the app.';
    return;
  }
  try {
    const files = await host.selectFiles();
    if (!Array.isArray(files) || files.length !== 1 || typeof files[0]?.fileId !== 'string') {
      status.textContent = 'Choose exactly one test file.';
      return;
    }
    selected = files[0];
    status.textContent = selected.fileName || 'One file selected.';
    save.disabled = false;
  } catch { status.textContent = 'The file picker did not return a file.'; }
});
save.addEventListener('click', async () => {
  if (!selected) return;
  const item = selected;
  const host = window.openai;
  save.disabled = true;
  pick.disabled = true;
  status.textContent = 'Checking and sending the file to Windows…';
  try {
    const info = await host.getFileDownloadUrl({ fileId: item.fileId });
    if (typeof info?.downloadUrl !== 'string') throw Error('No file grant');
    const file = { file_id: item.fileId, download_url: info.downloadUrl };
    if (typeof item.fileName === 'string') file.file_name = item.fileName;
    if (typeof item.mimeType === 'string') file.mime_type = item.mimeType;
    const response = await host.callTool('upload_android_test_file', { file });
    const receipt = response?.structuredContent ?? response?.result?.structuredContent;
    if (receipt?.status !== 'committed' || receipt.bytes !== 78) throw Error('No verified receipt');
    status.textContent = receipt.deduplicated ? 'Windows already has the matching test file.' : 'Windows verified and saved the test file.';
    selected = undefined;
  } catch {
    status.textContent = 'Windows did not confirm the upload. Check that you chose the original test file.';
    save.disabled = false;
  } finally { pick.disabled = false; }
});
</script></html>`;
