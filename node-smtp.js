import net from "node:net";
import tls from "node:tls";

function attachLineReader(socket, timeoutMs) {
  let buf = "";
  let closed = false;
  let failure = null;
  const lines = [];
  const waiters = [];

  const wakeAll = () => {
    while (waiters.length) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      if (lines.length) w.resolve(lines.shift());
      else w.reject(failure || new Error("SMTP 连接已关闭"));
    }
  };

  const onData = (chunk) => {
    buf += chunk.toString("utf8");
    while (true) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (waiters.length) {
        const w = waiters.shift();
        clearTimeout(w.timer);
        w.resolve(line);
      } else {
        lines.push(line);
      }
    }
  };

  const onError = (err) => {
    failure = err;
    closed = true;
    wakeAll();
  };

  const onClose = () => {
    closed = true;
    wakeAll();
  };

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onClose);

  return {
    detach() {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    },
    readLine() {
      if (lines.length) return Promise.resolve(lines.shift());
      if (failure) return Promise.reject(failure);
      if (closed) return Promise.reject(new Error("SMTP 连接意外断开"));
      return new Promise((resolve, reject) => {
        const w = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const idx = waiters.indexOf(w);
            if (idx !== -1) waiters.splice(idx, 1);
            reject(new Error("SMTP 读取响应超时"));
          }, timeoutMs),
        };
        waiters.push(w);
      });
    },
  };
}

export async function openNodeSmtpSocket({
  host,
  port,
  secure,
  rejectUnauthorized = true,
  timeoutMs = 15000,
}) {
  let socket = await new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try {
          sock?.destroy();
        } catch {}
        reject(err);
      } else {
        resolve(sock);
      }
    };
    const servername = net.isIP(host) ? undefined : host;
    const sock = secure
      ? tls.connect({ host, port, servername, rejectUnauthorized }, () =>
          done(null, sock),
        )
      : net.connect({ host, port }, () => done(null, sock));
    const timer = setTimeout(
      () => done(new Error(`连接 SMTP 服务器 ${host}:${port} 超时`), sock),
      timeoutMs,
    );
    sock.once("error", (err) => done(err, sock));
  });

  let reader = attachLineReader(socket, timeoutMs);

  return {
    readLine() {
      return reader.readLine();
    },
    write(str) {
      return new Promise((resolve, reject) => {
        socket.write(str, "utf8", (err) => (err ? reject(err) : resolve()));
      });
    },
    async startTls() {
      reader.detach();
      socket = await new Promise((resolve, reject) => {
        let settled = false;
        const done = (err, sock) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve(sock);
        };
        const servername = net.isIP(host) ? undefined : host;
        const upgraded = tls.connect(
          { socket, servername, rejectUnauthorized },
          () => done(null, upgraded),
        );
        const timer = setTimeout(
          () => done(new Error("SMTP STARTTLS 握手超时")),
          timeoutMs,
        );
        upgraded.once("error", (err) => done(err));
      });
      reader = attachLineReader(socket, timeoutMs);
    },
    async close() {
      try {
        reader.detach();
      } catch {}
      try {
        socket.destroy();
      } catch {}
    },
  };
}
