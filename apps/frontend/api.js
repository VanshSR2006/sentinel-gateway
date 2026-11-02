// api.js — shared API client for all frontend pages
// Known simplification: uses localStorage for JWT storage.
// Production hardening would use HttpOnly cookies to eliminate XSS exposure.

// Hide the text caret on all non-input elements so the blinking cursor
// only appears in form fields where typing is actually required.
(function () {
  const style = document.createElement('style');
  style.textContent = `
    body, h1, h2, h3, h4, h5, h6, p, span, a, div, button, nav, section,
    footer, header, main, article, label, table, th, td, li, ul, ol,
    pre, code, svg, i, b, strong, em, small, blockquote {
      caret-color: transparent;
    }
    input, textarea {
      caret-color: auto;
    }
  `;
  document.head.appendChild(style);
})();

// Dynamic backend URL: points to local origin when running locally, or deployed backend on Render.
const API_BASE = (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'))
  ? (window.location.port ? `${window.location.protocol}//${window.location.hostname}:${window.location.port}` : 'http://localhost:3000')
  : 'https://sentinel-gateway-wuli.onrender.com';

// ─── KEY BOUNDARY ────────────────────────────────────────────────────────────
// This file is served to and executed in the browser.
// NEVER place any of the following here:
//   • JWT_SECRET, DATABASE_URL, UPSTASH_REDIS_REST_TOKEN, or any env-var secret
//   • A raw API key that carries operator / admin privileges (GATEWAY_ADMIN_KEY)
//   • Any credential read from process.env
//
// What the browser legitimately holds:
//   • A short-lived JWT Bearer token (scoped to one tenant, stored in localStorage)
//   • The public API_BASE URL above
//
// All privileged operations (operator actions, DB writes) are performed
// server-side and gated by the requireOperator middleware in auth.ts.
// The admin/operator key never leaves the server.
// ─────────────────────────────────────────────────────────────────────────────


function setOperatorNavigationVisible(isOperator) {
  const endpointLinks = document.querySelectorAll('a[href="endpoints.html"]');
  endpointLinks.forEach((endpointLink) => endpointLink.classList.toggle('hidden', !isOperator));

  const operatorLink = document.getElementById('operatorNavLink');
  if (operatorLink) operatorLink.classList.toggle('hidden', !isOperator);
}

// Check if the current user has operator privileges and reveal the
// Operator Control sidebar link accordingly.  The link starts hidden
// in the markup; this function only unhides it for operator accounts.
// Status is cached in localStorage to prevent flickering on navigation.
async function revealOperatorNavigation() {
  // Check cached operator status first to avoid flickering
  const cachedStatus = localStorage.getItem('agw_is_operator');
  if (cachedStatus === 'true') {
    setOperatorNavigationVisible(true);
    return;
  }

  // If we've already checked and it's false, keep it hidden
  if (cachedStatus === 'false') {
    setOperatorNavigationVisible(false);
    return;
  }

  // First time check - make the API call
  try {
    const response = await apiFetch('/operator/overview');
    if (response.ok) {
      localStorage.setItem('agw_is_operator', 'true');
      setOperatorNavigationVisible(true);
    } else {
      localStorage.setItem('agw_is_operator', 'false');
      setOperatorNavigationVisible(false);
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Not authenticated') return;
    localStorage.setItem('agw_is_operator', 'false');
    setOperatorNavigationVisible(false);
  }
}

// Guard pages that manage global gateway configuration. Authorization remains
// enforced by the API, while this prevents tenant accounts from rendering an
// operator-only screen or issuing follow-up operator requests.
async function requireOperatorPage() {
  if (!getToken()) {
    window.location.replace('landing.html');
    return false;
  }

  try {
    const response = await apiFetch('/operator/overview');
    if (response.ok) {
      localStorage.setItem('agw_is_operator', 'true');
      return true;
    }

    if (response.status === 403) {
      localStorage.setItem('agw_is_operator', 'false');
      window.location.replace('dashboard.html');
      return false;
    }

    return false;
  } catch (error) {
    return false;
  }
}

function getToken() {
  return localStorage.getItem('agw_token');
}

function setToken(token) {
  localStorage.setItem('agw_token', token);
}

function clearToken() {
  localStorage.removeItem('agw_token');
  localStorage.removeItem('agw_is_operator');
}

async function apiFetch(path, init = {}, { skipAuthRedirect = false } = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(init.headers || {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...init,
    headers,
  });

  // Redirect to login on 401 only for protected routes.
  // Auth endpoints (/auth/login, /auth/signup) legitimately return 401 for
  // wrong credentials — they must opt out so the error surfaces to the caller.
  if (response.status === 401 && !skipAuthRedirect) {
    clearToken();
    window.location.href = 'landing.html';
    throw new Error('Not authenticated');
  }

  return response;
}
