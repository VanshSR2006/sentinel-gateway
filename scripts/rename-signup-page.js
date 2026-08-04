const fs = require('fs');
const path = require('path');

const dir = path.resolve(__dirname, '../apps/frontend');

// 1. Copy index.html to signup.html
const indexContent = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
fs.writeFileSync(path.join(dir, 'signup.html'), indexContent);
console.log('Created signup.html (copy of index.html)');

// 2. Make index.html a simple redirect to landing.html
const redirectHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta content="width=device-width, initial-scale=1.0" name="viewport"/>
<title>API Gateway</title>
<script>
  // Redirect to landing page — signup/login is now at signup.html
  window.location.href = 'landing.html';
</script>
</head>
<body>
  <p>Redirecting to <a href="landing.html">landing page</a>...</p>
</body>
</html>
`;
fs.writeFileSync(path.join(dir, 'index.html'), redirectHtml);
console.log('Made index.html redirect to landing.html');

// 3. Update all frontend files to replace 'index.html' with 'signup.html'
//    (except index.html itself which is now a redirect)
const filesToUpdate = [
  'landing.html',
  'dashboard.html',
  'keys.html',
  'decision.html',
  'operator.html',
  'onboarding.html',
  'attack.html',
  'anomaly.html',
  'endpoints.html',
  'monitor.html',
  'api.js',
];

filesToUpdate.forEach(f => {
  const fp = path.join(dir, f);
  if (!fs.existsSync(fp)) {
    console.log('Skipped (not found): ' + f);
    return;
  }
  let c = fs.readFileSync(fp, 'utf8');
  
  // Replace all occurrences of 'index.html' with 'signup.html'
  // This catches: href="index.html", href='index.html', 'index.html', "index.html"
  const before = (c.match(/index\.html/g) || []).length;
  c = c.replace(/index\.html/g, 'signup.html');
  
  fs.writeFileSync(fp, c);
  if (before > 0) {
    console.log('Updated ' + f + ' (' + before + ' references)');
  }
});

console.log('\nDone! Summary:');
console.log('  - landing.html = marketing/landing page (unchanged)');
console.log('  - signup.html = signup/login page (was index.html)');
console.log('  - index.html = redirect to landing.html');
console.log('  - All references updated to point to signup.html');