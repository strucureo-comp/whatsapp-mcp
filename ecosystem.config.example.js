const path = require("path");

module.exports = {
  apps: [
    {
      name: "whatsapp-bridge",
      cwd: path.join(__dirname, "whatsapp-bridge"),
      script: "./whatsapp-bridge-bin",
      env: {
        BRIDGE_PORT: "8085"
      }
    },
    {
      name: "whatsapp-mcp-portal",
      cwd: path.join(__dirname, "whatsapp-mcp-server"),
      script: path.join(__dirname, "whatsapp-mcp-server/.venv/bin/python"),
      args: "portal.py",
      env: {
        PORTAL_PORT: "8088",
        WHATSAPP_API_BASE_URL: "http://127.0.0.1:8085/api",
        APPROVAL_BASE_URL: "http://127.0.0.1:8089"
      }
    },
    {
      name: "whatsapp-approval-listener",
      cwd: path.join(__dirname, "approval-listener"),
      script: "server.js",
      env: {
        APPROVAL_PORT: "8089",
        BRIDGE_URL: "http://127.0.0.1:8085",
        WATCH_SENDER: "<YOUR_WHATSAPP_NUMBER_WITH_COUNTRY_CODE>"
      }
    },
    {
      name: "whatsapp-mcp-tunnel",
      script: "cloudflared",
      args: "tunnel --no-autoupdate --protocol http2 --config /path/to/whatsapp-mcp-config.yml run whatsapp-mcp-tunnel"
    }
  ]
};
