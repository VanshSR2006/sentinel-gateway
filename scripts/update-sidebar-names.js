const fs = require('fs');
const path = require('path');

const dir = path.resolve(__dirname, '../apps/frontend');
const files = ['anomaly.html', 'attack.html', 'decision.html', 'endpoints.html', 'keys.html', 'monitor.html'];

files.forEach(f => {
  const fp = path.join(dir, f);
  let c = fs.readFileSync(fp, 'utf8');

  // Replace userEmail to show name if available, fallback to Tenant ID
  c = c.replace(
    /document\.getElementById\('userEmail'\)\.textContent = 'Tenant ' \+ p\.tenantId\.slice\(0, 8\) \+ '…';/g,
    "document.getElementById('userEmail').textContent = p.name || 'Tenant ' + p.tenantId.slice(0, 8) + '…';"
  );

  // Replace userAvatar to show first letter of name if available
  c = c.replace(
    /document\.getElementById\('userAvatar'\)\.textContent = 'T';/g,
    "document.getElementById('userAvatar').textContent = (p.name || 'T').charAt(0).toUpperCase();"
  );

  fs.writeFileSync(fp, c);
  console.log('Updated ' + f);
});

console.log('Done!');