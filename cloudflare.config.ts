import { defineConfig, bindings } from "cf/config";
export default defineConfig({
  worker: {
    name: "relaybench",
    compatibilityDate: "2026-06-01",
    entrypoint: "./worker.js",
    domains: ["ai.baipiaoshe.xyz"],
    observability: { logs: { enabled: true } },
    env: {
      DB: bindings.d1({
        name: "relaybench",
        id: "08445b16-8d4a-4f0e-8f16-771e1932b9fe",
      }),
      ADMIN_TOKEN: bindings.secret(),
      CODE_SECRET: bindings.secret(),
      UPLOAD_PUBLIC_KEY: bindings.secret(),
      SMTP_PASS: bindings.secret(),
      LOCAL_PUBLIC_ORIGIN: bindings.text("https://ai.baipiaoshe.xyz"),
      SMTP_HOST: bindings.text("smtp.sg.aliyun.com"),
      SMTP_PORT: bindings.text("465"),
      SMTP_SECURE: bindings.text("true"),
      SMTP_STARTTLS: bindings.text("auto"),
      SMTP_USER: bindings.text("office@baipiaoshe.xyz"),
      SMTP_FROM: bindings.text("office@baipiaoshe.xyz"),
      SMTP_REJECT_UNAUTHORIZED: bindings.text("true"),
      SMTP_TIMEOUT_MS: bindings.text("15000"),
      USER_DAILY_SUBMIT_LIMIT: bindings.text("3"),
      IP_DAILY_SUBMIT_LIMIT: bindings.text("6"),
    },
  },
});
