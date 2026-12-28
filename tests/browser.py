"""Exercise the built userscript in two real Chromium tabs, entirely offline."""
import base64
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from time import monotonic

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BROKER = "wss://broker.emqx.io:8084/mqtt"
ORIGIN = "https://2gather.test/index.html"
WAIT_MS = 12_000
TARGET = 20


def packet(header, body):
    length = len(body)
    out = bytearray([header])
    while True:
        length, digit = divmod(length, 128)
        out.append(digit | (128 if length else 0))
        if not length:
            return bytes(out) + body


class Broker:
    """Only MQTT 3.1.1 CONNECT, SUBSCRIBE, QoS 0, PING and DISCONNECT."""

    def __init__(self):
        self.clients = {}
        self.published = 0

    def connect(self, ws):
        self.clients[ws] = set()
        pending = bytearray()

        def receive(data):
            # WebSocket chunks and MQTT packet boundaries need not coincide.
            pending.extend(data)
            while len(pending) >= 2:
                size = 0
                for pos in range(1, 5):
                    if pos >= len(pending):
                        return
                    digit = pending[pos]
                    size += (digit & 127) << (7 * (pos - 1))
                    if digit < 128:
                        break
                else:
                    raise ValueError("Invalid MQTT packet length")
                end = pos + 1 + size
                if end > len(pending):
                    return
                kind = pending[0] >> 4
                body = bytes(pending[pos + 1:end])
                del pending[:end]
                self.dispatch(ws, kind, body)

        ws.on_message(receive)
        ws.on_close(lambda *_: self.clients.pop(ws, None))

    def dispatch(self, ws, kind, body):
        if kind == 1:
            ws.send(b"\x20\x02\x00\x00")
        elif kind == 8:
            i, count = 2, 0
            while i < len(body):
                length = int.from_bytes(body[i:i + 2], "big")
                i += 2
                self.clients[ws].add(body[i:i + length])
                i += length + 1
                count += 1
            ws.send(packet(0x90, body[:2] + bytes(count)))
        elif kind == 3:
            length = int.from_bytes(body[:2], "big")
            topic = body[2:2 + length]
            self.published += 1
            for peer, topics in list(self.clients.items()):
                if topic in topics:
                    peer.send(packet(0x30, body))
        elif kind == 12:
            ws.send(b"\xd0\x00")
        elif kind == 14:
            self.clients.pop(ws, None)


def make_clip():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "clip.webm"
        subprocess.run([
            "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
            "color=c=blue:s=160x90:r=5", "-t", "60", "-c:v", "libvpx",
            "-pix_fmt", "yuv420p", "-g", "5", str(path),
        ], check=True)
        return base64.b64encode(path.read_bytes()).decode("ascii")


# Use a complete, locally owned Blob. A route returning HTTP 200 for every
# byte range can allow metadata to load but still prevent a nonzero seek.
LOAD = """encoded => {
    const v = document.querySelector('video');
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    v.src = URL.createObjectURL(new Blob([bytes], {type: 'video/webm'}));
    v.load();
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(opts) {
        return attach.call(this, {...opts, mode:'open'});
    };
}"""
SEEKABLE = """target => {
    const v = document.querySelector('video');
    if (v.error || v.readyState < 2 || !Number.isFinite(v.duration)) return false;
    for (let i=0; i<v.seekable.length; i++) {
        if (v.seekable.start(i) <= target && v.seekable.end(i) >= target) return true;
    }
    return false;
}"""
AT_TARGET = """target => {
    const v = document.querySelector('video');
    return v.paused && !v.seeking && v.readyState >= 2 && !v.error &&
           Math.abs(v.currentTime - target) < 0.5;
}"""
DIAGNOSTIC = """() => {
    const v = document.querySelector('video');
    const ranges = r => Array.from({length:r.length}, (_,i) => [r.start(i),r.end(i)]);
    const root = Array.from(document.querySelectorAll('div')).map(x=>x.shadowRoot)
        .find(x=>x?.getElementById('status'));
    const text = id => root?.getElementById(id)?.textContent;
    return {role:text('status'), metrics:text('metrics'), notice:text('notice'),
        media:text('media'), time:v?.currentTime, duration:v?.duration, paused:v?.paused,
        seeking:v?.seeking, ready:v?.readyState, error:v?.error?.message,
        seekable:v && ranges(v.seekable), buffered:v && ranges(v.buffered)};
}"""


