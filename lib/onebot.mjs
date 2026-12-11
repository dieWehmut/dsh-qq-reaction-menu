import { ErrorCodes, ReactionMenuError } from './errors.mjs';
import { resolveToken } from './config.mjs';

/** Only the actions this plugin needs; anything else is refused before the socket. */
export const ALLOWED_ACTIONS = Object.freeze(['send_group_msg', 'set_msg_emoji_like', 'get_login_info', 'get_group_list']);

/** Upstream text is untrusted: it reaches tool output, so it is redacted and bounded here. */
export const MAX_GATEWAY_MESSAGE = 200;

const SECRET_PATTERNS = Object.freeze([
  /bearer\s+[A-Za-z0-9._~+\/-]{6,}/gi,
  /sk-[A-Za-z0-9._-]{8,}/g,
  /\b(SESSDATA|bili_jct|buvid3|buvid4|DedeUserID|access_token|accessToken|api[_-]?key|token|secret|password|passwd|cookie|authorization)\s*[=:]\s*[^\s,;'"]{4,}/gi,
  /[A-Za-z0-9+\/=_-]{32,}/g,
]);

/** Single line, secrets removed, hard length cap. Short honest messages stay verbatim. */
export function sanitizeGatewayMessage(value) {
  if (typeof value !== 'string' || !value) return '';
  let text = value;
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[redacted]');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > MAX_GATEWAY_MESSAGE) text = text.slice(0, MAX_GATEWAY_MESSAGE) + '…';
  return text;
}

/** retcode is echoed into tool output too; only a plain integer is safe to show. */
function safeRetcode(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (typeof value === 'string' && /^-?\d{1,12}$/.test(value)) return value;
  if (value === undefined || value === null) return 'missing';
  return 'invalid';
}

export function createOneBotClient(config, dependencies = {}) {
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  const env = dependencies.env ?? process.env;
  const baseUrl = config.onebot.baseUrl;
  const timeoutMs = config.onebot.timeoutMs;

  async function call(action, params = {}, { signal } = {}) {
    if (!ALLOWED_ACTIONS.includes(action)) {
      throw new ReactionMenuError(ErrorCodes.CONFIG, '不允许的 OneBot 动作：' + action);
    }
    const token = resolveToken(config.onebot, env);
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response;
    try {
      response = await fetchImpl(baseUrl + '/' + action, {
        method: 'POST', headers, body: JSON.stringify(params), redirect: 'error', signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new ReactionMenuError(ErrorCodes.GATEWAY, 'OneBot 网关不可达或超时（' + action + '）', { cause: error });
    }
    // A proxy error page can carry a valid envelope; the HTTP status decides first.
    const status = typeof response?.status === 'number' ? response.status : undefined;
    if (response?.ok === false || (status !== undefined && (status < 200 || status >= 300))) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
      throw new ReactionMenuError(ErrorCodes.GATEWAY, 'OneBot 返回 HTTP ' + (status ?? 'unknown') + '（' + action + '）');
    }
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      throw new ReactionMenuError(ErrorCodes.GATEWAY, 'OneBot 返回非 JSON（' + action + '）', { cause: error });
    }
    if (payload?.status !== 'ok' || payload?.retcode !== 0) {
      const retcode = safeRetcode(payload?.retcode);
      const message = sanitizeGatewayMessage(payload?.message);
      throw new ReactionMenuError(ErrorCodes.GATEWAY, action + ' 失败（retcode ' + retcode + '）' + (message ? '：' + message : ''));
    }
    return payload.data;
  }

  return { call };
}
