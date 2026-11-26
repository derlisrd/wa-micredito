import crypto from "node:crypto";
import express from "express";
import dotenv from "dotenv";
import qrcode from "qrcode-terminal";
import { WhatsAppService } from "./services/whatsapp.js";
import { createNotifier, toChatId } from "./services/notifier.js";
import { RateLimiter } from "./services/rateLimit.js";

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const SEND_WAIT_MS = Number(process.env.SEND_WAIT_MS || 10_000);
const GROUP_CACHE_TTL_MS = Number(process.env.GROUP_CACHE_TTL_MS || 10 * 60_000);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 60_000);
const RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED !== "false";

// 1.34.8 espera a que WhatsApp Web registre el socket. El default de la
// librería (30 s) es corto en VPS lentos, así que lo subimos y nos aseguramos
// de que nuestro timeout externo sea mayor para dejar que el error real salga.
const AUTH_TIMEOUT_MS = Number(process.env.AUTH_TIMEOUT_MS || 90_000);
const INIT_TIMEOUT_MS = Math.max(
  Number(process.env.INIT_TIMEOUT_MS || 120_000),
  AUTH_TIMEOUT_MS + 30_000,
);

function parseUserAgent(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  if (raw === "false") return false;
  return raw;
}

function parseTrustProxy(value) {
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  if (/^\d+$/.test(String(value))) return Number(value);
  return value; // "loopback", "uniquelocal", etc.
}

const wa = new WhatsAppService({
  sessionPath: process.env.SESSION_PATH || "./session",
  watchdogIntervalMs: Number(process.env.WATCHDOG_INTERVAL_MS || 30_000),
  minReconnectDelayMs: Number(process.env.RECONNECT_MIN_DELAY_MS || 5_000),
  maxReconnectDelayMs: Number(process.env.RECONNECT_MAX_DELAY_MS || 60_000),
  maxReconnectAttempts: Number(process.env.MAX_RECONNECT_ATTEMPTS || 20),
  initTimeoutMs: INIT_TIMEOUT_MS,
  authTimeoutMs: AUTH_TIMEOUT_MS,
  userAgent: parseUserAgent(process.env.USER_AGENT),
  qrMaxAgeMs: Number(process.env.QR_MAX_AGE_MS || 10 * 60_000),
});

const notifier = createNotifier({ service: wa });

/* ------------------------------------------------------------------------- */
/* Eventos del cliente de WhatsApp                                            */
/* ------------------------------------------------------------------------- */

wa.on("log", (message, level) => notifier.log(message, level));

wa.on("qr", (qr) => {
  notifier.log("🔐 Escaneá este QR con WhatsApp:", "warn");
  qrcode.generate(qr, { small: true });
});

wa.on("ready", () => {
  void notifier.alert("WhatsApp reconectado y operativo", "info", "recovered");
  void notifier.flushWhatsApp();
});

wa.on("reconnecting", ({ attempt, delayMs, reason }) => {
  const delay = delayMs >= 1000 ? `${(delayMs / 1000).toFixed(0)} s` : `${delayMs} ms`;
  void notifier.alert(
    `WhatsApp no está disponible (${reason}). Reintento ${attempt} en ${delay}.`,
    "error",
    "connection",
  );
});

wa.on("alert", ({ message, level = "error", key = "general" }) => {
  void notifier.alert(message, level, key);
});

wa.on("exhausted", () => {
  void notifier.alert(
    "Se agotaron los intentos de reconexión de WhatsApp. Reiniciando el proceso para empezar de cero.",
    "error",
    "exhausted",
  );
  void shutdown("reconnect_exhausted", new Error("Sin conexión con WhatsApp"));
});

/* ------------------------------------------------------------------------- */
/* API HTTP                                                                   */
/* ------------------------------------------------------------------------- */

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY));
app.use(express.json({ limit: "1mb" }));

const generalLimiter = new RateLimiter({
  enabled: RATE_LIMIT_ENABLED,
  windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
  max: Number(process.env.RATE_LIMIT_MAX || 120),
  skip: (req) => req.path === "/health",
  message: "Demasiadas solicitudes. Esperá un momento y reintentá.",
});

const sendLimiter = new RateLimiter({
  enabled: RATE_LIMIT_ENABLED,
  windowMs: Number(process.env.RATE_LIMIT_SEND_WINDOW_MS || 60_000),
  max: Number(process.env.RATE_LIMIT_SEND_MAX || 30),
  message:
    "Límite de envíos alcanzado. Esperá antes de mandar más mensajes (protege tu número de WhatsApp).",
});

const restartLimiter = new RateLimiter({
  enabled: RATE_LIMIT_ENABLED,
  windowMs: 60_000,
  max: Number(process.env.RATE_LIMIT_RESTART_MAX || 5),
  message: "Demasiados reinicios solicitados. Esperá un minuto.",
});

