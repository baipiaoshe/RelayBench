const enc = new TextEncoder();
const dec = new TextDecoder();

function hasLineBreak(value) {
  return /[\r\n]/.test(String(value ?? ""));
}

function toBase64(input) {
  const bytes = typeof input === "string" ? enc.encode(input) : input;
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function wrapBase64(b64) {
  const lines = [];
  for (let i = 0; i < b64.length; i += 76) lines.push(b64.slice(i, i + 76));
  return lines.join("\r\n");
}

function encodeHeaderWord(str) {
  const s = String(str ?? "");
  if (!/[^\x20-\x7e]/.test(s)) return s;
  return `=?UTF-8?B?${toBase64(s)}?=`;
}

export function extractAddress(raw) {
  const value = String(raw ?? "").trim();
  if (!value || hasLineBreak(value)) throw new Error("邮件地址格式无效");
  const angle = value.match(/<([^<>]+)>/);
  const addr = (angle ? angle[1] : value).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(addr)) {
    throw new Error("邮件地址格式无效");
  }
  return addr;
}

function formatFromHeader(raw, addr) {
  const value = String(raw ?? "").trim();
  const angle = value.match(/^(.*)<([^<>]+)>$/);
  if (!angle) return `<${addr}>`;
  const display = angle[1].trim().replace(/^"(.*)"$/, "$1");
  if (!display) return `<${addr}>`;
  return `${encodeHeaderWord(display)} <${addr}>`;
}

export function resolveMailFrom(env) {
  return String(env?.SMTP_FROM || env?.FROM || env?.SMTP_USER || "").trim();
}

export function hasSmtpConfig(env) {
  return Boolean(
    env?.SMTP_HOST && String(env.SMTP_HOST).trim() && resolveMailFrom(env),
  );
}

function parseBool(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  return fallback;
}

export function parseSmtpConfig(env) {
  const host = String(env?.SMTP_HOST || "").trim();
  if (!host || hasLineBreak(host)) throw new Error("SMTP_HOST 未配置或无效");
  const secureHint = parseBool(env?.SMTP_SECURE, null);
  const rawPort = env?.SMTP_PORT != null && env.SMTP_PORT !== ""
    ? Number.parseInt(String(env.SMTP_PORT), 10)
    : secureHint === false
      ? 587
      : 465;
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error("SMTP_PORT 无效");
  }
  const secure = secureHint === null ? rawPort === 465 : secureHint;
  const starttlsRaw = String(env?.SMTP_STARTTLS ?? "auto").trim().toLowerCase();
  const starttls = ["true", "1", "yes", "required"].includes(starttlsRaw)
    ? "required"
    : ["false", "0", "no", "off"].includes(starttlsRaw)
      ? "off"
      : "auto";
  const user = env?.SMTP_USER != null ? String(env.SMTP_USER) : "";
  const pass = env?.SMTP_PASS != null ? String(env.SMTP_PASS) : "";
  if (hasLineBreak(user) || hasLineBreak(pass)) {
    throw new Error("SMTP 凭据包含非法换行符");
  }
  const fromRaw = resolveMailFrom(env);
  const fromAddr = extractAddress(fromRaw);
  const rejectUnauthorized = parseBool(env?.SMTP_REJECT_UNAUTHORIZED, true);
  const timeoutMs = Math.max(
    1000,
    Math.min(60000, Number.parseInt(String(env?.SMTP_TIMEOUT_MS || "15000"), 10) || 15000),
  );
  const ehloRaw = String(env?.SMTP_EHLO_HOST || "").trim();
  const domainPart = fromAddr.split("@")[1] || "relaybench.local";
  const ehloHost = /^[A-Za-z0-9.-]+$/.test(ehloRaw)
    ? ehloRaw
    : /^[A-Za-z0-9.-]+$/.test(domainPart)
      ? domainPart
      : "relaybench.local";

  return {
    host,
    port: rawPort,
    secure,
    starttls,
    user,
    pass,
    fromRaw,
    fromAddr,
    ehloHost,
    rejectUnauthorized,
    timeoutMs,
  };
}

