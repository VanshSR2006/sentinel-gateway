const fs = require('fs');
const path = require('path');

const fp = path.resolve(__dirname, '../apps/frontend/dashboard.html');
let c = fs.readFileSync(fp, 'utf8');

// Dashboard uses 'payload' variable instead of 'p'
c = c.replace(
  /document\.getElementById\('userEmail'\)\.textContent = 'Tenant ' \+ payload\.tenantId\.slice\(0, 8\) \+ '…';/g,
  "document.getElementById('userEmail').textContent = payload.name || 'Tenant ' + payload.tenantId.slice(0, 8) + '…';"
);

c = c.replace(
  /document\.getElementById\('userAvatar'\)\.textContent = 'T';/g,
  "document.getElementById('userAvatar').textContent = (payload.name || 'T').charAt(0).toUpperCase();"
);

fs.writeFileSync(fp, c);
console.log('Updated dashboard.html');