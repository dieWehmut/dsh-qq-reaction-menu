/**
 * OneBot forward-WebSocket event listener (read-only side of the plugin).
 *
 * It ONLY receives notice frames and hands them to the injected onEvent callback.
 * It never sends QQ messages, never toggles reactions, never calls OneBot write
 * actions. Every dependency is injectable so tests run without a real gateway,
 * real network, or real timers.
 *
 * Security: the access_token is appended to the connect URL at call time only;
 * it never appears in logs or status(). All error text is redacted first.
 */
import { ErrorCodes, ReactionMenuError } from './errors.mjs';
import { defaultConfig, resolveToken } from './config.mjs';

const WS_CLOSED = 3;
const decoder = new TextDecoder('utf-8');

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

/** Strip credentials from any text before it reaches a log or status(). */
function redact(text, token) {
  let out = String(text ?? '');
  if (token) out = out.split(token).join('[redacted]');
  out = out.replace(/access_token=[^&\s"'`]*/gi, 'access_token=[redacted]');
  return out;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  if (error && typeof error.message === 'string') return error.message;
  return '未知错误';
}

export function createReactionListener(config, dependencies = {}) {
  const onEvent = dependencies.onEvent;
  if (typeof onEvent !== 'function') {
    throw new ReactionMenuError(ErrorCodes.CONFIG, 'createReactionListener 必须注入 onEvent 回调');
  }
  const logger = dependencies.logger ?? console;
  const WebSocketImpl = dependencies.WebSocketImpl ?? globalThis.WebSocket;
  const now = dependencies.now ?? (() => Date.now());
  const timers = dependencies.timers ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  const env = dependencies.env ?? process.env;
  const random = dependencies.random ?? Math.random;

  const ws = config?.ws ?? {};
  const enabled = ws.enabled === true;
  const baseUrl = typeof ws.url === 'string' && ws.url ? ws.url : defaultConfig.ws.url;
  const baseDelay = positiveInteger(ws.reconnectMs, defaultConfig.ws.reconnectMs);
  const maxDelay = Math.max(baseDelay, positiveInteger(ws.maxReconnectMs, defaultConfig.ws.maxReconnectMs));

  let stopped = true;
  let connected = false;
  let current = null;
  let reconnectTimer = null;
  let nextDelay = baseDelay;
  let activeToken = '';
  let attempts = 0;
  let reconnects = 0;
  let frames = 0;
  let parseErrors = 0;
  let handlerErrors = 0;
  let lastEventAt = null;
  let lastError = null;

  function warn(message) {
    try { logger.warn?.(message); } catch { /* logging must never break the listener */ }
  }

  function noteError(error) {
    lastError = redact(errorMessage(error), activeToken);
    return lastError;
  }

  /** Public URL never carries the access_token appended at connect time. */
  function publicUrl() {
    try {
      const url = new URL(baseUrl);
      url.searchParams.delete('access_token');
      url.username = '';
      url.password = '';
      url.hash = '';
      return url.toString().replace(/\/$/, '');
    } catch {
      return String(baseUrl).split(/[?#]/)[0];
    }
  }

  function connectUrl() {
    activeToken = resolveToken(ws, env);
    try {
      const url = new URL(baseUrl);
      url.searchParams.delete('access_token');
      if (activeToken) url.searchParams.set('access_token', activeToken);
      return url.toString();
    } catch {
      return baseUrl;
    }
  }

  function unref(timer) {
    try { timer?.unref?.(); } catch { /* best effort */ }
  }

  function bind(socket, type, handler) {
    if (typeof socket.addEventListener === 'function') socket.addEventListener(type, handler);
    else socket['on' + type] = handler;
  }

  function frameText(data) {
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return decoder.decode(data);
    return String(data ?? '');
  }

  function handleHandlerError(error) {
    handlerErrors += 1;
    warn('reaction-menu ws: onEvent 处理失败（' + noteError(error) + '）');
  }

  function handleMessage(socket, event) {
    if (stopped || socket !== current) return;
    frames += 1;
    let payload;
    try {
      payload = JSON.parse(frameText(event?.data));
    } catch (error) {
      parseErrors += 1;
      warn('reaction-menu ws: 事件帧 JSON 解析失败（' + noteError(error) + '）');
      return;
    }
    lastEventAt = now();
    try {
      Promise.resolve(onEvent(payload)).catch(handleHandlerError);
    } catch (error) {
      handleHandlerError(error);
    }
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const exponential = Math.min(nextDelay, maxDelay);
    // Equal jitter: realized delay in [exponential/2, exponential].
    // Inject random=()=>1 for the exact base,2*base,4*base,... capped sequence.
    const factor = 0.5 + 0.5 * Math.min(1, Math.max(0, random()));
    const delay = Math.max(1, Math.round(exponential * factor));
    nextDelay = Math.min(exponential * 2, maxDelay);
    reconnectTimer = timers.setTimeout(() => {
      reconnectTimer = null;
      if (stopped) return;
      reconnects += 1;
      openSocket();
    }, delay);
    unref(reconnectTimer);
    warn('reaction-menu ws: 连接断开，' + delay + 'ms 后重连');
  }

  function handleDisconnect(socket) {
    if (socket !== current) return;
    current = null;
    connected = false;
    try {
      if (socket.readyState !== (WebSocketImpl.CLOSED ?? WS_CLOSED)) socket.close?.();
    } catch { /* already gone */ }
    if (stopped) return;
    scheduleReconnect();
  }

  function openSocket() {
    attempts += 1;
    let socket;
    try {
      const url = connectUrl();
      socket = new WebSocketImpl(url);
    } catch (error) {
      warn('reaction-menu ws: 建立连接失败（' + noteError(error) + '）');
      scheduleReconnect();
      return;
    }
    current = socket;
    bind(socket, 'open', () => {
      if (stopped || socket !== current) return;
      connected = true;
      nextDelay = baseDelay;
    });
    bind(socket, 'message', (event) => handleMessage(socket, event));
    bind(socket, 'error', (event) => {
      if (socket !== current) return;
      warn('reaction-menu ws: 连接错误（' + noteError(event?.error ?? event?.message ?? 'socket error') + '）');
      handleDisconnect(socket);
    });
    bind(socket, 'close', () => handleDisconnect(socket));
  }

  function start() {
    if (!enabled || !stopped) return;
    stopped = false;
    nextDelay = baseDelay;
    openSocket();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (reconnectTimer !== null) {
      try { timers.clearTimeout(reconnectTimer); } catch { /* best effort */ }
      reconnectTimer = null;
    }
    const socket = current;
    current = null;
    connected = false;
    if (socket) {
      try { socket.close?.(); } catch (error) { warn('reaction-menu ws: 关闭连接失败（' + noteError(error) + '）'); }
    }
  }

  function status() {
    return {
      enabled, connected, stopped,
      attempts, reconnects, frames, parseErrors, handlerErrors,
      lastEventAt, lastError,
      url: publicUrl(),
    };
  }

  return { start, stop, status };
}
