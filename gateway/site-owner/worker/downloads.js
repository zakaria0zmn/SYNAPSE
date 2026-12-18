/* Opt-in, stateless file link. No download bytes are retained by the Worker. */
const downloadPrefix = '/download/private/v1/';
const largeDownloadPrefix = '/download/private/v2/';
const largeDownloadLimit = 8 * 1024 * 1024;
const largeDownloadFlag = env => env.BRIDGE_LARGE_DOWNLOADS_ENABLED === 'true';
let largeDownloadReaders = 0;

const downloadLifetime = 120_000;
const downloadLimit = 128 * 1024;
const downloadPathLimit = 768;
const downloadDescriptor = {
  name: 'prepare_private_download',
  title: 'Create private Windows download link',
  description: 'Create a two-minute owner-only download link for a selected Windows file, up to 128 KiB by default or up to 8 MiB when the large-file path is enabled. The original must remain unchanged and Windows online.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['path'],
    properties: { path: { type: 'string', minLength: 3, maxLength: downloadPathLimit } } },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};
const downloadText = new TextEncoder();

function privateDownloadSettings(env, large = false) {
  let url;
  try { url = new URL(env.BRIDGE_DOWNLOAD_ORIGIN); } catch {}
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/' || !/^[a-f0-9]{64}$/.test(env.BRIDGE_DOWNLOAD_KEY ?? '')) {
    throw attachmentError('site_configuration_error', 'The private download service is not configured.');
  }
  const rawKey = Uint8Array.from(env.BRIDGE_DOWNLOAD_KEY.match(/../g), pair => parseInt(pair, 16));
  const aad = downloadText.encode(JSON.stringify([large ? 'local-bridge-private-download-v2' : 'local-bridge-private-download-v1', url.origin, env.OWNER_EMAIL.trim().toLowerCase()]));
  return { origin: url.origin, aad, rawKey };
}

function downloadPathAllowed(path, env) {
  return typeof path === 'string' && /^[A-Za-z]:[\\/]/.test(path) &&
    !/[\x00-\x1f\x7f]/.test(path) && downloadText.encode(path).length <= downloadPathLimit &&
    ![env.BRIDGE_TOKEN, env.BRIDGE_DOWNLOAD_KEY].filter(Boolean).some(secret => path.includes(secret));
}

function ticketEncode(bytes) {
  return encodeAttachment(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function ticketDecode(value) {
  if (!/^[A-Za-z0-9_-]{45,2000}$/.test(value)) throw Error('Bad ticket');
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
  if (ticketEncode(bytes) !== value) throw Error('Bad ticket encoding');
  return bytes;
}

async function sealDownload(claims, settings) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey('raw', settings.rawKey, 'AES-GCM', false, ['encrypt']);
  const body = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: settings.aad }, key, downloadText.encode(JSON.stringify(claims)),
  ));
  const envelope = new Uint8Array(iv.length + body.length);
  envelope.set(iv);
  envelope.set(body, iv.length);
  const ticket = ticketEncode(envelope);
  if (ticket.length > 2000) throw attachmentError('invalid_arguments', 'The file path cannot fit in a private download link.');
  return ticket;
}

async function openSealedTicket(ticket, settings) {
  const envelope = ticketDecode(ticket);
  const key = await crypto.subtle.importKey('raw', settings.rawKey, 'AES-GCM', false, ['decrypt']);
  const raw = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: envelope.subarray(0, 12), additionalData: settings.aad }, key, envelope.subarray(12),
  );
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
}

function isDownloadDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

async function openDownload(ticket, settings, env, large) {
  const claims = await openSealedTicket(ticket, settings);
  if (!downloadPathAllowed(claims?.path, env) || !Number.isSafeInteger(claims.expires) ||
      claims.expires > Date.now() + downloadLifetime || !Number.isInteger(claims.size) ||
      claims.size < 0 || claims.size > (large ? largeDownloadLimit : downloadLimit) || !isDownloadDigest(claims.sha256) ||
      (large && !isDownloadDigest(claims.version)) ||
      typeof claims.version !== 'string' || claims.version.length < 1 || claims.version.length > 256) throw Error('Bad claims');
  return claims;
}

function largeDownloadUnavailable() {
  return attachmentError('gateway_contract_error', 'Windows returned an invalid private file response.');
}

