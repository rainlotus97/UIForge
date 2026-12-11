#!/usr/bin/env node
const fs = require('node:fs');
const { Client } = require('./mcp.cjs');

(async () => {
  const [url, name, jsonFile] = process.argv.slice(2);
  if (!url || !name) throw new Error('Usage: node delivery/call.cjs <MCP URL> <tool> [arguments.json|-]');
  const args = jsonFile ? JSON.parse(fs.readFileSync(jsonFile === '-' ? 0 : jsonFile, 'utf8')) : {};
  const result = await new Client(url).call(name, args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
})().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
