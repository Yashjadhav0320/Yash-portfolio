
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { spawn, exec } = require("child_process");

const PORT = Number(process.env.PORT) || 3000;
const OLLAMA_HOST = "127.0.0.1";
const OLLAMA_PORT = 11434;
const MODEL = "llama3.2";
const CLOUD_MODEL = process.env.OLLAMA_MODEL || "gemma4:31b";
const CLOUD_API_URL = "https://ollama.com/api";
const MAX_CHAT_BODY_SIZE = 64 * 1024;
const CLOUD_MODE = Boolean(process.env.OLLAMA_API_KEY);

const ROOT = __dirname;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon"
};

function sendJSON(res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data));
}

function applyApiCors(req, res) {
  const origin = req.headers.origin;
  const configuredOrigins = (process.env.PORTFOLIO_ORIGIN || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
  const allowedOrigins = [
    "https://yashjadhav0320.github.io",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    ...configuredOrigins
  ];

  if (origin && !allowedOrigins.includes(origin)) {
    return false;
  }

  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
  return true;
}

// Check Ollama availability
function checkOllama() {
  return new Promise(resolve => {
    const request = http.get(
      `http://${OLLAMA_HOST}:${OLLAMA_PORT}/`,
      response => {
        response.resume();
        resolve(response.statusCode < 500);
      }
    );

    request.setTimeout(2000, () => {
      request.destroy();
      resolve(false);
    });

    request.on("error", () => resolve(false));
  });
}

// Start Ollama automatically
async function startOllama() {
  if (await checkOllama()) {
    console.log("Ollama is already running.");
    return;
  }

  console.log("Starting Ollama...");

  const process = spawn("ollama", ["serve"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });

  process.unref();

  for (let i = 0; i < 40; i++) {
    await new Promise(resolve => setTimeout(resolve, 1000));

    if (await checkOllama()) {
      console.log("Ollama started successfully.");
      return;
    }
  }

  throw new Error(
    "Could not start Ollama. Check that Ollama is installed and available in PATH."
  );
}

// Proxy requests to Ollama
function proxyToOllama(req, res, apiPath) {
  const options = {
    hostname: OLLAMA_HOST,
    port: OLLAMA_PORT,
    path: apiPath,
    method: req.method,
    headers: {
      "Content-Type": "application/json"
    }
  };

  const proxy = http.request(options, response => {
    res.writeHead(response.statusCode, {
      "Content-Type":
        response.headers["content-type"] || "application/json"
    });

    response.pipe(res);
  });

  proxy.on("error", error => {
    console.error("Ollama proxy error:", error.message);

    if (!res.headersSent) {
      sendJSON(res, 502, {
        error: "Cannot connect to local Ollama."
      });
      return;
    }

    res.end();
  });

  req.pipe(proxy);
}

async function readJSONRequest(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;

    if (size > MAX_CHAT_BODY_SIZE) {
      const error = new Error("Chat request is too large.");
      error.statusCode = 413;
      throw error;
    }

    chunks.push(chunk);
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Invalid JSON request.");
    error.statusCode = 400;
    throw error;
  }
}

function validMessages(messages) {
  return Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 16 &&
    messages.every(message =>
      message &&
      ["system", "user", "assistant"].includes(message.role) &&
      typeof message.content === "string" &&
      message.content.length <= 8000
    );
}

async function proxyToOllamaCloud(req, res, apiPath) {
  const apiKey = process.env.OLLAMA_API_KEY;

  if (!apiKey) {
    sendJSON(res, 503, {
      error: "The online AI service is not configured yet."
    });
    return;
  }

  let body;

  if (req.method === "POST") {
    body = await readJSONRequest(req);

    if (!validMessages(body && body.messages)) {
      sendJSON(res, 400, {
        error: "Chat messages are missing or invalid."
      });
      return;
    }
  }

  const upstream = await fetch(CLOUD_API_URL + apiPath, {
    method: req.method,
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json"
    },
    body: req.method === "POST"
      ? JSON.stringify({
          model: CLOUD_MODEL,
          messages: body.messages,
          stream: true,
          options: {
            num_predict: 256
          }
        })
      : undefined
  });

  res.writeHead(upstream.status, {
    "Content-Type":
      upstream.headers.get("content-type") || "application/json",
    "Cache-Control": "no-store"
  });

  if (!upstream.body) {
    res.end();
    return;
  }

  for await (const chunk of Readable.fromWeb(upstream.body)) {
    if (!res.write(chunk)) {
      await new Promise(resolve => res.once("drain", resolve));
    }
  }

  res.end();
}

