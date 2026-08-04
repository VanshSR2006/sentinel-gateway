const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '../apps/frontend');

fs.readdirSync(dir).forEach(file => {
  if (file.endsWith('.html')) {
    const filePath = path.join(dir, file);
    let content = fs.readFileSync(filePath, 'utf8');
    
    // Remove all leftover broken SVG text fragments
    content = content.replace(/<text y=%27.*?<\/svg>">?/g, '');
    content = content.replace(/`n/g, '');
    content = content.replace(/<link rel="icon".*?>/g, '');
    content = content.replace(/<link rel="shortcut icon".*?>/g, '');
    
    // Normalize meta charset and viewport
    content = content.replace(/<meta charset="utf-8"\s*\/?>/i, '<meta charset="utf-8"/>\n  <link rel="icon" href="favicon.ico" type="image/x-icon"/>');
    
    fs.writeFileSync(filePath, content, 'utf8');
    console.log('Cleaned:', file);
  }
});
