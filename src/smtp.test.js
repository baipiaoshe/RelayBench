import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendSmtpMail, hasSmtpConfig, parseSmtpConfig } from "./smtp.js";
import { openNodeSmtpSocket } from "../node-smtp.js";
import { database } from "../db.js";
import { api } from "./api.js";

function createMockSmtpServer({
  authMode = "PLAIN LOGIN",
  expectedUser = "bot@example.com",
  expectedPass = "s3cr3t-pass",
  allowStartTls = false,
  tlsOptions = null,
  implicitTls = false,
  rejectRcpt = false,
} = {}) {
  const received = [];
  const commands = [];

  const handleSocket = (rawSocket) => {
    let socket = rawSocket;
    let buf = "";
    let state = "CMD";
    let loginUser = "";
    let currentMail = { from: "", to: [], rawData: "" };

    const send = (line) => socket.write(`${line}\r\n`);
    send("220 mock.smtp.local ESMTP Ready");

    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        if (state === "DATA") {
          const endIdx = buf.indexOf("\r\n.\r\n");
          if (endIdx === -1) return;
          currentMail.rawData = buf.slice(0, endIdx).replace(/\r\n\.\./g, "\r\n.");
          buf = buf.slice(endIdx + 5);
          received.push(currentMail);
          currentMail = { from: "", to: [], rawData: "" };
          state = "CMD";
          send("250 2.0.0 OK queued");
          continue;
        }
        const idx = buf.indexOf("\n");
        if (idx === -1) return;
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        commands.push(line);

        if (state === "LOGIN_USER") {
          loginUser = Buffer.from(line, "base64").toString("utf8");
          state = "LOGIN_PASS";
          send("334 UGFzc3dvcmQ6");
          continue;
        }
        if (state === "LOGIN_PASS") {
          const pass = Buffer.from(line, "base64").toString("utf8");
          state = "CMD";
          if (loginUser === expectedUser && pass === expectedPass) {
            send("235 2.7.0 Authentication successful");
          } else {
            send("535 5.7.8 Authentication credentials invalid");
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ")) {
          send("250-mock.smtp.local Hello");
          send("250-SIZE 10485760");
          if (allowStartTls && !(socket instanceof tls.TLSSocket)) {
            send("250-STARTTLS");
          }
          if (authMode) send(`250-AUTH ${authMode}`);
          send("250 8BITMIME");
        } else if (upper === "STARTTLS" && allowStartTls && tlsOptions) {
          socket.off("data", onData);
          send("220 2.0.0 Ready to start TLS");
          const upgraded = new tls.TLSSocket(socket, {
            isServer: true,
            key: tlsOptions.key,
            cert: tlsOptions.cert,
          });
          socket = upgraded;
          socket.on("data", onData);
          socket.on("error", () => {});
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const decoded = Buffer.from(line.slice(11).trim(), "base64").toString("utf8");
          const parts = decoded.split("\0");
          if (parts[1] === expectedUser && parts[2] === expectedPass) {
            send("235 2.7.0 Authentication successful");
          } else {
            send("535 5.7.8 Authentication credentials invalid");
          }
        } else if (upper === "AUTH LOGIN") {
          state = "LOGIN_USER";
          send("334 VXNlcm5hbWU6");
        } else if (upper.startsWith("MAIL FROM:")) {
          currentMail.from = line.slice(10).trim();
          send("250 2.1.0 OK");
        } else if (upper.startsWith("RCPT TO:")) {
          if (rejectRcpt) {
            send("550 5.1.1 User unknown");
          } else {
            currentMail.to.push(line.slice(8).trim());
            send("250 2.1.5 OK");
          }
        } else if (upper === "DATA") {
          state = "DATA";
          send("354 Start mail input; end with <CRLF>.<CRLF>");
        } else if (upper === "QUIT") {
          send("221 2.0.0 Bye");
          socket.end();
        } else {
          send("500 Unrecognized command");
        }
      }
    };
    socket.on("data", onData);
    socket.on("error", () => {});
  };

  const server = implicitTls
    ? tls.createServer(tlsOptions, handleSocket)
    : net.createServer(handleSocket);

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        port,
        received,
        commands,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function generateSelfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), "rb-smtp-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(keyPath, "utf8");
  const cert = readFileSync(certPath, "utf8");
  rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

test("SMTP 支持 AUTH PLAIN、中文 MIME 编码与 API /code 全链路注册", async () => {
  const srv = await createMockSmtpServer({ authMode: "PLAIN LOGIN" });
  try {
    const env = {
      DB: database(),
      ADMIN_TOKEN: "demo",
      CODE_SECRET: "secret-smtp-test",
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(srv.port),
      SMTP_SECURE: "false",
      SMTP_USER: "bot@example.com",
      SMTP_PASS: "s3cr3t-pass",
      SMTP_FROM: "RelayBench 评测站 <noreply@example.com>",
      smtpConnect: openNodeSmtpSocket,
    };
    assert.equal(hasSmtpConfig(env), true);

    const res = await api(
      new Request("http://localhost/code", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "alice@example.org" }),
      }),
      env,
    );
    assert.equal(res.status, 200);
    assert.equal(srv.received.length, 1);

    const mail = srv.received[0];
    assert.equal(mail.from, "<noreply@example.com>");
    assert.deepEqual(mail.to, ["<alice@example.org>"]);
    assert.match(mail.rawData, /Subject: =\?UTF-8\?B\?/);
    assert.match(mail.rawData, /From: =\?UTF-8\?B\?.*<noreply@example\.com>/);

    // Decode Base64 MIME body and extract 6-digit verification code
    const [, bodyB64] = mail.rawData.split("\r\n\r\n");
    const bodyText = Buffer.from(bodyB64.replace(/\r?\n/g, ""), "base64").toString("utf8");
    const m = bodyText.match(/验证码 (\d{6})/);
    assert.ok(m, `unexpected body: ${bodyText}`);

    // Register user with the exact SMTP-delivered code
    const reg = await api(
      new Request("http://localhost/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "alice@example.org",
          username: "爱丽丝",
          password: "password123",
          code: m[1],
        }),
      }),
      env,
    );
    assert.equal(reg.status, 200);
    const regData = await reg.json();
    assert.equal(regData.user.email, "alice@example.org");
  } finally {
    await srv.close();
  }
});