def run(context, clip):
    script = (ROOT / "dist/2gather.user.js").read_text(encoding="utf-8")
    broker = Broker()
    errors = []
    pages = {}
    context.set_default_timeout(WAIT_MS)
    context.route_web_socket(BROKER, broker.connect)
    markup = '<!doctype html><video controls muted playsinline preload="auto" width="320"></video>'
    context.route("**/*", lambda route: route.fulfill(content_type="text/html", body=markup)
                  if route.request.url == ORIGIN else route.abort())

    def make(name):
        page = pages[name] = context.new_page()
        page.on("pageerror", lambda exc: errors.append(f"{name}: {exc}"))
        page.goto(ORIGIN, wait_until="domcontentloaded")
        page.evaluate(LOAD, clip)
        page.wait_for_function(SEEKABLE, arg=TARGET, polling=100)
        page.evaluate(script)
        page.get_by_role("button", name="2gather", exact=True).click()
        page.locator("#lang").select_option("en")
        page.locator("#name").fill(name)
        return page

    try:
        stage = "Alice media and host election"
        a = make("Alice")
        a.locator("#new").click()
        code = a.locator("#code").input_value()
        a.locator("#join").click()
        expect(a.locator("#status")).to_contain_text("Host", timeout=WAIT_MS)

        stage = "Bob media and first host state"
        b = make("Bob")
        b.locator("#code").fill(code)
        b.locator("#join").click()
        expect(b.locator("#members")).to_contain_text("Alice ★", timeout=WAIT_MS)
        expect(b.locator("#status")).to_contain_text("Member")
        expect(a.locator("#status")).to_contain_text("Host")
        # A member label alone is visible before the first playback packet.
        expect(b.locator("#metrics")).to_contain_text(re.compile(r"Drift: -?\d+ ms"), timeout=WAIT_MS)
        print("PASS: cross-tab join and stable host", flush=True)

        stage = "host seek"
        assert b.evaluate("document.querySelector('video').currentTime") < 0.5
        started = monotonic()
        a.evaluate("t => { document.querySelector('video').currentTime = t; }", TARGET)
        a.wait_for_function(AT_TARGET, arg=TARGET, polling=50)
        stage = "member seek"
        # Only the host is driven. The member must get there via the actual bundle.
        b.wait_for_function(AT_TARGET, arg=TARGET, polling=50)
        host = a.evaluate(DIAGNOSTIC)
        guest = b.evaluate(DIAGNOSTIC)
        assert abs(host["time"] - TARGET) < 0.5 and abs(guest["time"] - TARGET) < 0.5
        assert abs(host["time"] - guest["time"]) < 0.5
        print(f"PASS: seek at {host['time']:.3f}/{guest['time']:.3f}s "
              f"after {monotonic() - started:.3f}s", flush=True)

        stage = "play and pause"
        a.evaluate("document.querySelector('video').play()")
        b.wait_for_function("""t => {
            const v = document.querySelector('video');
            return !v.paused && !v.seeking && v.currentTime > t + 0.2;
        }""", arg=TARGET, polling=50)
        a.evaluate("document.querySelector('video').pause()")
        paused_at = a.evaluate("document.querySelector('video').currentTime")
        b.wait_for_function(AT_TARGET, arg=paused_at, polling=50)
        print("PASS: play/pause synchronization", flush=True)

        stage = "host transfer"
        b.locator("#request").click()
        a.locator("#yes").click()
        expect(b.locator("#status")).to_contain_text("Host", timeout=WAIT_MS)
        expect(a.locator("#status")).to_contain_text("Member", timeout=WAIT_MS)
        print("PASS: approved host transfer", flush=True)
        stage = "departure and re-election"
        b.locator("#leave").click()
        # A disconnected MQTT peer expires after 12 s plus one heartbeat.
        expect(a.locator("#status")).to_contain_text("Host", timeout=22_000)
        assert not errors, errors
        print("PASS: host departure and re-election", flush=True)
    except Exception:
        print(f"FAIL: {stage}, MQTT publishes={broker.published}, page errors={errors}", flush=True)
        for name, page in pages.items():
            try:
                print(name, json.dumps(page.evaluate(DIAGNOSTIC), ensure_ascii=False), flush=True)
            except Exception as error:
                print(name, "diagnostics unavailable", type(error).__name__, flush=True)
        raise


def main():
    clip = make_clip()
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=os.environ.get("CHROMIUM_PATH") or None,
            args=["--autoplay-policy=no-user-gesture-required"])
        try:
            run(browser.new_context(service_workers="block"), clip)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
