/**
 * 后端接口封装。
 *
 * 令牌策略：首次调用时向 /api/session 取本地令牌并缓存，
 * 之后所有请求都带上 x-runbook-token —— 读接口不校验、写接口校验，
 * 统一带上可以少一处漏带的风险。
 */
const TOKEN_HEADER = 'x-runbook-token';

let tokenPromise = null;

async function loadToken() {
  if (!tokenPromise) {
    tokenPromise = fetch('/api/session', { headers: { accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => body?.token ?? '')
      .catch(() => '');
  }
  return tokenPromise;
}

export function resetToken() {
  tokenPromise = null;
}

async function request(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const token = await loadToken();
  const options = { method, headers: { accept: 'application/json', ...headers } };
  if (token) options.headers[TOKEN_HEADER] = token;

  if (body !== undefined) {
    if (body instanceof FormData) {
      options.body = body;
    } else {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
  }

  let response;
  try {
    response = await fetch(`/api${path}`, options);
  } catch (err) {
    throw new Error(`无法连接后端服务：${err.message}`);
  }

  if (raw) return response;

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }

  if (!response.ok) {
    const error = new Error(data?.error || data?.message || `请求失败（HTTP ${response.status}）`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

export const api = {
  health: () => request('/health'),
  session: () => request('/session'),

  // ---- 驱动元数据 ----
  driverTypes: (config) =>
    request(config ? `/meta/driver-types?config=${encodeURIComponent(JSON.stringify(config))}` : '/meta/driver-types'),

  // ---- 连接 ----
  listConnections: () => request('/connections'),
  getConnection: (id) => request(`/connections/${id}`),
  createConnection: (payload) => request('/connections', { method: 'POST', body: payload }),
  updateConnection: (id, payload) => request(`/connections/${id}`, { method: 'PUT', body: payload }),
  deleteConnection: (id) => request(`/connections/${id}`, { method: 'DELETE' }),
  testConnection: (id) => request(`/connections/${id}/test`, { method: 'POST' }),
  testDraftConnection: (payload) => request('/connections/test', { method: 'POST', body: payload }),
  refreshConnections: () => request('/connections/refresh', { method: 'POST' }),
  exportConnections: (includePasswords = false) =>
    request(`/connections/export?includePasswords=${includePasswords ? '1' : '0'}`, { raw: true }),
  importConnections: (payload) => request('/connections/import', { method: 'POST', body: payload }),

  // ---- 脚本 ----
  listScripts: () => request('/scripts'),
  getScript: (id, head) => request(`/scripts/${id}${head ? `?head=${head}` : ''}`),
  updateScript: (id, payload) => request(`/scripts/${id}`, { method: 'PUT', body: payload }),
  deleteScript: (id) => request(`/scripts/${id}`, { method: 'DELETE' }),
  reanalyzeScript: (id) => request(`/scripts/${id}/reanalyze`, { method: 'POST', body: {} }),
  archiveScript: (id) => request(`/scripts/${id}/archive`, { method: 'POST', body: {} }),
  unarchiveScript: (id) => request(`/scripts/${id}/unarchive`, { method: 'POST', body: {} }),
  createScript: (payload) => request('/scripts', { method: 'POST', body: payload }),
  scriptLines: (id, offset = 0, limit = 200) =>
    request(`/scripts/${id}/content?offset=${offset}&limit=${limit}`),
  scriptStatements: (id, head = 50) => request(`/scripts/${id}/content?statements=1&head=${head}`),
  /** 上传单个文件（多文件由调用方循环，便于逐个显示进度） */
  uploadScript: (file, fields = {}) => {
    const form = new FormData();
    form.append('file', file, file.name);
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') form.append(key, value);
    }
    return request('/scripts/upload', { method: 'POST', body: form });
  },

  // ---- 升级任务 ----
  listJobs: () => request('/jobs'),
  getJob: (id) => request(`/jobs/${id}`),
  previewJob: (payload) => request('/jobs/preview', { method: 'POST', body: payload }),
  createJob: (payload) => request('/jobs', { method: 'POST', body: payload }),
  startJob: (id, payload = {}) => request(`/jobs/${id}/start`, { method: 'POST', body: payload }),
  runJobBackup: (id) => request(`/jobs/${id}/backup`, { method: 'POST', body: {} }),
  runJobRollback: (id) => request(`/jobs/${id}/rollback`, { method: 'POST', body: {} }),
  stopJob: (id) => request(`/jobs/${id}/stop`, { method: 'POST', body: {} }),
  retryJob: (id) => request(`/jobs/${id}/retry-failed`, { method: 'POST', body: {} }),
  deleteJob: (id) => request(`/jobs/${id}`, { method: 'DELETE' }),
  jobLogs: (id, after = 0) => request(`/jobs/${id}/logs?after=${after}&limit=400`),

  // ---- 直接 SQL 查询 ----
  executeQuery: (payload) => request('/query/execute', { method: 'POST', body: payload }),
  queryLogs: ({ connectionId, status, limit = 50, offset = 0 } = {}) => {
    const params = new URLSearchParams();
    if (connectionId) params.set('connectionId', String(connectionId));
    if (status) params.set('status', String(status));
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    return request(`/query/logs?${params.toString()}`);
  },
  getQueryLog: (id) => request(`/query/logs/${id}`),
};

export default api;
