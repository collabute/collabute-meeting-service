/**
 * Turns a fresh boat sandbox into a Collabute cloud browser. Proven in the M6
 * spike (see the desktop repo's voice-agent design doc):
 * - Chrome keeps its profile in /data/chrome-profile (kept by snapshots and
 *   forks) with DevTools on 127.0.0.1:9222.
 * - A small Node proxy on :9333 checks the per-sandbox secret in
 *   /home/user/.collabute-cdp-secret and rewrites Host to localhost (Chrome refuses
 *   any other Host). Only it is exposed, behind boat's token-gated URL.
 * - Both are enabled systemd services, so every copy starts them by itself.
 *   Chrome restarts only on a crash: a clean close (CDP Browser.close, which is
 *   what writes cookies to disk) must stay closed while the VM is saved.
 */
export const VM_IMAGE_VERSION = 1;

export const VM_SETUP_SCRIPT = `#!/bin/bash
# Prepares a boat sandbox as a Collabute agent browser: Chrome on a persistent
# profile with DevTools on localhost, fronted by a secret-checking proxy. Both
# run as systemd services, so every fork starts them by itself.
set -euo pipefail
sudo mkdir -p /opt/collabute /data/chrome-profile
sudo chown -R user:user /opt/collabute /data
cat > /opt/collabute/cdp-proxy.mjs <<'JS'
// Fronts Chrome's DevTools port: checks the per-sandbox secret (read from a
// file on each request, so a fork can be given a new one), and rewrites Host
// to localhost, which Chrome requires.
import http from "node:http";
import net from "node:net";
import { readFileSync } from "node:fs";
const TARGET = 9222;
const secret = () => { try { return readFileSync("/home/user/.collabute-cdp-secret", "utf8").trim(); } catch { return ""; } };
const ok = (url) => { const s = secret(); return s.length >= 32 && new URL(url, "http://x").searchParams.get("cdp_secret") === s; };
const strip = (url) => { const u = new URL(url, "http://x"); u.searchParams.delete("cdp_secret"); u.searchParams.delete("_token"); return u.pathname + u.search; };
const server = http.createServer((req, res) => {
  if (!ok(req.url)) { res.writeHead(403).end("forbidden"); return; }
  const up = http.request({ host: "127.0.0.1", port: TARGET, path: strip(req.url), method: req.method, headers: { ...req.headers, host: \`localhost:\${TARGET}\` } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => res.writeHead(502).end("chrome not ready"));
  req.pipe(up);
});
server.on("upgrade", (req, socket, head) => {
  if (!ok(req.url)) { socket.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n"); return; }
  const up = net.connect(TARGET, "127.0.0.1", () => {
    const headers = Object.entries({ ...req.headers, host: \`localhost:\${TARGET}\` }).map(([k, v]) => \`\${k}: \${v}\`).join("\\r\\n");
    up.write(\`\${req.method} \${strip(req.url)} HTTP/1.1\\r\\n\${headers}\\r\\n\\r\\n\`);
    if (head.length) up.write(head);
    up.pipe(socket); socket.pipe(up);
  });
  up.on("error", () => socket.destroy()); socket.on("error", () => up.destroy());
});
server.listen(9333, "0.0.0.0");
JS
sudo tee /etc/systemd/system/collabute-chrome.service >/dev/null <<'UNIT'
[Unit]
Description=Collabute agent Chrome
After=network-online.target

[Service]
User=user
Environment=DISPLAY=:0
Environment=HOME=/home/user
# A fork carries the lock of the machine it was copied from; Chrome would
# refuse the profile as "in use by another computer".
ExecStartPre=/bin/sh -c 'rm -f /data/chrome-profile/Singleton*'
ExecStart=/usr/bin/google-chrome --user-data-dir=/data/chrome-profile --remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --no-first-run --no-default-browser-check --disable-session-crashed-bubble --hide-crash-restore-bubble --start-maximized about:blank
Restart=on-failure
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
sudo tee /etc/systemd/system/collabute-cdp.service >/dev/null <<'UNIT'
[Unit]
Description=Collabute DevTools proxy
After=network-online.target

[Service]
User=user
ExecStart=/usr/bin/node /opt/collabute/cdp-proxy.mjs
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now collabute-cdp.service
sudo systemctl enable --now collabute-chrome.service
echo setup-done
`;

export const CDP_PROXY_PORT = 9333;
export const CDP_SECRET_PATH = '/home/user/.collabute-cdp-secret';

/** Exits 0 once Chrome answers on its DevTools port. */
export const CHROME_READY_CHECK =
  'for i in $(seq 1 30); do curl -sf localhost:9222/json/version >/dev/null && exit 0; sleep 1; done; exit 1';

/** Exits 0 once no Chrome process is left (after a clean close). */
export const CHROME_CLOSED_CHECK =
  'for i in $(seq 1 30); do pgrep -x chrome >/dev/null || exit 0; sleep 1; done; exit 1';