const limiters = [generalLimiter, sendLimiter, restartLimiter];

app.use(generalLimiter.middleware);

function isValidApiKey(provided) {
  const expected = String(process.env.API_KEY ?? "");
  const value = String(provided ?? "");

  return (
    expected.length > 0 &&
    value.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected))
  );
}

const apiKeyMiddleware = (req, res, next) => {
  if (!isValidApiKey(req.headers["x-api-key"])) {
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  next();
};

/**
 * Para /qr aceptamos el header, Basic auth (usuario libre, password = API_KEY)
 * o ?key= porque el navegador no puede mandar headers al abrir la página.
 * El QR permite vincular un dispositivo: tratalo como secreto.
 */
function qrApiKey(req) {
  const headerKey = req.headers["x-api-key"];
  if (headerKey) return headerKey;

  const authorization = String(req.headers.authorization ?? "");
  if (authorization.startsWith("Basic ")) {
    const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator >= 0) return decoded.slice(separator + 1);
  }

  return typeof req.query.key === "string" ? req.query.key : "";
}

const qrAuthMiddleware = (req, res, next) => {
  if (!isValidApiKey(qrApiKey(req))) {
    res.setHeader("WWW-Authenticate", 'Basic realm="WhatsApp QR"');
    return res.status(401).json({ success: false, message: "Unauthorized" });
  }
  next();
};

/** Health-check simple para monitoreo externo (sin datos sensibles). */
app.get("/health", (req, res) => {
  const snapshot = wa.status();
  res.status(snapshot.isReady ? 200 : 503).json({
    status: snapshot.isReady ? "ok" : "degraded",
    whatsapp: snapshot.state,
    uptimeSeconds: Math.round(process.uptime()),
  });
});

/** Estado detallado del servicio (requiere API key). */
app.get("/status", apiKeyMiddleware, (req, res) => {
  res.json({ success: true, whatsapp: wa.status() });
});

