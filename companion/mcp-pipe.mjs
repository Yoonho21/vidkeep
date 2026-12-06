// AI(MCP) 연결 통로. 확장 설정에서 "AI 에이전트 연결 허용"을 켜면 MCP 서버(mcp.mjs)가 붙을 수 있는 로컬 통로(named pipe)를 연다.
// 통로로 들어온 요청은 토큰을 확인한 뒤 send({ev:"mcp"})로 확장 프로그램에 넘기고, 확장의 mcpReply로 답한다.
// 프로토콜(통로): 한 줄에 JSON 하나. 첫 줄 {auth: 토큰} → {ok:true, browser} / 이후 {id, op, args} → {id, ok, result|error}
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MCP_TOKEN_FILE, STORE_DIR, ensureDir, mcpPipeName } from "./lib.mjs";

/**
 * send: 확장 프로그램에 이벤트를 보내는 함수, log: 기록, version: 컴패니언 버전.
 * 돌려주는 것: enable({on, browser}), reply({rid, ok, result, error}), stop()
 */
export function createMcpPipe({ send, log, version }) {
  // 확장 설정에서 "AI 에이전트 연결 허용"을 켜면, MCP 서버(mcp.mjs)가 붙을 수 있는 로컬 통로(named pipe)를 연다.
  // 통로로 들어온 요청은 토큰을 확인한 뒤 확장 프로그램에 {ev:"mcp"} 이벤트로 넘기고, 확장의 mcpReply로 답한다.
  // 프로토콜(통로): 한 줄에 JSON 하나. 첫 줄 {auth: 토큰} → {ok:true, browser} / 이후 {id, op, args} → {id, ok, result|error}
  const mcp = { on: false, server: undefined, browser: undefined, error: undefined, retry: undefined, clients: new Set(), pending: new Map(), seq: 1 };

  function mcpToken() {
    try {
      const t = fs.readFileSync(MCP_TOKEN_FILE, "utf8").trim();
      if (t.length >= 32) return t;
    } catch {}
    ensureDir(STORE_DIR);
    const t = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(MCP_TOKEN_FILE, t);
    return t;
  }

  function mcpStatus() {
    return { on: mcp.on, listening: !!mcp.server?.listening, pipe: mcpPipeName(), error: mcp.error, script: path.join(path.dirname(fileURLToPath(import.meta.url)), "mcp.mjs") };
  }

  function mcpEnable({ on, browser }) {
    mcp.browser = browser;
    if (on && !mcp.on) {
      mcp.on = true;
      mcpListen();
    } else if (!on && mcp.on) {
      mcpStop();
    }
    return mcpStatus();
  }

  function mcpListen() {
    clearTimeout(mcp.retry);
    if (!mcp.on || mcp.server) return;
    const token = mcpToken();
    const server = net.createServer((sock) => mcpClient(sock, token));
    server.on("error", (e) => {
      mcp.server = undefined;
      // 다른 브라우저의 컴패니언이 이미 통로를 열었으면 잠시 뒤 다시 시도한다 (그쪽이 닫히면 이어받음)
      mcp.error = e.code === "EADDRINUSE" ? "다른 브라우저의 VidKeep이 AI 에이전트 연결을 쓰고 있습니다." : String(e.message || e);
      log("mcp listen error", e.code || "", String(e.message || e));
      if (mcp.on) mcp.retry = setTimeout(mcpListen, 5000);
    });
    server.listen(mcpPipeName(), () => {
      mcp.error = undefined;
      log("mcp listening", mcpPipeName());
    });
    mcp.server = server;
  }

  function mcpStop() {
    mcp.on = false;
    clearTimeout(mcp.retry);
    for (const c of mcp.clients) c.destroy();
    mcp.clients.clear();
    for (const [, w] of mcp.pending) w.reply({ ok: false, error: "AI 에이전트 연결이 꺼졌습니다." });
    mcp.pending.clear();
    try {
      mcp.server?.close();
    } catch {}
    mcp.server = undefined;
  }

  function mcpClient(sock, token) {
    let authed = false;
    let buf = "";
    mcp.clients.add(sock);
    sock.setEncoding("utf8");
    const write = (o) => {
      try {
        sock.write(JSON.stringify(o) + "\n");
      } catch {}
    };
    sock.on("data", (d) => {
      buf += d;
      if (buf.length > 1_000_000) return sock.destroy();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          const ok = typeof m.auth === "string" && m.auth.length === token.length && crypto.timingSafeEqual(Buffer.from(m.auth), Buffer.from(token));
          if (!ok) {
            write({ ok: false, error: "토큰이 맞지 않습니다." });
            return sock.destroy();
          }
          authed = true;
          write({ ok: true, browser: mcp.browser, companion: version });
          continue;
        }
        if (m.id == null || typeof m.op !== "string") continue;
        // 확장 프로그램에 넘기고 답을 기다린다
        const rid = mcp.seq++;
        const timer = setTimeout(() => {
          mcp.pending.delete(rid);
          write({ id: m.id, ok: false, error: "브라우저 확장이 응답하지 않습니다." });
        }, 60_000);
        mcp.pending.set(rid, {
          reply: (r) => {
            clearTimeout(timer);
            write({ id: m.id, ...r });
          },
        });
        send({ ev: "mcp", rid, op: m.op, args: m.args ?? {} });
      }
    });
    sock.on("close", () => mcp.clients.delete(sock));
    sock.on("error", () => mcp.clients.delete(sock));
  }

  function mcpReply({ rid, ok, result, error }) {
    const w = mcp.pending.get(rid);
    if (!w) return false;
    mcp.pending.delete(rid);
    w.reply(ok ? { ok: true, result } : { ok: false, error: String(error || "오류") });
    return true;
  }

  return { enable: mcpEnable, reply: mcpReply, stop: mcpStop };
}
