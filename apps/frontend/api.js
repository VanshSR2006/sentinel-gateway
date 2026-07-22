// api.js — shared API client for all frontend pages
// Known simplification: uses localStorage for JWT storage.
// Production hardening would use HttpOnly cookies to eliminate XSS exposure.

const API_BASE = 'http://localhost:3000';

function getToken() {
  return localStorage.getItem('agw_token');
}

function setToken(token) {
  localStorage.setItem('agw_token', token);
}

function clearToken() {
  localStorage.removeItem('agw_token');
}

async function apiFetch(path, init = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(init.headers || {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const response = await fetch(`${API_BASE}${path}`, { ...init, headers });

  if (response.status === 401) {
    clearToken();
    window.location.href = 'index.html';
    throw new Error('Not authenticated');
  }

  return response;
}
