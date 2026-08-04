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

// Update this to your deployed backend URL before deploying to Vercel.
const API_BASE = 'https://sentinel-gateway-wuli.onrender.com';

// Check if the current user has operator privileges and reveal the
// Operator Control sidebar link accordingly.  The link starts hidden
// in the markup; this function only unhides it for operator accounts.
// Status is cached in localStorage to prevent flickering on navigation.
async function revealOperatorNavigation() {
  const link = document.getElementById('operatorNavLink');
  if (!link) return;

  // Check cached operator status first to avoid flickering
  const cachedStatus = localStorage.getItem('agw_is_operator');
  if (cachedStatus === 'true') {
    link.classList.remove('hidden');
    return;
  }

  // If we've already checked and it's false, keep it hidden
  if (cachedStatus === 'false') {
    return;
  }

  // First time check - make the API call
  try {
    const response = await apiFetch('/operator/overview');
    if (response.ok) {
      link.classList.remove('hidden');
      localStorage.setItem('agw_is_operator', 'true');
    } else {
      localStorage.setItem('agw_is_operator', 'false');
    }
  } catch (error) {
    if (error instanceof Error && error.message === 'Not authenticated') return;
    localStorage.setItem('agw_is_operator', 'false');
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

  const response = await fetch(`${API_BASE}${path}`, { ...init, headers });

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
