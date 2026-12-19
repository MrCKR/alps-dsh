import { MCP_SCOPE } from './contract.js'
import { safeEqual, sha256Base64Url } from './store.js'

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    ...extraHeaders,
  })
  res.end(body)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Frame-Options': 'DENY',
    // Allow OAuth 302 form-POST redirects to registered https/localhost callback origins.
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
  })
  res.end(html)
}

function isValidRedirectUri(uri) {
  if (typeof uri !== 'string') return false
  let parsed
  try {
    parsed = new URL(uri)
  } catch {
    return false
  }
  if (parsed.hash) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return true
  return false
}

export function resolvePublicOrigin(req, settings, dynamicOrigin = '') {
  if (settings.tunnelMode === 'quick' && dynamicOrigin) return dynamicOrigin.replace(/\/+$/, '')
  if (settings.publicUrl) return settings.publicUrl.replace(/\/+$/, '')
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim()
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${settings.port}`).split(',')[0].trim()
  return `${proto === 'https' ? 'https' : 'http'}://${host}`
}

function authorizePage({ instanceName, clientName, redirectHost, scope, csrf, hiddenFields, error }) {
  const hiddenInputs = Object.entries(hiddenFields)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>授权连接到「${escapeHtml(instanceName)}」</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1115; color: #e8ecf1; padding: 20px; }
  .card { width: 100%; max-width: 420px; background: #171a21; border: 1px solid #2b313d; border-radius: 14px; padding: 24px; box-sizing: border-box; box-shadow: 0 12px 40px rgba(0,0,0,.4); }
  h1 { font-size: 18px; margin: 0 0 8px; }
  p { font-size: 13px; line-height: 1.55; color: #aab4c3; margin: 0 0 14px; }
  .meta { background: #101319; border: 1px solid #252b36; border-radius: 10px; padding: 12px; font-size: 13px; margin-bottom: 16px; }
  .meta div { margin: 4px 0; word-break: break-all; }
  .meta span { color: #8c96a6; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[type=text] { width: 100%; box-sizing: border-box; padding: 10px 12px; font-size: 18px; letter-spacing: 2px; text-transform: uppercase; border-radius: 8px; border: 1px solid #394252; background: #0f1115; color: #fff; text-align: center; }
  input[type=text]:focus { outline: 2px solid #4c8dff; border-color: #4c8dff; }
  .err { background: rgba(239,68,68,.14); border: 1px solid rgba(239,68,68,.45); color: #fca5a5; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
  .actions { display: flex; gap: 10px; margin-top: 16px; }
  button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .approve { background: #3b82f6; color: #fff; }
  .deny { background: #262c37; color: #cbd5e1; }
</style>
</head>
<body>
  <main class="card">
    <h1>授权连接到「${escapeHtml(instanceName)}」</h1>
    <p>请在 DSH「设置 → alps-dsh → DSH 远端 MCP」点击「生成一次性配对码」，并将 8 位配对码输入下方以批准此连接。</p>
    <div class="meta">
      <div><span>本机实例：</span>${escapeHtml(instanceName)}</div>
      <div><span>应用：</span>${escapeHtml(clientName)}</div>
      <div><span>回调域：</span>${escapeHtml(redirectHost)}</div>
      <div><span>权限范围：</span>${escapeHtml(scope)}</div>
    </div>
    ${error ? `<div class="err" role="alert">${escapeHtml(error)}</div>` : ''}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      ${hiddenInputs}
      <label for="pairing_code">一次性配对码（如 ABCD-2345）</label>
      <input id="pairing_code" name="pairing_code" type="text" autocomplete="one-time-code" placeholder="XXXX-XXXX" maxlength="16" autofocus>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">批准连接</button>
      </div>
    </form>
  </main>
</body>
</html>`
}

export function protectedResourceMetadata(origin, endpointPath) {
  return {
    resource: `${origin}${endpointPath}`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: [MCP_SCOPE],
  }
}

export function authorizationServerMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [MCP_SCOPE],
  }
}

export async function handleOAuthRequest({ req, res, url, readBody, store, getDynamicOrigin }) {
  const settings = store.getSettings()
  const origin = resolvePublicOrigin(req, settings, getDynamicOrigin?.() || '')
  const endpointPath = settings.endpointPath
  const pathname = url.pathname

  // RFC 9728 Protected Resource Metadata (only served once endpointPath is configured).
  if (req.method === 'GET' && endpointPath && (
    pathname === '/.well-known/oauth-protected-resource'
    || pathname === `/.well-known/oauth-protected-resource${endpointPath}`
  )) {
    sendJson(res, 200, protectedResourceMetadata(origin, endpointPath))
    return true
  }

  // RFC 8414 Authorization Server Metadata (+ OIDC discovery alias).
  if (req.method === 'GET' && (pathname === '/.well-known/oauth-authorization-server' || pathname === '/.well-known/openid-configuration')) {
    sendJson(res, 200, authorizationServerMetadata(origin))
    return true
  }

  // RFC 7591 Dynamic Client Registration (DCR).
  if (req.method === 'POST' && pathname === '/oauth/register') {
    let body
    try {
      body = JSON.parse(await readBody(req, 32 * 1024))
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON payload.' })
      return true
    }
    const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter(isValidRedirectUri) : []
    if (redirectUris.length === 0) {
      sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one valid https redirect_uri is required.' })
      return true
    }
    const record = await store.registerClient({ clientName: body.client_name, redirectUris })
    sendJson(res, 201, {
      client_id: record.clientId,
      client_id_issued_at: Math.floor(record.createdAt / 1000),
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    return true
  }

  // OAuth 2.1 Authorization Endpoint.
  if (pathname === '/oauth/authorize' && (req.method === 'GET' || req.method === 'POST')) {
    let params
    if (req.method === 'GET') {
      params = Object.fromEntries(url.searchParams.entries())
    } else {
      const raw = await readBody(req, 16 * 1024)
      params = Object.fromEntries(new URLSearchParams(raw).entries())
    }

    const clientId = String(params.client_id ?? '')
    const redirectUri = String(params.redirect_uri ?? '')
    const responseType = String(params.response_type ?? '')
    const state = String(params.state ?? '')
    const codeChallenge = String(params.code_challenge ?? '')
    const codeChallengeMethod = String(params.code_challenge_method ?? '')
    const scope = String(params.scope || MCP_SCOPE)
    const resource = String(params.resource ?? '')

    const client = store.getClient(clientId)
    if (!client || !client.redirectUris.includes(redirectUri) || !isValidRedirectUri(redirectUri)) {
      sendHtml(res, 400, '<!doctype html><meta charset="utf-8"><title>无效客户端</title><p>未注册的客户端或回调地址不匹配，请从 Gemini 重新发起关联。</p>')
      return true
    }

    const redirectError = (code, description) => {
      const target = new URL(redirectUri)
      target.searchParams.set('error', code)
      if (description) target.searchParams.set('error_description', description)
      if (state) target.searchParams.set('state', state)
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' })
      res.end()
    }

    if (responseType !== 'code') {
      redirectError('unsupported_response_type', 'Only response_type=code is supported.')
      return true
    }
    if (!codeChallenge || codeChallengeMethod !== 'S256') {
      redirectError('invalid_request', 'PKCE with code_challenge_method=S256 is required.')
      return true
    }

    const hiddenFields = {
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: responseType,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      scope,
      resource,
    }
    const redirectHost = new URL(redirectUri).host
    const instanceName = settings.instanceName

    if (req.method === 'GET') {
      const csrf = store.issueCsrfToken()
      sendHtml(res, 200, authorizePage({ instanceName, clientName: client.clientName, redirectHost, scope, csrf, hiddenFields }))
      return true
    }

    if (!store.consumeCsrfToken(params.csrf)) {
      const csrf = store.issueCsrfToken()
      sendHtml(res, 400, authorizePage({
        instanceName, clientName: client.clientName, redirectHost, scope, csrf, hiddenFields,
        error: '授权页面已过期，请重新输入配对码。',
      }))
      return true
    }

    if (params.decision === 'deny') {
      redirectError('access_denied', 'User denied the connection request.')
      return true
    }

    const check = store.consumePairingCode(params.pairing_code)
    if (!check.ok) {
      const csrf = store.issueCsrfToken()
      sendHtml(res, 400, authorizePage({
        instanceName, clientName: client.clientName, redirectHost, scope, csrf, hiddenFields, error: check.reason,
      }))
      return true
    }

    const code = store.createAuthCode({ clientId, redirectUri, codeChallenge, resource, scope })
    const target = new URL(redirectUri)
    target.searchParams.set('code', code)
    if (state) target.searchParams.set('state', state)
    res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' })
    res.end()
    return true
  }

  // OAuth 2.1 Token Endpoint.
  if (req.method === 'POST' && pathname === '/oauth/token') {
    const raw = await readBody(req, 32 * 1024)
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
    let params
    try {
      params = contentType.includes('application/json')
        ? JSON.parse(raw)
        : Object.fromEntries(new URLSearchParams(raw).entries())
    } catch {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Malformed token request body.' })
      return true
    }

    let clientId = String(params?.client_id ?? '')
    const authHeader = String(req.headers.authorization ?? '')
    if (!clientId && authHeader.startsWith('Basic ')) {
      try {
        const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8')
        const idx = decoded.indexOf(':')
        if (idx >= 0) clientId = decoded.slice(0, idx)
      } catch {
        // Ignore malformed Basic header.
      }
    }

    const grantType = String(params?.grant_type ?? '')
    if (grantType === 'authorization_code') {
      const code = String(params?.code ?? '')
      const redirectUri = String(params?.redirect_uri ?? '')
      const verifier = String(params?.code_verifier ?? '')
      const entry = store.consumeAuthCode(code)
      if (!entry) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' })
        return true
      }
      if (entry.clientId !== clientId || entry.redirectUri !== redirectUri) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Client or redirect_uri mismatch.' })
        return true
      }
      if (!verifier || !safeEqual(sha256Base64Url(verifier), entry.codeChallenge)) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed.' })
        return true
      }
      const tokenResponse = await store.issueTokenPair({
        clientId: entry.clientId,
        scope: entry.scope,
        resource: entry.resource,
      })
      sendJson(res, 200, tokenResponse)
      return true
    }

    if (grantType === 'refresh_token') {
      const refreshToken = String(params?.refresh_token ?? '')
      if (!refreshToken) {
        sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing refresh_token.' })
        return true
      }
      const tokenResponse = await store.refreshTokenPair(refreshToken, clientId || undefined)
      if (!tokenResponse) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' })
        return true
      }
      sendJson(res, 200, tokenResponse)
      return true
    }

    sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Use authorization_code or refresh_token.' })
    return true
  }

  return false
}
