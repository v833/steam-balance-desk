import { randomBytes, timingSafeEqual } from 'node:crypto';

export function newAccessToken() {
  return randomBytes(24).toString('base64url');
}

export function checkRequest(req, pathname, token) {
  const hosts = ['127.0.0.1', 'localhost', '[::1]'].map(h => `${h}:${req.socket.localPort}`);
  const host = req.headers.host;
  if (!hosts.includes(host) || (req.headers.origin && req.headers.origin !== `http://${host}`)) {
    return [403, '仅允许本机同源访问'];
  }
  if (!pathname.startsWith('/api/') || pathname === '/api/health') return null;
  const expected = Buffer.from(`Bearer ${token}`);
  const received = Buffer.from(req.headers.authorization || '');
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    return [401, '请使用启动终端中的本机链接重新打开工作台'];
  }
  if (['POST', 'PUT', 'PATCH'].includes(req.method) && !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    return [415, '写操作仅接受 application/json'];
  }
  return null;
}

export const MCP_URL = 'https://mcp.steamdt.com/mcp';
export function checkMcpUrl(value) {
  if (String(value).replace(/\/$/, '') !== MCP_URL) throw new Error('只允许官方 SteamDT MCP 地址');
  return MCP_URL;
}

export function parseLarkCliTarget(targetUrl) {
  const m = String(targetUrl || '').trim().match(/^lark-cli:\/\/([A-Za-z0-9_][A-Za-z0-9._-]*)\/(user|chat)\/([A-Za-z0-9_][A-Za-z0-9_-]*)$/);
  if (!m) throw new Error('lark-cli 通知地址格式错误');
  return { profile: m[1], kind: m[2], id: m[3] };
}

export function checkWebhook(target) {
  if (target.startsWith('lark-cli://')) return parseLarkCliTarget(target);
  const url = URL.parse(target);
  if (url && url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash) {
    if (['open.feishu.cn', 'open.larksuite.com'].includes(url.hostname) && /^\/open-apis\/bot\/v2\/hook\/[\w-]+$/.test(url.pathname)) return 'feishu';
    if (url.hostname === 'oapi.dingtalk.com' && url.pathname === '/robot/send' && url.searchParams.get('access_token')) return 'ding';
  }
  throw new Error('仅支持飞书或钉钉官方 HTTPS 机器人地址、lark-cli');
}
