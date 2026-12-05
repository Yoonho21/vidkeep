// 디버그용: 페이지를 열어 재생시킨 뒤, 페이지(및 같은 출처 iframe)가 받은 매니페스트를
// 같은 문맥에서 다시 받아 test/debug/ 에 저장한다. 사용: node test/dump-manifest.mjs <URL> [URL 패턴]
import { Builder } from "selenium-webdriver";
import firefox from "selenium-webdriver/firefox.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [url, pattern = "m3u8|mpd|playback|manifest"] = process.argv.slice(2);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "test", "debug");
fs.mkdirSync(out, { recursive: true });

const o = new firefox.Options();
o.setBinary("C:/Program Files/Mozilla Firefox/firefox.exe");
o.addArguments("-headless", "-no-remote", "-new-instance");
o.setPreference("media.autoplay.default", 0);
const d = await new Builder().forBrowser("firefox").setFirefoxOptions(o).build();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  await d.get(url);
  await sleep(4000);
  const script = `
    const done = arguments[arguments.length - 1];
    const re = new RegExp(arguments[0], "i");
    const sels = ['.pzp-pc__poster-button', '.pzp-poster', '.se-video .se-placeholder', '.u_rmc_play', '[class*="btn_play" i]', 'button[aria-label*="재생"]'];
    const docs = [];
    const visit = (doc, depth) => { docs.push(doc); if (depth < 3) doc.querySelectorAll('iframe').forEach((f) => { try { if (f.contentDocument) visit(f.contentDocument, depth + 1); } catch {} }); };
    visit(document, 0);
    for (const doc of docs) { for (const s of sels) doc.querySelectorAll(s).forEach((e) => { try { e.click(); } catch {} }); doc.querySelectorAll('video').forEach((v) => { v.muted = true; v.play().catch(() => {}); }); }
    setTimeout(async () => {
      const res = [];
      for (const doc of docs) {
        const win = doc.defaultView;
        for (const e of win.performance.getEntriesByType("resource")) {
          if (!re.test(e.name)) continue;
          try {
            const r = await win.fetch(e.name, { credentials: "include", headers: { Accept: "application/dash+xml" } });
            res.push({ url: e.name, status: r.status, type: r.headers.get("content-type"), body: (await r.text()).slice(0, 400000) });
          } catch (err) { res.push({ url: e.name, error: String(err) }); }
        }
      }
      done(res);
    }, 6000);`;
  const res = await d.executeAsyncScript(script, pattern);
  res.forEach((r, i) => {
    const f = path.join(out, `manifest-${i}.txt`);
    fs.writeFileSync(f, `URL: ${r.url}\nSTATUS: ${r.status} ${r.type}\n\n${r.body ?? r.error}`);
    console.log(i, r.status, r.type, r.url.slice(0, 140), (r.body ?? "").length);
  });
} finally {
  await d.quit();
}
