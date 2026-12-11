// Markova Platform Admin API Client (A8 / INSA-GAP-08)
// - Admin RS256 token resides strictly in JS module memory (zero localStorage/sessionStorage persistence).
// - All fetches explicitly enforce credentials: 'omit' (zero ambient cookies).
// - Production builds fail closed if VITE_API_BASE_URL (or VITE_API_URL) is unset.

const rawApiBase = (import.meta.env.VITE_API_BASE_URL || import.meta.env.VITE_API_URL || '').trim();
if (import.meta.env.PROD && !rawApiBase) {
  throw new Error('FATAL [INSA-GAP-08]: VITE_API_BASE_URL must be configured in production admin-dashboard builds.');
}

export const API_BASE = (rawApiBase || 'http://localhost:8000').replace(/\/+$/, '');

let _adminToken = null;

export function getAdminToken() {
  return _adminToken;
}

export function setAdminToken(token) {
  _adminToken = token || null;
}

export function clearAdminToken() {
  _adminToken = null;
  try {
    localStorage.removeItem('admin_user');
  } catch {}
}

export async function adminFetch(path, options = {}) {
  const url = path.startsWith('http://') || path.startsWith('https://')
    ? path
    : `${API_BASE}${path.startsWith('/') ? '' : '/'}${path}`;

  const token = getAdminToken();
  const headers = {
    'Content-Type': 'application/json',
    ...options.headers,
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    ...options,
    credentials: 'omit',
    headers,
  });
}
