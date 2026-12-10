@echo off
cd /d "%~dp0"
echo Starting UI Forge Workbench & MCP Server on http://127.0.0.1:4173 ...
echo MCP SSE Endpoint: http://127.0.0.1:4173/sse
node scripts/serve.js
pause
