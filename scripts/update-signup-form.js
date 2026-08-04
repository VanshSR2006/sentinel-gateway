const fs = require('fs');
const path = require('path');

const fp = path.resolve(__dirname, '../apps/frontend/index.html');
let c = fs.readFileSync(fp, 'utf8');

// 1. Add CSS for hover login form (before the closing </style> of the last style block)
c = c.replace(
  /<\/style>\s*<style>/,
  `  /* Hover login reveal */
  .hover-login-wrap {
    position: relative;
    text-align: center;
    margin-top: 1rem;
  }
  .hover-login-trigger {
    color: #c5c5d7;
    font-size: 13px;
  }
  .hover-login-trigger .underline-link {
    color: #bcc2ff;
    text-decoration: underline;
    cursor: pointer;
    font-weight: 600;
  }
  .hover-login-popover {
    display: none;
    position: absolute;
    bottom: 100%;
    left: 50%;
    transform: translateX(-50%);
    margin-bottom: 8px;
    background: #131620;
    border: 1px solid #23283B;
    border-radius: 8px;
    padding: 16px;
    width: 260px;
    box-shadow: 0 -8px 32px rgba(0,0,0,0.4);
    z-index: 50;
  }
  .hover-login-wrap:hover .hover-login-popover,
  .hover-login-popover:hover {
    display: block;
  }
  .hover-login-popover input {
    background-color: #e2e2e9 !important;
    border: 1px solid #23283B;
    color: #111318 !important;
    width: 100%;
    padding: 6px 10px;
    border-radius: 4px;
    font-size: 13px;
    margin-bottom: 8px;
  }
  .hover-login-popover button {
    width: 100%;
    background: #5B6EF5;
    color: #fff;
    border: none;
    padding: 8px;
    border-radius: 4px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  .hover-login-popover button:hover {
    background: #4a5bd1;
  }
</style>
<style>`
);

// 2. Add name and phone fields to the signup form (before the email field)
c = c.replace(
  `<div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Email
            Address</label>
          <input id="signupEmail" type="email" required autocomplete="email"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="dev@company.com" />
        </div>
        <div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Create Password
            <span class="text-on-surface-variant font-normal text-xs">(min 8 chars)</span></label>
          <input id="signupPassword" type="password" required autocomplete="new-password" minlength="8"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="••••••••" />
        </div>`,
  `<div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Full Name</label>
          <input id="signupName" type="text" required autocomplete="name"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="John Doe" />
        </div>
        <div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Email
            Address</label>
          <input id="signupEmail" type="email" required autocomplete="email"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="dev@company.com" />
        </div>
        <div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Phone
            <span class="text-on-surface-variant font-normal text-xs">(optional)</span></label>
          <input id="signupPhone" type="tel" autocomplete="tel"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="+1 555 000 0000" />
        </div>
        <div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Create Password
            <span class="text-on-surface-variant font-normal text-xs">(min 8 chars)</span></label>
          <input id="signupPassword" type="password" required autocomplete="new-password" minlength="8"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="••••••••" />
        </div>
        <div class="space-y-stack-xs">
          <label class="font-label-caps text-label-caps text-on-surface-variant uppercase block mb-1">Confirm Password</label>
          <input id="signupConfirmPassword" type="password" required autocomplete="new-password" minlength="8"
            class="input-field w-full px-stack-md py-stack-sm rounded text-body-md font-body-md"
            placeholder="••••••••" />
        </div>`
);

// 3. Add "Not a new user? Login" hover form after the signup button and terms text
c = c.replace(
  `<p class="font-body-sm text-body-sm text-on-surface-variant text-center pt-stack-sm">
          By clicking, you agree to our <a class="text-primary underline" href="#">Terms of Service</a>.
        </p>
      </form>`,
  `<p class="font-body-sm text-body-sm text-on-surface-variant text-center pt-stack-sm">
          By clicking, you agree to our <a class="text-primary underline" href="#">Terms of Service</a>.
        </p>

        <!-- Not a new user? Login with hover reveal -->
        <div class="hover-login-wrap">
          <span class="hover-login-trigger">Not a new user? <span class="underline-link">Login</span></span>
          <div class="hover-login-popover" id="hoverLoginForm">
            <input id="hoverLoginEmail" type="email" placeholder="Email" />
            <input id="hoverLoginPassword" type="password" placeholder="Password" />
            <button onclick="handleHoverLogin(event)">Login</button>
          </div>
        </div>
      </form>`
);

// 4. Update handleSignup to send name, phone and validate password confirmation
c = c.replace(
  `async function handleSignup(e) {
      e.preventDefault();
      hideError('signup');
      setLoading('signup', true);
      try {
        const res = await fetch('http://localhost:3000/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: document.getElementById('signupEmail').value,
            password: document.getElementById('signupPassword').value,
          }),
        });
        const data = await res.json();
        if (!res.ok) { showError('signup', data.error || 'Signup failed'); return; }
        setToken(data.token);
        window.location.href = 'onboarding.html';
      } catch {
        showError('signup', 'Cannot reach the gateway — is the server running?');
      } finally {
        setLoading('signup', false);
      }
    }`,
  `async function handleSignup(e) {
      e.preventDefault();
      hideError('signup');
      const name = document.getElementById('signupName').value.trim();
      const email = document.getElementById('signupEmail').value;
      const phone = document.getElementById('signupPhone').value.trim();
      const password = document.getElementById('signupPassword').value;
      const confirmPassword = document.getElementById('signupConfirmPassword').value;
      if (!name) { showError('signup', 'Name is required'); return; }
      if (password !== confirmPassword) { showError('signup', 'Passwords do not match'); return; }
      setLoading('signup', true);
      try {
        const res = await fetch('http://localhost:3000/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, email, phone: phone || undefined, password }),
        });
        const data = await res.json();
        if (!res.ok) { showError('signup', data.error || 'Signup failed'); return; }
        setToken(data.token);
        window.location.href = 'onboarding.html';
      } catch {
        showError('signup', 'Cannot reach the gateway — is the server running?');
      } finally {
        setLoading('signup', false);
      }
    }

    async function handleHoverLogin(e) {
      e.preventDefault();
      const email = document.getElementById('hoverLoginEmail').value;
      const password = document.getElementById('hoverLoginPassword').value;
      if (!email || !password) return;
      try {
        const res = await fetch('http://localhost:3000/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        });
        const data = await res.json();
        if (!res.ok) { alert(data.error || 'Login failed'); return; }
        setToken(data.token);
        window.location.href = 'dashboard.html';
      } catch {
        alert('Cannot reach the gateway — is the server running?');
      }
    }`
);

fs.writeFileSync(fp, c);
console.log('Updated index.html with new signup form and hover login');