export function buildMimeMessage({ fromRaw, fromAddr, toAddr, subject, text, ehloHost }) {
  if (hasLineBreak(subject)) throw new Error("邮件主题包含非法换行符");
  const msgId = `<${crypto.randomUUID()}@${ehloHost}>`;
  const headers = [
    `From: ${formatFromHeader(fromRaw, fromAddr)}`,
    `To: <${toAddr}>`,
    `Subject: ${encodeHeaderWord(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${msgId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
  ];
  const body = wrapBase64(toBase64(String(text ?? "")));
  return `${headers.join("\r\n")}\r\n\r\n${body}`;
}

function dotStuff(payload) {
  return payload.replace(/\r?\n/g, "\r\n").replace(/(^|\r\n)\./g, "$1..");
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`SMTP 超时：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function openCloudflareSmtpSocket({ host, port, secure, timeoutMs }) {
  const { connect } = await import("cloudflare:sockets");
  let socket = connect(
    { hostname: host, port },
    { secureTransport: secure ? "on" : "starttls" },
  );
  let reader = socket.readable.getReader();
  let writer = socket.writable.getWriter();
  let buf = "";

  const resetStreams = (nextSocket) => {
    socket = nextSocket;
    reader = socket.readable.getReader();
    writer = socket.writable.getWriter();
    buf = "";
  };

  return {
    async readLine() {
      while (true) {
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          return line;
        }
        const { value, done } = await withTimeout(reader.read(), timeoutMs, "读取响应");
        if (done) throw new Error("SMTP 连接意外断开");
        buf += dec.decode(value, { stream: true });
      }
    },
    async write(str) {
      await withTimeout(writer.write(enc.encode(str)), timeoutMs, "发送指令");
    },
    async startTls() {
      reader.releaseLock();
      writer.releaseLock();
      resetStreams(socket.startTls());
    },
    async close() {
      try {
        reader.releaseLock();
      } catch {}
      try {
        writer.releaseLock();
      } catch {}
      try {
        await socket.close();
      } catch {}
    },
  };
}

async function readReply(conn) {
  const lines = [];
  let code = 0;
  while (true) {
    const line = await conn.readLine();
    const m = line.match(/^(\d{3})([ -])(.*)$/);
    if (!m) throw new Error(`SMTP 响应格式异常: ${line.slice(0, 120)}`);
    code = Number(m[1]);
    lines.push(m[3]);
    if (m[2] === " ") return { code, lines, text: lines.join("\n") };
    if (lines.length > 100) throw new Error("SMTP 多行响应过长");
  }
}

async function sendCmd(conn, cmd, expectedCodes, label) {
  await conn.write(`${cmd}\r\n`);
  const reply = await readReply(conn);
  if (!expectedCodes.includes(reply.code)) {
    throw new Error(`SMTP ${label} 失败 (${reply.code}): ${reply.lines.at(-1) || ""}`);
  }
  return reply;
}

function parseCapabilities(lines) {
  let hasStartTls = false;
  const authMechs = new Set();
  for (const raw of lines.slice(1)) {
    const upper = raw.trim().toUpperCase();
    if (upper === "STARTTLS") hasStartTls = true;
    if (upper.startsWith("AUTH ") || upper.startsWith("AUTH=")) {
      for (const mech of upper.slice(5).trim().split(/\s+/)) {
        if (mech) authMechs.add(mech);
      }
    }
  }
  return { hasStartTls, authMechs };
}

export async function sendSmtpMail(env, { to, subject, text }, customConnect = null) {
  const cfg = parseSmtpConfig(env);
  const toAddr = extractAddress(to);
  const mime = buildMimeMessage({
    fromRaw: cfg.fromRaw,
    fromAddr: cfg.fromAddr,
    toAddr,
    subject,
    text,
    ehloHost: cfg.ehloHost,
  });

  const connector = customConnect || env?.smtpConnect || openCloudflareSmtpSocket;
  const conn = await withTimeout(
    connector({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      rejectUnauthorized: cfg.rejectUnauthorized,
      timeoutMs: cfg.timeoutMs,
    }),
    cfg.timeoutMs,
    `连接 ${cfg.host}:${cfg.port}`,
  );

  try {
    const greeting = await readReply(conn);
    if (greeting.code !== 220) {
      throw new Error(`SMTP 握手失败 (${greeting.code}): ${greeting.lines.at(-1) || ""}`);
    }

    let ehlo = await sendCmd(conn, `EHLO ${cfg.ehloHost}`, [250], "EHLO");
    let caps = parseCapabilities(ehlo.lines);

    if (!cfg.secure && cfg.starttls !== "off") {
      if (caps.hasStartTls) {
        await sendCmd(conn, "STARTTLS", [220], "STARTTLS");
        await withTimeout(conn.startTls(), cfg.timeoutMs, "STARTTLS 升级");
        ehlo = await sendCmd(conn, `EHLO ${cfg.ehloHost}`, [250], "EHLO(TLS)");
        caps = parseCapabilities(ehlo.lines);
      } else if (cfg.starttls === "required") {
        throw new Error("SMTP 服务器不支持 STARTTLS");
      }
    }

    if (cfg.user || cfg.pass) {
      const tryPlain = caps.authMechs.has("PLAIN") || !caps.authMechs.has("LOGIN");
      let authed = false;
      if (tryPlain) {
        const token = toBase64(`\0${cfg.user}\0${cfg.pass}`);
        await conn.write(`AUTH PLAIN ${token}\r\n`);
        const reply = await readReply(conn);
        if (reply.code === 235) {
          authed = true;
        } else if (reply.code !== 504 || !caps.authMechs.has("LOGIN")) {
          throw new Error(`SMTP 认证失败 (${reply.code}): ${reply.lines.at(-1) || ""}`);
        }
      }
      if (!authed) {
        await sendCmd(conn, "AUTH LOGIN", [334], "AUTH LOGIN");
        await sendCmd(conn, toBase64(cfg.user), [334], "AUTH 用户名");
        await sendCmd(conn, toBase64(cfg.pass), [235], "AUTH 密码");
      }
    }

    await sendCmd(conn, `MAIL FROM:<${cfg.fromAddr}>`, [250], "MAIL FROM");
    await sendCmd(conn, `RCPT TO:<${toAddr}>`, [250, 251], "RCPT TO");
    await sendCmd(conn, "DATA", [354], "DATA");
    await conn.write(`${dotStuff(mime)}\r\n.\r\n`);
    const dataReply = await readReply(conn);
    if (dataReply.code !== 250) {
      throw new Error(`SMTP 邮件投递失败 (${dataReply.code}): ${dataReply.lines.at(-1) || ""}`);
    }
    try {
      await sendCmd(conn, "QUIT", [221, 250], "QUIT");
    } catch {}
    return { ok: true, from: cfg.fromAddr, to: toAddr };
  } finally {
    await conn.close();
  }
}
