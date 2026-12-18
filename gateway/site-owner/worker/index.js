/* OWNER_TOOL_CATALOG */
const registeredNames = new Set(ownerTools.map(tool => tool.name));
const importDescriptor = attachmentDescriptors.find(tool => tool.name === attachmentImports);
const legacySaveDescriptor = attachmentDescriptors.find(tool => tool.name === attachmentExports);
const pilotImportDescriptor = {
  name: 'upload_android_test_file',
  title: 'Upload the selected Android test file',
  description: 'Upload the actual file attached with the ChatGPT file picker. This test has only one file input. Do not type an ID or URL. Destination and repeat protection are automatic.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['file'],
    properties: { file: importDescriptor.inputSchema.properties.file } },
  _meta: { 'openai/fileParams': ['file'], 'openai/widgetAccessible': true, ui: { visibility: ['model', 'app'] } },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

function uploadsEnabled(env) {
  // Preserve the old bundle setting only when no independent value is set.
  return (env.BRIDGE_UPLOADS_ENABLED ?? env.BRIDGE_FILES_ENABLED) === 'true';
}

const gatewayTimeoutMs = 20_000;
const gatewayContractVersion = 1;
const toolNamePattern = /^[a-z][a-z0-9_]{0,63}$/;

const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SYNAPSE — Private execution infrastructure</title><style>:root{color-scheme:light;--ceramic:#ede6db;--ink:#0f0f10;--secondary:#51473e;--bronze:#b67b55;--metal:linear-gradient(100deg,#795035,#bd8b62 23%,#e0b28a 42%,#a36b47 72%,#795035)}*{box-sizing:border-box}body{margin:0;background:var(--ceramic);color:var(--ink);font:16px/1.6 system-ui,sans-serif;background-image:repeating-linear-gradient(0deg,#00000003 0 1px,transparent 1px 4px)}main{max-width:1120px;margin:auto;padding:clamp(24px,6vw,80px)}.mast{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;border-bottom:1px solid #b7a99a;padding-bottom:20px}.eyebrow{font-size:.7rem;font-weight:650;letter-spacing:.16em;text-transform:uppercase;color:var(--secondary)}.mark{width:48px;height:48px;color:#94603e}.hero{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:24px;align-items:center;margin:clamp(32px,7vw,96px) 0 30px}h1{font:400 clamp(2.3rem,10vw,7.3rem)/1 "Bodoni MT",Didot,"Times New Roman",serif;letter-spacing:.025em;margin:0;overflow-wrap:anywhere}.tag{font:400 clamp(1.55rem,4vw,2.8rem)/1.2 "Bodoni MT",Didot,serif;margin:18px 0 0}.hero .mark{width:clamp(56px,16vw,150px);height:auto}.seam{height:22px;background:repeating-linear-gradient(0deg,#ffffff0a 0 1px,#0000000a 1px 3px),var(--metal);clip-path:polygon(0 0,65% 0,70% 68%,100% 68%,100% 100%,69% 100%,64% 32%,0 32%);margin:30px 0}.instruction{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr);gap:30px;align-items:start;border-top:1px solid #b7a99a;padding-top:25px}h2{font:400 clamp(1.5rem,4vw,2.4rem)/1.15 "Bodoni MT",Didot,serif;margin:0}p{margin:0 0 14px;color:var(--secondary)}code{background:#0f0f10;color:#ede6db;padding:3px 6px;overflow-wrap:anywhere;font: .9em ui-monospace,monospace}footer{margin-top:46px;border-top:1px solid #b7a99a;padding-top:15px}@media(max-width:570px){.hero{grid-template-columns:1fr;gap:12px}.hero .mark{order:-1;width:64px}.instruction{grid-template-columns:1fr;gap:14px}}</style></head>
<body><main><header class="mast"><span class="eyebrow">SYNAPSE / Owner connection</span><span class="eyebrow">Local execution infrastructure</span></header><section class="hero"><div><h1>SYNAPSE</h1><p class="tag">Intelligence, connected.</p></div><svg class="mark" viewBox="0 0 96 80" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 8H39L87 72H70L33 19H5Z"/><path d="M39 32L47 44L23 72H9Z"/></svg></section>
<div class="seam" aria-hidden="true"></div><section class="instruction"><h2>Your machine.<br>Your connection.</h2><div><p>In ChatGPT, open the private Local Bridge app (SYNAPSE) and start with <code>bridge_info</code>.</p><p>The app advertises the Windows owner tools even while the bridge is offline. Calls work only after the private owner connection is enabled.</p></div></section><footer class="eyebrow">Private connection / No public machine data</footer></main></body></html>`;

class GatewayError extends Error {
  constructor(category, message, outcome = 'failed') {
    super(message);
    this.category = category;
    this.outcome = outcome;
  }
}

function toolResult(value, isError = false, text) {
  return {
    content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(value) }],
    structuredContent: value,
    ...(isError ? { isError: true } : {}),
  };
}

function failure(error, name) {
  const guidance = error.outcome === 'unknown'
    ? 'The request may have reached the gateway. Reuse the original idempotency key or inspect the existing job before retrying.'
    : undefined;
  return toolResult({
    error: {
      category: error.category,
      message: error.message,
      outcome: error.outcome,
      ...(guidance ? { next_step: guidance } : {}),
    },
    ...(name ? { tool: name } : {}),
  }, true);
}

function protectedResult(value, token, outcome = 'failed') {
  if (token && JSON.stringify(value).includes(token)) {
    throw new GatewayError('gateway_contract_error', 'The gateway result contained a protected credential.', outcome);
  }
  return value;
}

function gatewayUrl(baseUrl, suffix) {
  if (!baseUrl) throw new GatewayError('gateway_configuration_error', 'Windows gateway secrets are missing.');
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new GatewayError('gateway_configuration_error', 'The Windows gateway URL is invalid.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new GatewayError('gateway_configuration_error', 'The Windows gateway URL must be HTTPS without credentials, query, or fragment.');
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
  return url;
}

async function gatewayFetch(url, token, init) {
  if (!token) throw new GatewayError('gateway_configuration_error', 'Windows gateway secrets are missing.');
  const signal = AbortSignal.timeout(gatewayTimeoutMs);
  let response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal,
      headers: {
        ...init.headers,
        Authorization: `Bearer ${token}`,
      },
    });
  } catch {
    throw new GatewayError(
      signal.aborted ? 'timeout' : 'gateway_unavailable',
      signal.aborted ? 'Windows gateway request timed out.' : 'Windows gateway is unreachable.',
      'unknown',
    );
  }
  return { response, signal };
}

async function responseJson(response, signal, imageLimit) {
  try {
    const sse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
    if (!imageLimit && !sse) return await response.json();
    // Bound the wire payload before parsing: base64 plus space for the
    // gateway envelope and escaped Windows paths. Keep other tools unchanged.
    const text = imageLimit
      ? new TextDecoder('utf-8', { fatal: true }).decode(await boundedDownloadBody(
        response, new Uint8Array(4 * Math.ceil(imageLimit / 3) + 128 * 1024), false))
      : await response.text();
    if (!sse) return JSON.parse(text);
    if (text.length > 2_000_000) throw new Error('SSE response too large');
    let fallback;
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data || data === '[DONE]') continue;
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.id === 1) return parsed;
        fallback ??= parsed;
      }
    }
    if (fallback) return fallback;
    throw new Error('SSE response contained no JSON object');
  } catch {
    throw new GatewayError(
      signal.aborted ? 'timeout' : 'gateway_contract_error',
      signal.aborted ? 'Windows gateway response timed out.' : 'Windows gateway returned invalid JSON or SSE.',
      'unknown',
    );
  }
}

const readImageTool = ownerTools.find(tool => tool.name === 'visual_image_read');
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const imagePreviewLimit = 512 * 1024;
const imagePreviewResource = {
  uri: 'ui://local-bridge/image-preview-v1.html',
  name: 'SYNAPSE private image preview',
  mimeType: 'text/html;profile=mcp-app',
};
const imagePreviewDescriptor = {
  ...readImageTool,
  name: 'visual_image_preview',
  title: 'Show image in chat',
  description: 'Show a selected Windows image directly in a private in-chat card. Read-only; accepts PNG, JPEG, GIF or still WebP up to 512 KiB. For larger images use a private download link. Use visual_image_read when only model-visible analysis is needed.',
  inputSchema: structuredClone(readImageTool.inputSchema),
  _meta: {
    ui: { resourceUri: imagePreviewResource.uri },
    'ui/resourceUri': imagePreviewResource.uri,
    'openai/outputTemplate': imagePreviewResource.uri,
  },
};
imagePreviewDescriptor.inputSchema.properties.max_bytes = {
  type: 'integer', minimum: 1, maximum: imagePreviewLimit, default: imagePreviewLimit,
};

function imageByteLimit(input, descriptor) {
  const spec = descriptor.inputSchema.properties.max_bytes;
  const limit = input.max_bytes === undefined ? spec.default : input.max_bytes;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > spec.maximum || limit > 8 * 1024 * 1024) {
    throw new GatewayError('invalid_arguments', 'Image size must be between 1 and ' + spec.maximum + ' bytes.');
  }
  return limit;
}

// Windows validates the full container and pixel budget. Verify its transport
// independently here; no untrusted image block or widget metadata passes through.
async function validatedVisualImage(blocks, metadata, limit, env) {
  const invalid = () => new GatewayError('gateway_contract_error', 'Windows gateway returned an invalid image.', 'unknown');
  const image = Array.isArray(blocks) && blocks.length === 1 ? blocks[0] : null;
  if (image?.type !== 'image' || !imageTypes.has(image.mimeType) ||
      metadata.media_type !== image.mimeType || metadata.transport !== 'mcp_image_block' ||
      metadata.untrusted !== true || !Number.isSafeInteger(metadata.bytes) ||
      metadata.bytes < 1 || metadata.bytes > limit ||
      typeof metadata.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.sha256) ||
      typeof image.data !== 'string' || image.data.length !== 4 * Math.ceil(metadata.bytes / 3)) throw invalid();

  let raw;
  try { raw = atob(image.data); } catch { throw invalid(); }
  if (raw.length !== metadata.bytes || btoa(raw) !== image.data) throw invalid();
  const magic = {
    'image/png': raw.startsWith('\x89PNG\r\n\x1a\n'),
    'image/jpeg': raw.startsWith('\xff\xd8\xff'),
    'image/gif': raw.startsWith('GIF87a') || raw.startsWith('GIF89a'),
    'image/webp': raw.startsWith('RIFF') && raw.slice(8, 12) === 'WEBP',
  };
  if (!magic[image.mimeType]) throw invalid();
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  if (protectedDownloadBytes(bytes, env) || await attachmentHash(bytes) !== metadata.sha256) throw invalid();
  return { type: 'image', mimeType: image.mimeType, data: image.data };
}

async function previewVisualImage(input, env) {
  const limit = imageByteLimit(input, imagePreviewDescriptor);
  const result = await forwardToGateway(readImageTool.name, { ...input, max_bytes: limit }, env);
  if (result.isError) {
    // Do not echo upstream paths, raw content or error details to the card.
    const reason = result.structuredContent.error?.category;
    const category = typeof reason === 'string' && toolNamePattern.test(reason) ? reason : 'gateway_tool_failed';
    return failure(new GatewayError(category, 'The private image preview is unavailable.'), imagePreviewDescriptor.name);
  }
  const image = result.content.find(item => item.type === 'image');
  const { bytes, sha256, media_type, transport, untrusted } = result.structuredContent;
  if (!image || bytes > limit) throw new GatewayError('gateway_contract_error', 'Missing bounded preview image.', 'unknown');
  return {
    ...toolResult({ bytes, sha256, media_type, transport, untrusted }, false, 'Private preview ready. Display depends on the chat client.'),
    _meta: { synapseImagePreview: { ...image, bytes } },
  };
}

async function forwardToGateway(name, input, env) {
  const imageLimit = name === readImageTool.name ? imageByteLimit(input, readImageTool) : undefined;
  const url = gatewayUrl(env.BRIDGE_URL, `/api/v1/tools/${encodeURIComponent(name)}`);
  const { response, signal } = await gatewayFetch(url, env.BRIDGE_TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contract_version: gatewayContractVersion, args: input }),
  });
  const payload = await responseJson(response, signal, imageLimit);
  const result = payload?.result;
  // The Phase 05/06 gateway exposes project_list as a raw array. The native
  // MCP result must be an object and the live Site uses the projects key.
  // Preserve the existing HTTP contract and normalize only this known result.
  const raw = result?.structured;
  const value = name === 'project_list' && Array.isArray(raw) &&
    response.ok && payload?.ok === true && !result?.isError ? { projects: raw } : raw;
  const hasStructured = value && !Array.isArray(value) && typeof value === 'object';

  if (hasStructured) {
    if (payload.contract_version !== gatewayContractVersion) {
      throw new GatewayError('gateway_contract_error', 'Windows gateway returned an incompatible tool contract.', 'unknown');
    }
    const validSuccess = response.ok && payload?.ok === true && !result.isError;
    const validToolFailure = payload?.ok === false && result.isError === true;
    if (!validSuccess && !validToolFailure) {
      throw new GatewayError('gateway_contract_error', 'Windows gateway returned a contradictory tool result.', 'unknown');
    }
    if (result.text !== undefined && typeof result.text !== 'string') {
      throw new GatewayError('gateway_contract_error', 'Windows gateway returned invalid text content.', 'unknown');
    }
    protectedResult(value, env.BRIDGE_TOKEN, 'unknown');
    protectedResult(result.text ?? '', env.BRIDGE_TOKEN, 'unknown');
    const reply = toolResult(value, validToolFailure, result.text);
    if (imageLimit && validSuccess) {
      if (result.isError !== undefined && result.isError !== false) {
        throw new GatewayError('gateway_contract_error', 'Invalid image result status.', 'unknown');
      }
      reply.content.push(await validatedVisualImage(result.content, value, imageLimit, env));
    }
    return reply;
  }
  if (!response.ok) {
    const category = response.status === 401 ? 'authentication_failed'
      : response.status === 403 ? 'permission_denied'
        : response.status === 404 ? 'unsupported_operation'
          : 'gateway_tool_failed';
    const rejectedBeforeExecution = response.status === 401 || response.status === 403 || response.status === 404 || response.status === 413;
    throw new GatewayError(
      category,
      `Windows gateway returned HTTP ${response.status} without a structured result.`,
      rejectedBeforeExecution ? 'failed' : 'unknown',
    );
  }
  throw new GatewayError('gateway_contract_error', 'Windows gateway did not return a structured tool result.', 'unknown');
}

const modernProtocol = '2026-07-28';
const legacyProtocols = ['2025-11-25', '2025-06-18', '2025-03-26'];
const serverInfo = { name: 'synapse-owner', version: '0.1.0' };
const serverCapabilities = { tools: {}, resources: {} };

function rpcError(id, code, message, data, status = 200) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } }, { status });
}

// Support both client eras without introducing a stateful session or relying
// on client-supplied protocol metadata for authorization. Older hosted callers
// without version metadata retain the original stateless request path.
function rpcComplete(id, value, modern, cacheable = false) {
  const result = modern ? {
    ...value,
    resultType: 'complete',
    ...(cacheable ? { ttlMs: 0, cacheScope: 'private' } : {}),
    _meta: { ...value._meta, 'io.modelcontextprotocol/serverInfo': serverInfo },
  } : value;
  return Response.json({ jsonrpc: '2.0', id, result }, {
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

async function handleMcp(request, env) {
  let message;
  try {
    message = await request.json();
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return rpcError(null, -32600, 'Invalid Request');
  }
  if (!Object.hasOwn(message, 'id')) return new Response(null, { status: 202 });

  const { id, method, params } = message;
  if (id !== null && !((typeof id === 'string') || (typeof id === 'number' && Number.isSafeInteger(id)))) {
    return rpcError(null, -32600, 'Invalid Request');
  }
  const declared = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const header = request.headers.get('MCP-Protocol-Version');
  if (declared !== undefined && typeof declared !== 'string') return rpcError(id, -32602, 'Invalid protocol version', undefined, 400);
  if (header && declared && header !== declared) return rpcError(id, -32020, 'Protocol version header mismatch', undefined, 400);
  const version = declared ?? header;
  const supported = [modernProtocol, ...legacyProtocols];
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    if (typeof requested !== 'string') return rpcError(id, -32602, 'Invalid initialization version');
    const selected = legacyProtocols.includes(requested) ? requested : legacyProtocols[0];
    return rpcComplete(id, { protocolVersion: selected, capabilities: serverCapabilities, serverInfo }, false);
  }
  if (version !== null && version !== undefined && !supported.includes(version)) {
    return rpcError(id, -32022, 'Unsupported protocol version', { supported, requested: version }, 400);
  }
  const modern = method === 'server/discover' || !legacyProtocols.includes(version);
  const complete = (value, cacheable = false) => rpcComplete(id, value, modern, cacheable);
  if (method === 'server/discover') {
    return complete({ supportedVersions: [modernProtocol], capabilities: serverCapabilities }, true);
  }
  if (method === 'ping') return complete({});
  if (method === 'tools/call') {
    return complete(await callTool(request, params, env));
  }
  if (method === 'tools/list') {
    // Discovery runs independently of the live credentials/settings. Keep the
    // descriptor stable and enforce the feature switch at execution time.
    const tools = [...ownerTools, downloadDescriptor, importDescriptor, pilotImportDescriptor, androidPickerDescriptor, imagePreviewDescriptor,
      ...(env.BRIDGE_FILES_ENABLED === 'true' ? [legacySaveDescriptor] : []),
    ];
    return complete({ tools }, true);
  }
  if (method === 'resources/list') {
    const resources = [androidPickerResource, imagePreviewResource];
    if (env.BRIDGE_FILES_ENABLED === 'true' && !authorizeSite(request, env)) {
      resources.push({ uri: attachmentUri, name: 'Save Windows file', mimeType: androidPickerResource.mimeType });
    }
    return complete({ resources }, true);
  }
  if (method === 'resources/read' && params?.uri === imagePreviewResource.uri) {
    // Static resource only. Artwork is attached after owner authorization.
    return complete({
      contents: [{ ...imagePreviewResource, text: imagePreviewPage,
        _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }],
    }, true);
  }
  if (method === 'resources/read' && params?.uri === androidPickerResource.uri) {
    // Static HTML only; the hosting platform enforces the Site audience.
    // Both the opener and the actual Windows write check the owner separately.
    return complete({
      contents: [{ ...androidPickerResource, text: androidPickerPage,
        _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } } } }],
    }, true);
  }
  if (env.BRIDGE_FILES_ENABLED === 'true' && method === 'resources/read') {
    const denied = authorizeSite(request, env);
    if (denied) return rpcError(id, -32001, 'Owner identity required');
    const mimeType = 'text/html;profile=mcp-app';
    if (params?.uri !== attachmentUri) return rpcError(id, modern ? -32602 : -32002, 'Resource not found');
    return complete({
      contents: [{ uri: attachmentUri, mimeType, text: attachmentPage }],
    }, true);
  }
  return rpcError(id, -32601, 'Method not found');
}

function authorizeSite(request, env) {
  const expected = env.OWNER_EMAIL?.trim().toLowerCase();
  if (!expected) {
    return Response.json({ error: { category: 'site_configuration_error', message: 'Site owner identity is not configured.' } }, { status: 503 });
  }
  const actual = request.headers.get('oai-authenticated-user-email')?.trim().toLowerCase();
  if (!actual) {
    return Response.json({ error: { category: 'authentication_failed', message: 'Authenticated Site identity is required.' } }, { status: 401 });
  }
  if (actual !== expected) {
    return Response.json({ error: { category: 'permission_denied', message: 'This Site is restricted to its owner.' } }, { status: 403 });
  }
  return null;
}

async function callTool(request, params, env) {
  // Sites validates the private audience before dispatch and supplies identity.
  // Metadata has no side effects; actual calls independently check the owner.
  const denied = authorizeSite(request, env);
  if (denied) {
    const { error } = await denied.json();
    return failure(new GatewayError(error.category, error.message));
  }
  const name = params?.name;
  const input = params?.arguments ?? {};
  if (typeof name !== 'string' || !toolNamePattern.test(name) || (!registeredNames.has(name) &&
      !(env.BRIDGE_FILES_ENABLED === 'true' && name === attachmentExports) &&
      name !== attachmentImports && name !== downloadDescriptor.name && name !== pilotImportDescriptor.name &&
      name !== androidPickerDescriptor.name && name !== imagePreviewDescriptor.name)) {
    return failure(new GatewayError('unknown_tool', 'Select a tool from the owner catalog.'));
  }
  if (!input || Array.isArray(input) || typeof input !== 'object') {
    return failure(new GatewayError('invalid_arguments', 'Arguments must be an object.'), name);
  }
  if (name === downloadDescriptor.name && env.BRIDGE_DOWNLOADS_ENABLED !== 'true') {
    return failure(new GatewayError('download_disabled', 'Private downloads are disabled.'), name);
  }
  if (name === attachmentImports && !uploadsEnabled(env) && env.BRIDGE_UPLOADS_ENABLED !== 'fixture') {
    return failure(new GatewayError('upload_disabled', 'Direct file uploads are disabled.'), name);
  }
  if ((name === pilotImportDescriptor.name || name === androidPickerDescriptor.name) && env.BRIDGE_UPLOADS_ENABLED !== 'fixture') {
    return failure(new GatewayError('upload_fixture_unavailable', 'The disposable upload test is not available.'), name);
  }
  if (env.BRIDGE_ENABLED !== 'true') {
    return failure(new GatewayError('bridge_offline', 'The Windows owner connection is not enabled.'), name);
  }
  try {
    if (name === androidPickerDescriptor.name) {
      if (Object.keys(input).length) throw attachmentError('invalid_arguments', 'No parameters are needed to open the picker.');
      uploadFixtureSettings(env);
      return toolResult({ status: 'picker_ready' }, false, 'Use the in-chat file picker on the card. No file has been saved.');
    }
    if (name === imagePreviewDescriptor.name) return await previewVisualImage(input, env);
    if (name === downloadDescriptor.name) return await preparePrivateDownload(input, env);
    if (name === pilotImportDescriptor.name) {
      if (Object.keys(input).some(key => key !== 'file')) {
        throw attachmentError('invalid_arguments', 'Attach the one test file; no other parameters are needed.');
      }
      return await importUploadFixture({ path: 'fixture', file: input.file }, env);
    }
    if (name === attachmentImports) {
      if (env.BRIDGE_UPLOADS_ENABLED === 'fixture') return await importUploadFixture(input, env);
      return await importAttachment(input, env);
    }
    if (name === attachmentExports) return await exportAttachment(input, env);
    return await forwardToGateway(name, input, env);
  } catch (error) {
    if (error instanceof GatewayError) return failure(error, name);
    return failure(new GatewayError('gateway_internal_error', 'The gateway tool could not complete this request.', 'unknown'), name);
  }
}

export default {
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith(downloadPrefix) || pathname.startsWith(largeDownloadPrefix)) return servePrivateDownload(request, env);
    if (pathname === fixtureFormPath) return serveBrowserUploadFixture(request, env);
    if (pathname === '/mcp') {
      if (request.method === 'POST') return handleMcp(request, env);
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    if (pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) {
      return new Response(request.method === 'HEAD' ? null : page, {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response('Not found', { status: 404 });
  },
};