test("SMTP 支持 AUTH LOGIN 回退、严格校验错误且不泄露密码，阻断头注入", async () => {
  const srv = await createMockSmtpServer({ authMode: "LOGIN" });
  try {
    const baseEnv = {
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: String(srv.port),
      SMTP_SECURE: "false",
      SMTP_USER: "bot@example.com",
      SMTP_PASS: "s3cr3t-pass",
      SMTP_FROM: "bot@example.com",
      smtpConnect: openNodeSmtpSocket,
    };

    const ok = await sendSmtpMail(baseEnv, {
      to: "bob@example.org",
      subject: "登录测试",
      text: ".leading dot line\n第二行测试",
    });
    assert.equal(ok.ok, true);
    assert.ok(srv.commands.includes("AUTH LOGIN"));
    assert.equal(srv.received.length, 1);

    // Wrong password -> 535, error must NOT leak password
    await assert.rejects(
      () =>
        sendSmtpMail(
          { ...baseEnv, SMTP_PASS: "top-secret-wrong-pw" },
          { to: "bob@example.org", subject: "fail", text: "fail" },
        ),
      (err) => {
        assert.match(err.message, /535/);
        assert.ok(!err.message.includes("top-secret-wrong-pw"));
        return true;
      },
    );

    // Required STARTTLS fails when server does not advertise STARTTLS
    await assert.rejects(
      () =>
        sendSmtpMail(
          { ...baseEnv, SMTP_STARTTLS: "true" },
          { to: "bob@example.org", subject: "tls", text: "tls" },
        ),
      /STARTTLS/,
    );

    // CRLF header injection rejected before network I/O
    await assert.rejects(
      () =>
        sendSmtpMail(baseEnv, {
          to: "bob@example.org\r\nBcc: evil@example.org",
          subject: "ok",
          text: "ok",
        }),
      /邮件地址格式无效/,
    );
    await assert.rejects(
      () =>
        sendSmtpMail(baseEnv, {
          to: "bob@example.org",
          subject: "ok\r\nBcc: evil@example.org",
          text: "ok",
        }),
      /换行符/,
    );
  } finally {
    await srv.close();
  }
});

test("SMTP 支持 STARTTLS 加密升级（587 风格）与隐式 TLS（465 风格）", async () => {
  const tlsOptions = generateSelfSignedCert();

  // 1) STARTTLS upgrade
  const startTlsSrv = await createMockSmtpServer({
    allowStartTls: true,
    tlsOptions,
  });
  try {
    const res = await sendSmtpMail(
      {
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(startTlsSrv.port),
        SMTP_SECURE: "false",
        SMTP_STARTTLS: "true",
        SMTP_USER: "bot@example.com",
        SMTP_PASS: "s3cr3t-pass",
        SMTP_FROM: "bot@example.com",
        SMTP_REJECT_UNAUTHORIZED: "false",
        smtpConnect: openNodeSmtpSocket,
      },
      { to: "tls@example.org", subject: "STARTTLS", text: "encrypted via STARTTLS" },
    );
    assert.equal(res.ok, true);
    assert.ok(startTlsSrv.commands.includes("STARTTLS"));
    assert.equal(startTlsSrv.received.length, 1);
  } finally {
    await startTlsSrv.close();
  }

  // 2) Implicit TLS (SMTPS / 465)
  const smtpsSrv = await createMockSmtpServer({
    implicitTls: true,
    tlsOptions,
  });
  try {
    const res = await sendSmtpMail(
      {
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(smtpsSrv.port),
        SMTP_SECURE: "true",
        SMTP_USER: "bot@example.com",
        SMTP_PASS: "s3cr3t-pass",
        SMTP_FROM: "bot@example.com",
        SMTP_REJECT_UNAUTHORIZED: "false",
        smtpConnect: openNodeSmtpSocket,
      },
      { to: "smtps@example.org", subject: "SMTPS", text: "encrypted via implicit TLS" },
    );
    assert.equal(res.ok, true);
    assert.equal(smtpsSrv.received.length, 1);
  } finally {
    await smtpsSrv.close();
  }

  // Config auto-defaults: port 465 -> secure=true, port 587 -> secure=false
  assert.equal(
    parseSmtpConfig({ SMTP_HOST: "smtp.example.com", SMTP_USER: "a@example.com" }).port,
    465,
  );
  assert.equal(
    parseSmtpConfig({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "a@example.com" })
      .secure,
    false,
  );
});