async function boundedDownloadBody(response, target, requireFull) {
  if (!response.body) {
    if (requireFull && target.length === 0) return target;
    throw largeDownloadUnavailable();
  }
  const reader = response.body.getReader();
  let length = 0;
  let completed = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { completed = true; break; }
      if (chunk.value.length > target.length - length) throw largeDownloadUnavailable();
      target.set(chunk.value, length);
      length += chunk.value.length;
    }
    if (requireFull && length !== target.length) throw largeDownloadUnavailable();
    return target.subarray(0, length);
  } finally {
    if (!completed) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function protectedDownloadBytes(bytes, env) {
  const includes = (pattern) => {
    if (!pattern.length) return false;
    for (let at = bytes.indexOf(pattern[0]); at >= 0 && at <= bytes.length - pattern.length;
         at = bytes.indexOf(pattern[0], at + 1)) {
      let i = 1;
      while (i < pattern.length && bytes[at + i] === pattern[i]) i++;
      if (i === pattern.length) return true;
    }
    return false;
  };
  for (const secret of [env.BRIDGE_TOKEN, env.BRIDGE_DOWNLOAD_KEY].filter(Boolean)) {
    if (includes(downloadText.encode(secret))) return true;
    const utf16 = new Uint8Array(secret.length * 2);
    for (let i = 0; i < secret.length; i++) {
      const code = secret.charCodeAt(i);
      utf16[i * 2] = code & 255;
      utf16[i * 2 + 1] = code >> 8;
    }
    if (includes(utf16)) return true;
    for (let i = 0; i < utf16.length; i += 2) {
      const byte = utf16[i];
      utf16[i] = utf16[i + 1];
      utf16[i + 1] = byte;
    }
    if (includes(utf16)) return true;
  }
  return false;
}

async function gatewayPrivateFile(path, env, expected, clientSignal) {
  checkAttachmentPath(path);
  if (!env.BRIDGE_TOKEN) throw attachmentError('site_configuration_error', 'The private download service is not configured.');
  if (largeDownloadReaders >= 2) throw attachmentError('download_busy', 'Another private file is being checked. Try again shortly.');
  largeDownloadReaders++;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (clientSignal?.aborted) onAbort();
  clientSignal?.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(onAbort, 20_000);
  let response;
  try {
    response = await fetch(gatewayUrl(env.BRIDGE_URL, '/api/v1/private-file'), {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.BRIDGE_TOKEN },
      body: JSON.stringify({ contract_version: 1, op: expected ? 'read' : 'describe', path, ...(expected ? { expected } : {}) }),
    });
    if (response.status === 413) throw attachmentError('attachment_too_large', 'The file exceeds this transfer limit.');
    if (response.status === 409) throw attachmentError('file_changed', 'The Windows file changed. Ask ChatGPT for a fresh link.');
    if (response.status === 429) throw attachmentError('download_busy', 'Another private file is being checked. Try again shortly.');
    if (!response.ok || response.status !== 200) throw largeDownloadUnavailable();
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (!expected) {
      if (type !== 'application/json') throw largeDownloadUnavailable();
      let meta;
      try { meta = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
        await boundedDownloadBody(response, new Uint8Array(4096), false))); } catch { throw largeDownloadUnavailable(); }
      if (meta?.ok !== true || meta.contract_version !== 1 || !Number.isSafeInteger(meta.size) ||
          meta.size < 0 || meta.size > largeDownloadLimit || !isDownloadDigest(meta.version) ||
          !isDownloadDigest(meta.sha256)) throw largeDownloadUnavailable();
      return { size: meta.size, version_token: meta.version, sha256: meta.sha256,
        filename: path.split(/[\\/]/).pop().replace(/[<>:"|?*]/g, '_').slice(-160) || 'windows-file.bin' };
    }
    const encoding = response.headers.get('content-encoding');
    if (type !== 'application/octet-stream' || (encoding && encoding.toLowerCase() !== 'identity') ||
        response.headers.has('content-range') || response.headers.get('content-length') !== String(expected.size) ||
        response.headers.get('x-bridge-file-version') !== expected.version ||
        response.headers.get('x-bridge-sha256') !== expected.sha256) throw largeDownloadUnavailable();
    const bytes = await boundedDownloadBody(response, new Uint8Array(expected.size), true);
    if (await attachmentHash(bytes) !== expected.sha256 || protectedDownloadBytes(bytes, env)) throw largeDownloadUnavailable();
    return { bytes, sha256: expected.sha256, version_token: expected.version,
      filename: path.split(/[\\/]/).pop().replace(/[<>:"|?*]/g, '_').slice(-160) || 'windows-file.bin' };
  } finally {
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
    clearTimeout(timeout);
    clientSignal?.removeEventListener('abort', onAbort);
    largeDownloadReaders--;
  }
}

async function preparePrivateDownload(input, env) {
  if (Object.keys(input).length !== 1 || !downloadPathAllowed(input.path, env)) {
    throw attachmentError('invalid_arguments', 'Choose one absolute Windows drive path that fits in a private link.');
  }
  const large = largeDownloadFlag(env);
  const settings = privateDownloadSettings(env, large);
  const file = large ? await gatewayPrivateFile(input.path, env) : await readAttachmentBytes(input, env, downloadLimit);
  const size = large ? file.size : file.bytes.length;
  if (file.version_token.length < 1 || file.version_token.length > 256) {
    throw attachmentError('gateway_contract_error', 'Windows returned an invalid file version.');
  }
  const expires = Date.now() + downloadLifetime;
  const ticket = await sealDownload({
    path: input.path, expires, size, sha256: file.sha256, version: file.version_token,
  }, settings);
  const url = settings.origin + (large ? largeDownloadPrefix : downloadPrefix) + ticket;
  return toolResult({ download_url: url, filename: file.filename, bytes: size, sha256: file.sha256,
    expires_at: new Date(expires).toISOString() }, false, '[Download the Windows file](' + url + ')');
}

function downloadResponse(body, status, headers = {}) {
  return new Response(body, { status, headers: {
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; sandbox",
    ...headers,
  } });
}

async function servePrivateDownload(request, env) {
  if (env.BRIDGE_DOWNLOADS_ENABLED !== 'true') return downloadResponse('Not found.', 404);
  if (request.method !== 'GET') return downloadResponse('Method not allowed.', 405, { Allow: 'GET' });
  const denied = authorizeSite(request, env);
  if (denied) return downloadResponse('Owner sign-in required.', denied.status);
  if (env.BRIDGE_ENABLED !== 'true') return downloadResponse('Windows is unavailable.', 503);
  const target = new URL(request.url);
  const large = target.pathname.startsWith(largeDownloadPrefix);
  if (large && !largeDownloadFlag(env)) return downloadResponse('Not found.', 404);
  if (large && request.headers.has('range')) return downloadResponse('Partial downloads are unavailable.', 416);
  let settings;
  try { settings = privateDownloadSettings(env, large); } catch {
    return downloadResponse('Private downloads are unavailable.', 503);
  }
  // ChatGPT can append this exact attribution parameter to an otherwise valid link.
  // It is not part of the authenticated ticket; reject every other query shape.
  if (target.origin !== settings.origin ||
      (target.search && target.search !== '?utm_source=chatgpt.com')) return downloadResponse('Not found.', 404);
  let claims;
  try { claims = await openDownload(target.pathname.slice((large ? largeDownloadPrefix : downloadPrefix).length), settings, env, large); } catch {
    return downloadResponse('Invalid download link.', 404);
  }
  if (Date.now() >= claims.expires) return downloadResponse('This link expired. Ask ChatGPT for a new one.', 410);

  try {
    const file = large
      ? await gatewayPrivateFile(claims.path, env, { size: claims.size, version: claims.version, sha256: claims.sha256 }, request.signal)
      : await readAttachmentBytes({ path: claims.path }, env, downloadLimit);
    if (Date.now() >= claims.expires) return downloadResponse('This link expired. Ask ChatGPT for a new one.', 410);
    if (file.sha256 !== claims.sha256 || file.version_token !== claims.version || file.bytes.length !== claims.size) {
      return downloadResponse('The Windows file changed. Ask ChatGPT for a fresh link.', 409);
    }
    const fallbackName = file.filename.replace(/[^A-Za-z0-9 ._-]/g, '_').trim() || 'windows-file.bin';
    return downloadResponse(file.bytes, 200, {
      'Content-Type': 'application/octet-stream', 'Content-Length': String(file.bytes.length),
      'Content-Disposition': 'attachment; filename="' + fallbackName + '"',
    });
  } catch (error) {
    if (Date.now() >= claims.expires) return downloadResponse('This link expired. Ask ChatGPT for a new one.', 410);
    if (large && error?.category === 'file_changed') return downloadResponse('The Windows file changed. Ask ChatGPT for a fresh link.', 409);
    if (large && error?.category === 'download_busy') return downloadResponse('Try again shortly.', 429);
    return downloadResponse('The Windows file is unavailable. Ask ChatGPT for a fresh link.', 502);
  }
}
