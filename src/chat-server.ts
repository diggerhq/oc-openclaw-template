/**
 * Chat proxy server.
 *
 * Serves a chat UI per employee and proxies messages to their OpenClaw sandbox
 * using the OpenComputer SDK. The gateway URL and token never leave the server.
 *
 * Usage:
 *   npx tsx src/chat-server.ts [--port 3000]
 *
 * Chat UI:  http://localhost:3000/<employee-id>
 * API:      POST http://localhost:3000/api/chat/<employee-id>  { messages: [...] }
 */

import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { Sandbox } from "@opencomputer/sdk";
import {
  OC_API_URL,
  OC_API_KEY,
  GATEWAY_PORT,
  parseArgs,
  requireEnv,
} from "./config.js";
import { getEntry, loadRegistry } from "./registry.js";

const args = parseArgs(process.argv.slice(2));
const PORT = parseInt(args.port ?? "3000", 10);
const apiKey = OC_API_KEY || requireEnv("OPENCOMPUTER_API_KEY");

const CHAT_HTML = readFileSync(
  new URL("./chat-ui/index.html", import.meta.url),
  "utf-8",
);

// Cache sandbox connections to avoid reconnecting on every message
const sandboxCache = new Map<string, { sandbox: Sandbox; ts: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

async function getSandbox(sandboxId: string): Promise<Sandbox> {
  const cached = sandboxCache.get(sandboxId);
  if (cached && Date.now() - cached.ts < CACHE_TTL) {
    return cached.sandbox;
  }
  const sandbox = await Sandbox.connect(sandboxId, {
    apiKey,
    apiUrl: OC_API_URL,
  });
  sandboxCache.set(sandboxId, { sandbox, ts: Date.now() });
  return sandbox;
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(data));
}

async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  employeeId: string,
) {
  const entry = getEntry(employeeId);
  if (!entry) return json(res, 404, { error: "Employee not found" });
  if (entry.status !== "running") {
    return json(res, 503, { error: `Sandbox is ${entry.status}` });
  }

  // Read request body
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString());

  const messages = body.messages ?? [];
  if (!messages.length) return json(res, 400, { error: "No messages" });

  let sandbox: Sandbox;
  try {
    sandbox = await getSandbox(entry.sandboxId);
  } catch (err: any) {
    sandboxCache.delete(entry.sandboxId);
    return json(res, 502, { error: `Cannot connect to sandbox: ${err.message}` });
  }

  // Read the gateway token from inside the sandbox
  const tokenResult = await sandbox.exec.run(
    "cat /home/sandbox/.openclaw/openclaw.json",
    { timeout: 5 },
  );
  let token = "";
  try {
    const config = JSON.parse(tokenResult.stdout);
    token = config.gateway?.auth?.token ?? "";
  } catch {
    return json(res, 502, { error: "Cannot read gateway config" });
  }

  // Build the curl command to hit the gateway from inside the sandbox
  const payload = JSON.stringify({
    model: body.model ?? "openclaw/default",
    stream: true,
    messages,
  });

  // Write payload via exec so files are owned by sandbox user
  const ts = Date.now();
  const payloadFile = `/tmp/chat-${ts}.json`;
  const scriptFile = `/tmp/chat-run-${ts}.sh`;

  // Base64-encode payload to avoid any shell escaping issues
  const b64 = Buffer.from(payload).toString("base64");
  await sandbox.exec.run(
    `echo '${b64}' | base64 -d > ${payloadFile}`,
    { timeout: 5 },
  );

  const script = [
    "#!/bin/bash",
    `curl -sN \\`,
    `  -H "Authorization: Bearer ${token}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d @${payloadFile} \\`,
    `  http://127.0.0.1:${GATEWAY_PORT}/v1/chat/completions`,
    `rm -f ${payloadFile} ${scriptFile}`,
  ].join("\n");
  const scriptB64 = Buffer.from(script).toString("base64");
  await sandbox.exec.run(
    `echo '${scriptB64}' | base64 -d > ${scriptFile}`,
    { timeout: 5 },
  );

  // Stream SSE back to client
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  try {
    const result = await sandbox.exec.run(`bash ${scriptFile}`, {
      timeout: 120,
    });

    if (result.stdout) {
      res.write(result.stdout);
    }
    if (result.exitCode !== 0 && result.stderr) {
      res.write(
        `data: ${JSON.stringify({ error: result.stderr.slice(0, 500) })}\n\n`,
      );
    }
  } catch (err: any) {
    res.write(
      `data: ${JSON.stringify({ error: err.message })}\n\n`,
    );
  } finally {
    res.end();
  }
}

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  // POST /api/chat/:employeeId
  if (req.method === "POST" && path.startsWith("/api/chat/")) {
    const employeeId = path.split("/")[3];
    if (!employeeId) return json(res, 400, { error: "Missing employee ID" });
    return handleChat(req, res, employeeId);
  }

  // GET /:employeeId — serve chat UI
  const match = path.match(/^\/([a-zA-Z0-9_-]+)\/?$/);
  if (req.method === "GET" && match && !match[1].includes(".")) {
    const employeeId = match[1];
    if (employeeId === "api" || employeeId === "favicon.ico") {
      res.writeHead(404);
      return res.end();
    }
    const entry = getEntry(employeeId);
    if (!entry) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end(`Employee "${employeeId}" not found`);
    }
    const html = CHAT_HTML.replace(/__EMPLOYEE_ID__/g, employeeId);
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(html);
  }

  // GET / — landing page
  if (path === "/") {
    const registry = loadRegistry();
    const links = registry.claws
      .filter((c) => c.status === "running")
      .map(
        (c) =>
          `<li><a href="/${c.employeeId}">${c.employeeId}</a></li>`,
      )
      .join("");
    res.writeHead(200, { "Content-Type": "text/html" });
    return res.end(`<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>OpenClaw Chat</title>
<style>body{font-family:system-ui;max-width:480px;margin:60px auto;padding:0 20px}
h1{font-size:22px;margin-bottom:20px}ul{list-style:none;padding:0}li{margin:12px 0}
a{color:#3d6b5e;font-weight:500;font-size:17px;text-decoration:none}
a:hover{text-decoration:underline}</style></head>
<body><h1>OpenClaw Agents</h1>
${links ? `<ul>${links}</ul>` : "<p>No agents running.</p>"}
</body></html>`);
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`\nChat server running at http://localhost:${PORT}`);
  const registry = loadRegistry();
  const running = registry.claws.filter((c) => c.status === "running");
  if (running.length) {
    console.log("\nAvailable agents:");
    for (const c of running) {
      console.log(`  http://localhost:${PORT}/${c.employeeId}`);
    }
  }
  console.log("");
});