function renderQrPage(qr, status) {
  const refreshSeconds = qr ? 5 : 3;
  let content;

  if (qr) {
    content = `<img src="${qr.dataUrl}" width="280" height="280" alt="QR de WhatsApp"
         style="image-rendering: pixelated; border-radius: 12px; background: #fff; padding: 12px;" />
       <p class="muted">Capturado hace ${qr.ageSeconds} s. Se actualiza cada ${refreshSeconds} s.</p>`;
  } else if (status?.isReady) {
    content = `<p>✅ WhatsApp ya está conectado. No hace falta vincular nada.</p>`;
  } else {
    content = `<p>Esperando a que WhatsApp Web genere el QR…</p>`;
  }

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${refreshSeconds}">
<title>Vincular WhatsApp</title>
<style>
  body { font-family: system-ui, sans-serif; background: #0b141a; color: #e9edef; display: flex; min-height: 100vh; margin: 0; align-items: center; justify-content: center; }
  main { text-align: center; padding: 24px; }
  img { display: block; margin: 16px auto; }
  .muted { color: #8696a0; font-size: 14px; }
  ol { text-align: left; max-width: 360px; margin: 16px auto; color: #d1d7db; }
</style>
</head>
<body>
<main>
  <h1>Vincular WhatsApp</h1>
  ${content}
  <ol>
    <li>Abrí WhatsApp en el teléfono.</li>
    <li>Dispositivos vinculados → Vincular un dispositivo.</li>
    <li>Escaneá este código.</li>
  </ol>
  <p class="muted">La página se refresca automáticamente. No compartas este código.</p>
</main>
</body>
</html>`;
}

/**
 * Página para escanear el QR cuando la librería no emite el evento `qr`
 * (WhatsApp Web redirige a /login/ desde nov-2026).
 */
app.get("/qr", qrAuthMiddleware, async (req, res) => {
  const qr = await wa.refreshQr();
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(renderQrPage(qr, wa.status()));
});

/** El QR como PNG, para scripts o para incrustar en otro lado. */
app.get("/qr.png", qrAuthMiddleware, async (req, res) => {
  const qr = await wa.refreshQr();

  if (!qr) {
    return res.status(404).json({
      success: false,
      message: "No hay QR disponible (WhatsApp conectado, apagado o todavía cargando).",
    });
  }

  const base64 = qr.dataUrl.split(",")[1] ?? "";
  res.setHeader("Cache-Control", "no-store");
  res.type("png").send(Buffer.from(base64, "base64"));
});

/** Fuerza un reinicio del cliente de WhatsApp (requiere API key). */
app.post("/restart", restartLimiter.middleware, apiKeyMiddleware, (req, res) => {
  void wa.restart("manual");
  res.json({ success: true, message: "Reinicio de WhatsApp solicitado" });
});

/** Envía un mensaje a un número. */
app.post("/send", sendLimiter.middleware, apiKeyMiddleware, async (req, res) => {
  const { number, text } = req.body ?? {};

  if (!number || !text) {
    return res.status(400).json({ success: false, message: "Faltan datos" });
  }

  const ready = await wa.waitUntilReady(SEND_WAIT_MS);
  if (!ready) {
    return res.status(503).json({
      success: false,
      message: "WhatsApp no está conectado en este momento, reintentá en unos segundos",
      state: wa.state,
    });
  }

  const chatId = toChatId(number);
  if (!chatId) {
    return res.status(400).json({ success: false, message: "Número inválido" });
  }

  try {
    await wa.sendMessage(chatId, text);
    res.json({ success: true, message: "Mensaje enviado" });
  } catch (err) {
    wa.handleSendError(err);
    res.status(500).json({ success: false, message: "Error al enviar mensaje" });
  }
});

const groupCache = new Map();

async function findGroupId(name) {
  const cached = groupCache.get(name);
  if (cached && Date.now() - cached.cachedAt < GROUP_CACHE_TTL_MS) {
    return cached.id;
  }

  const chats = await wa.getChats();
  const grupo = chats.find((chat) => chat.isGroup && chat.name === name);

  if (!grupo) {
    groupCache.delete(name);
    return null;
  }

  const id = grupo.id._serialized;
  groupCache.set(name, { id, cachedAt: Date.now() });
  return id;
}

/** Envía un mensaje a un grupo por nombre. */
app.post("/send/grupo-noti", sendLimiter.middleware, apiKeyMiddleware, async (req, res) => {
  const { text, name } = req.body ?? {};

  if (!text || !name) {
    return res
      .status(400)
      .json({ success: false, message: "Faltan los campos 'text' y 'name' en el body" });
  }

  const ready = await wa.waitUntilReady(SEND_WAIT_MS);
  if (!ready) {
    return res.status(503).json({
      success: false,
      message: "WhatsApp no está conectado en este momento, reintentá en unos segundos",
      state: wa.state,
    });
  }

  try {
    const groupId = await findGroupId(name);

    if (!groupId) {
      return res.status(404).json({
        success: false,
        message: `No se encontró ningún grupo llamado '${name}'`,
      });
    }

    await wa.sendMessage(groupId, text);

    res.json({
      success: true,
      message: `Mensaje enviado al grupo: ${name}`,
      groupId,
    });
  } catch (err) {
    groupCache.delete(name);
    wa.handleSendError(err);
    res.status(500).json({ success: false, message: "Error interno al enviar el mensaje" });
  }
});

app.use((req, res) => {
  res.status(404).json({ success: false, message: "Ruta no encontrada" });
});

/* ------------------------------------------------------------------------- */
/* Arranque y apagado                                                         */
/* ------------------------------------------------------------------------- */

let shuttingDown = false;

const server = app.listen(PORT, HOST);

server.requestTimeout = REQUEST_TIMEOUT_MS;
server.headersTimeout = Math.min(15_000, REQUEST_TIMEOUT_MS);
server.keepAliveTimeout = 5_000;

server.on("listening", () => {
  notifier.log(
    `Servidor API WhatsApp escuchando en http://${HOST}:${PORT}`,
    "info",
  );
});

server.on("error", (error) => {
  void shutdown("server_error", error);
});

async function shutdown(signal, error) {
  if (shuttingDown) return;
  shuttingDown = true;

  if (error) {
    await notifier.alert(
      `Servicio detenido por ${signal}: ${error.message}. ` +
        "Si corre bajo pm2/systemd se reiniciará automáticamente.",
      "error",
      `fatal_${signal}`,
    );
  } else {
    notifier.log(`Deteniendo servicio (${signal})…`, "warn");
  }

  await Promise.race([
    new Promise((resolve) => server.close(() => resolve())),
    new Promise((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      timer.unref?.();
    }),
  ]);

  await wa.stop();
  for (const limiter of limiters) limiter.close();
  process.exit(error ? 1 : 0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

process.on("uncaughtException", (error) => {
  if (shuttingDown) return;
  void shutdown("uncaughtException", error);
});

// whatsapp-web.js rechaza promesas internas al destruir el navegador
// ("Execution context was destroyed"). Eso no debe tumbar el proceso: el
// watchdog y la reconexión se encargan del cliente.
process.on("unhandledRejection", (reason) => {
  if (shuttingDown) return;
  const error = reason instanceof Error ? reason : new Error(String(reason));
  void notifier.alert(
    `Promesa rechazada sin manejar (el servicio sigue funcionando): ${error.message}`,
    "error",
    "unhandled_rejection",
  );
});

// Arranca la conexión sin bloquear el servidor HTTP.
void wa.start().catch((error) => {
  notifier.log(`Error inesperado al iniciar WhatsApp: ${error.message}`, "error");
  void wa.restart("start_failed");
});

export { app, wa, notifier };