// Create portfolio server
const server = http.createServer((req, res) => {
  let pathname;

  try {
    pathname = new URL(req.url, "http://localhost").pathname;
  } catch {
    res.writeHead(400);
    res.end("Invalid URL");
    return;
  }

  if (pathname === "/api/tags" || pathname === "/api/chat") {
    if (!applyApiCors(req, res)) {
      sendJSON(res, 403, {
        error: "This origin is not allowed."
      });
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const methodAllowed =
      (pathname === "/api/tags" && req.method === "GET") ||
      (pathname === "/api/chat" && req.method === "POST");

    if (!methodAllowed) {
      sendJSON(res, 405, {
        error: "Method not allowed."
      });
      return;
    }

    if (CLOUD_MODE) {
      proxyToOllamaCloud(req, res, pathname).catch(error => {
        console.error("Ollama Cloud proxy error:", error.message);

        if (!res.headersSent) {
          sendJSON(res, error.statusCode || 502, {
            error: error.statusCode
              ? error.message
              : "Cannot connect to Ollama Cloud."
          });
        } else {
          res.end();
        }
      });
    } else {
      proxyToOllama(req, res, pathname);
    }
    return;
  }

  // Only allow GET for website files
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    res.end("Method not allowed");
    return;
  }

  let requestedPath;
  try {
    requestedPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    res.end("Invalid URL");
    return;
  }

  if (requestedPath === "/") {
    requestedPath = "/index.html";
  }

  const filePath = path.resolve(
    ROOT,
    "." + requestedPath
  );
  const relativePath = path.relative(ROOT, filePath);
  const firstSegment = relativePath.split(path.sep)[0];

  // Prevent access outside portfolio folder
  if (
    relativePath.startsWith("..") ||
    path.isAbsolute(relativePath)
  ) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const protectedFiles = [
    ".env",
    "server.js",
    "local-server.js",
    "package.json",
    "package-lock.json"
  ];
  const protectedFolders = [
    ".git",
    "api",
    "config",
    "node_modules",
    "routes"
  ];

  if (
    relativePath.split(path.sep).some(part => part.startsWith(".")) ||
    protectedFiles.includes(relativePath) ||
    protectedFolders.includes(firstSegment)
  ) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(404, {
        "Content-Type": "text/plain"
      });
      res.end("File not found");
      return;
    }

    res.writeHead(200, {
      "Content-Type":
        MIME_TYPES[path.extname(filePath).toLowerCase()] ||
        "application/octet-stream"
    });

    if (req.method === "HEAD") {
      res.end();
    } else {
      res.end(data);
    }
  });
});

// Start application
async function startApplication() {
  try {
    if (!CLOUD_MODE) {
      await startOllama();
    }

    server.listen(PORT, CLOUD_MODE ? "0.0.0.0" : "127.0.0.1", () => {
      console.log("--------------------------------");
      console.log("YASH PORTFOLIO IS READY");
      console.log(`Website: http://localhost:${PORT}`);
      console.log(
        CLOUD_MODE
          ? `AI Model: Ollama Cloud (${CLOUD_MODEL})`
          : `AI Model: ${MODEL}`
      );
      console.log("--------------------------------");

      // Open portfolio automatically on Windows
      if (process.platform === "win32" && !CLOUD_MODE) {
        exec(
          `start "" "http://localhost:${PORT}"`,
          error => {
            if (error) {
              console.log("Open the website manually in your browser.");
            }
          }
        );
      }
    });

    server.on("error", error => {
      console.error("Portfolio server error:", error.message);
    });

  } catch (error) {
    console.error("STARTUP ERROR:", error.message);
    process.exit(1);
  }
}

startApplication();
