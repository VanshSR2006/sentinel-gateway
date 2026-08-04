const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '../apps/frontend');

fs.readdirSync(dir).forEach(file => {
  if (file.endsWith('.html') && file !== 'landing.html') {
    const filePath = path.join(dir, file);
    let content = fs.readFileSync(filePath, 'utf8');
    
    // Replace signOut and auth failure redirects to landing.html
    const updated = content
      .replaceAll("window.location.href = 'signup.html'", "window.location.href = 'landing.html'")
      .replaceAll('window.location.href = "signup.html"', 'window.location.href = "landing.html"');
    
    fs.writeFileSync(filePath, updated, 'utf8');
    console.log('Updated:', file);
  }
});
