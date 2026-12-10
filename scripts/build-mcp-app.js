const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

async function buildMcpApp() {
  const root = path.resolve(__dirname, '..');
  const entry = path.join(root, 'packages', 'mcp-app', 'app.ts');
  const templatePath = path.join(root, 'packages', 'mcp-app', 'template.html');
  const outDir = path.join(root, 'packages', 'mcp-server', 'dist');
  const outHtml = path.join(outDir, 'ui-forge-app.html');

  const res = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: 'esm',
    platform: 'browser',
    write: false
  });

  const js = res.outputFiles[0].text;
  const tpl = fs.readFileSync(templatePath, 'utf8');
  const finalHtml = tpl.replace('/*__BUNDLE__*/', () => js);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outHtml, finalHtml, 'utf8');
  console.log(`Built MCP App single-file HTML: ${outHtml} (${Buffer.byteLength(finalHtml, 'utf8')} bytes)`);
}

if (require.main === module) {
  buildMcpApp().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { buildMcpApp };
