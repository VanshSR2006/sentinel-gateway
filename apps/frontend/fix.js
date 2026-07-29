const fs = require('fs');
const path = require('path');

const dir = 'c:\\API_GATEWAY_PROJECT\\apps\\frontend';
const files = fs.readdirSync(dir).filter(f => f.endsWith('.html'));

files.forEach(file => {
  const filePath = path.join(dir, file);
  let content = fs.readFileSync(filePath, 'utf8');

  // 1. Fix Icon Flash (replace display=swap with display=block for Material Symbols)
  content = content.replace(/family=Material\+Symbols\+Outlined([^"']*)display=swap/g, 'family=Material+Symbols+Outlined$1display=block');

  // Add the CSS to hide material symbols until fonts loaded, if not already there
  if (!content.includes('.fonts-loaded .material-symbols-outlined')) {
    const styleToAdd = `\n<style>\n  .material-symbols-outlined { opacity: 0; }\n  .fonts-loaded .material-symbols-outlined { opacity: 1; transition: opacity 0.2s ease; }\n</style>\n`;
    content = content.replace('</head>', styleToAdd + '</head>');
  }

  // Add the JS to add .fonts-loaded to documentElement, if not already there
  if (!content.includes('document.documentElement.classList.add(\'fonts-loaded\')')) {
    const scriptToAdd = `\n<script>\n  document.fonts.ready.then(() => document.documentElement.classList.add('fonts-loaded'));\n</script>\n`;
    content = content.replace('</head>', scriptToAdd + '</head>');
  }

  // 2. Fix Index.html specifically
  if (file === 'index.html') {
    // Replace the old doodle-field HTML
    content = content.replace(/<div class="doodle-field" aria-hidden="true">[\s\S]*?<\/div>/, '');
    
    // Replace old doodle-field CSS
    content = content.replace(/\.doodle-field \{[\s\S]*?\}/, '');
    content = content.replace(/\.doodle-field \.material-symbols-outlined \{[\s\S]*?\}/, '');
    content = content.replace(/@keyframes doodle-drift \{[\s\S]*?\}/, '');
    content = content.replace(/@media \(prefers-reduced-motion: reduce\) \{ \.doodle-field, \.gateway-flow \.flow-dot \{ animation: none; \} \}/, '@media (prefers-reduced-motion: reduce) { .gateway-flow .flow-dot { animation: none; } }');
    
    // Fix Input text contrast: set actual text color to #111318 using inline style to guarantee it overrides any browser/tailwind defaults
    content = content.replace(/id="loginEmail"(.*?class=".*?)"/g, 'id="loginEmail"$1 text-[#111318]" style="color: #111318;"');
    content = content.replace(/id="loginPassword"(.*?class=".*?)"/g, 'id="loginPassword"$1 text-[#111318]" style="color: #111318;"');
    content = content.replace(/id="signupEmail"(.*?class=".*?)"/g, 'id="signupEmail"$1 text-[#111318]" style="color: #111318;"');
    content = content.replace(/id="signupPassword"(.*?class=".*?)"/g, 'id="signupPassword"$1 text-[#111318]" style="color: #111318;"');
    
    // Ensure .input-field css is updated
    content = content.replace(/color:\s*#111318\s*!important;/g, 'color: #111318 !important;');

    // Add new doodle background generator
    const doodleCSS = `
  .doodle-bg { position: fixed; top: -50%; left: -50%; right: -50%; bottom: -50%; display: flex; flex-wrap: wrap; align-content: flex-start; justify-content: center; gap: 4rem; opacity: 0.06; color: #23283B; pointer-events: none; z-index: 0; animation: bg-drift 120s linear infinite; }
  .doodle-bg span { font-size: 28px; }
  @keyframes bg-drift { 0% { transform: translate(0, 0); } 100% { transform: translate(-10%, -10%); } }
  @media (prefers-reduced-motion: reduce) { .doodle-bg { animation: none; } }`;
    
    content = content.replace('</style>', doodleCSS + '\n</style>');

    const doodleJS = `
<script>
  const doodle = document.createElement('div');
  doodle.className = 'doodle-bg';
  doodle.setAttribute('aria-hidden', 'true');
  const icons = ['vpn_key','hub','shield','dns','lock','terminal','monitoring','schedule','task_alt','api','database','lan','encrypted','router','query_stats','network_check','key','security','storage','account_tree','verified_user','data_object','lock_clock','polyline','cloud_done','timer','check_circle'];
  let html = '';
  // Predictable pseudorandom for stable grid
  let seed = 1;
  function random() { var x = Math.sin(seed++) * 10000; return x - Math.floor(x); }
  for(let i=0; i<600; i++) {
    const icon = icons[Math.floor(random() * icons.length)];
    html += '<span class="material-symbols-outlined">' + icon + '</span>';
  }
  doodle.innerHTML = html;
  document.body.prepend(doodle);
</script>`;
    
    content = content.replace('</body>', doodleJS + '\n</body>');
  }

  fs.writeFileSync(filePath, content, 'utf8');
});

console.log('Done modifying HTML files.');
