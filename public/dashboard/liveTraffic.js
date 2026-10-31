/**
 * Live traffic — a hub-and-spoke animation of requests leaving the gateway.
 *
 * The Usage tab polls /api/usage/live for a ring of recent request events and
 * hands them here; this file owns only the drawing. The gateway sits at the
 * centre, each provider it talks to is a node on a ring, and a request is a
 * particle that flies from the hub to its provider's node and (once the request
 * settles) a fainter one that flies back. A request that is still open leaves a
 * pulse dwelling at its node, so "in flight" reads as "still glowing out there".
 *
 * Everything is drawn on a single <canvas>, redrawn each animation frame, so it
 * scales with the container and stays crisp through devicePixelRatio. Colours
 * are read from the page's CSS variables at draw time, so the view follows the
 * theme without a JS colour table.
 *
 * Kept out of app.js so the animation loop and the polling logic there do not
 * tangle: app.js decides *when* to poll, this decides *what it looks like*.
 */
(function () {
  "use strict";

  const TAU = Math.PI * 2;

  /** Deterministic hash → [0,1), so a provider always lands on the same bearing. */
  function hash01(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 100000) / 100000;
  }

  function cssVar(name, fallback) {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  }

  const live = {
    canvas: null,
    ctx: null,
    dpr: 1,
    w: 0,
    h: 0,
    cx: 0,
    cy: 0,
    radius: 0,
    running: false,
    raf: 0,
    lastFrame: 0,
    /** provider label → { angle, x, y, glow } stable node placement. */
    nodes: new Map(),
    /** Active particles: { from, to, t, speed, kind, color, size }. */
    particles: [],
    /** Settled ripples at nodes: { x, y, born, color }. */
    ripples: [],
    /** Providers seen but not yet placed, so we can spread them evenly. */
    order: [],
    /** Running in-flight counter, drawn in the badge by the caller. */
    inFlight: 0,
  };

  function readPalette() {
    return {
      hub: cssVar("--accent", "#6366f1"),
      ok: cssVar("--ok", "#22c55e"),
      err: cssVar("--err", "#ef4444"),
      warn: cssVar("--warn", "#f59e0b"),
      // Node dots and their labels need to read clearly against the card, so
      // they use the normal text colour and a bright inner dot rather than the
      // faint grey the earlier version washed out with.
      node: cssVar("--text", "#e5e7eb"),
      nodeDot: cssVar("--text-dim", "#9ca3af"),
      label: cssVar("--text-dim", "#9ca3af"),
      line: cssVar("--border-strong", "#333a4d"),
    };
  }

  /** Lay out (or re-fetch) the node for a provider. */
  function ensureNode(provider) {
    let node = live.nodes.get(provider);
    if (node) return node;
    const idx = live.order.length;
    live.order.push(provider);
    // Even base spacing around the ring, nudged by a stable per-name jitter so
    // nodes do not sit mechanically on a circle; radius varies a little too.
    const jitter = hash01(provider);
    const baseAngle = (idx / Math.max(8, live.order.length)) * TAU;
    node = {
      angle: baseAngle * 0.4 + jitter * TAU, // spread while staying unique
      radiusFactor: 0.72 + hash01(provider + "r") * 0.22,
      glow: 0,
      label: provider,
    };
    live.nodes.set(provider, node);
    return node;
  }

  /** Recompute screen positions from the current canvas size. */
  function layoutNodes() {
    live.radius = Math.min(live.w, live.h) * 0.42;
    for (const node of live.nodes.values()) {
      const r = live.radius * node.radiusFactor;
      node.x = live.cx + Math.cos(node.angle) * r;
      node.y = live.cy + Math.sin(node.angle) * r * 0.82; // slight ellipse
    }
  }

  function resize() {
    if (!live.canvas) return;
    const rect = live.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    live.dpr = dpr;
    live.w = Math.max(1, Math.floor(rect.width));
    live.h = Math.max(1, Math.floor(rect.height));
    live.canvas.width = Math.floor(live.w * dpr);
    live.canvas.height = Math.floor(live.h * dpr);
    live.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    live.cx = live.w / 2;
    live.cy = live.h / 2;
    layoutNodes();
  }

  /**
   * Re-size only if the canvas's on-screen box changed since the last pass.
   *
   * A safety net for browsers where the resize signal never arrives — an old
   * mobile webview with no ResizeObserver, or a layout that settles only after
   * the tab becomes visible. Polling calls this each tick, so a canvas that
   * mounted at zero width (a hidden tab) grows to fit once it is on screen
   * instead of staying a blank 1px sliver forever. The rect read is cheap and
   * only triggers the real work when the size actually differs.
   */
  function resizeIfNeeded() {
    if (!live.canvas) return;
    const rect = live.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    if (w !== live.w || h !== live.h) resize();
  }

  /** Push a batch of events from the server into the animation. */
  function ingest(events, snapshot) {
    for (const ev of events || []) {
      const node = ensureNode(ev.provider || "unknown");
      layoutNodes();
      if (ev.inFlight) {
        // An open request: a pulse leaves the hub and dwells at the node.
        spawn(node, ev, { kind: "out", speed: 0.0035 + Math.random() * 0.0012 });
        node.glow = Math.min(1, node.glow + 0.5);
      } else {
        // A settled request: a completed round trip, colour by outcome.
        spawn(node, ev, { kind: "done", speed: 0.005 });
        node.glow = Math.min(1, node.glow + 0.35);
        live.ripples.push({
          x: node.x,
          y: node.y,
          born: performance.now(),
          ok: ev.status >= 200 && ev.status < 300,
        });
      }
    }
    if (snapshot && typeof snapshot.inFlight === "number") live.inFlight = snapshot.inFlight;
  }

  function spawn(node, ev, opts) {
    const palette = readPalette();
    const ok = ev.status >= 200 && ev.status < 300;
    const color = ev.inFlight ? palette.hub : ok ? palette.ok : ev.status ? palette.err : palette.warn;
    // Outbound: hub → node. Return (for "done"): node → hub, spawned when the
    // outbound lands, so the two legs read as one round trip.
    live.particles.push({
      fromX: live.cx,
      fromY: live.cy,
      toX: node.x,
      toY: node.y,
      t: 0,
      speed: opts.speed,
      color,
      size: opts.kind === "done" ? 3.1 : 2.6,
      kind: opts.kind,
      returnLeg: opts.kind === "done",
    });
  }

  function drawFrame(now) {
    // If the canvas we bound to has been detached (the tab body re-rendered), the
    // loop would paint into an orphan and the visible stage would go blank. Rebind
    // to the live element instead of giving up.
    if (live.canvas && !live.canvas.isConnected) {
      const fresh = document.getElementById("liveTrafficCanvas");
      if (fresh && fresh !== live.canvas) {
        live.canvas = fresh;
        live.ctx = fresh.getContext("2d");
        resize();
      }
    }
    const ctx = live.ctx;
    if (!ctx) return;
    const palette = readPalette();
    // Self-heal the backing store if the canvas box changed since mount (e.g. a
    // phone that mounted at zero width, or a browser with no ResizeObserver).
    resizeIfNeeded();
    ctx.clearRect(0, 0, live.w, live.h);

    const dt = live.lastFrame ? Math.min(64, now - live.lastFrame) : 16;
    live.lastFrame = now;
    const decay = Math.exp(-dt / 600); // node glow relaxes over ~0.6s

    // Spokes: a clear line from hub to each node.
    ctx.lineWidth = 1;
    for (const node of live.nodes.values()) {
      ctx.strokeStyle = palette.line;
      ctx.globalAlpha = 0.4;
      ctx.beginPath();
      ctx.moveTo(live.cx, live.cy);
      ctx.lineTo(node.x, node.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Hub: a soft accent glow behind a solid rounded core with a bright centre
    // ring and dot — a "router node", never the two-bar pause glyph it used to
    // draw, which read as a button sitting under the animation.
    const rHub = Math.max(15, live.radius * 0.15);
    const grd = ctx.createRadialGradient(live.cx, live.cy, 0, live.cx, live.cy, rHub * 3.2);
    grd.addColorStop(0, hexA(palette.hub, 0.28));
    grd.addColorStop(1, hexA(palette.hub, 0));
    ctx.fillStyle = grd;
    ctx.beginPath();
    ctx.arc(live.cx, live.cy, rHub * 3.2, 0, TAU);
    ctx.fill();

    ctx.fillStyle = palette.hub;
    roundRect(ctx, live.cx - rHub, live.cy - rHub, rHub * 2, rHub * 2, rHub * 0.5);
    ctx.fill();
    // Bright ring + centre dot.
    ctx.strokeStyle = "#fff";
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = Math.max(1.5, rHub * 0.14);
    ctx.beginPath();
    ctx.arc(live.cx, live.cy, rHub * 0.55, 0, TAU);
    ctx.stroke();
    ctx.fillStyle = "#fff";
    ctx.globalAlpha = 0.95;
    ctx.beginPath();
    ctx.arc(live.cx, live.cy, rHub * 0.2, 0, TAU);
    ctx.fill();
    ctx.globalAlpha = 1;

    // Nodes: glow halo (scaled by residual glow) + dot + label.
    ctx.font = "600 12px -apple-system, system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const node of live.nodes.values()) {
      node.glow *= decay;
      if (node.glow > 0.01) {
        const ng = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, 28);
        ng.addColorStop(0, hexA(palette.ok, 0.55 * node.glow));
        ng.addColorStop(1, hexA(palette.ok, 0));
        ctx.fillStyle = ng;
        ctx.beginPath();
        ctx.arc(node.x, node.y, 28, 0, TAU);
        ctx.fill();
      }
      // A solid node dot with a subtle dark rim so it stands off the spokes.
      ctx.fillStyle = palette.nodeDot;
      ctx.beginPath();
      ctx.arc(node.x, node.y, 4.5, 0, TAU);
      ctx.fill();
      ctx.fillStyle = palette.node;
      ctx.beginPath();
      ctx.arc(node.x, node.y, 2.4, 0, TAU);
      ctx.fill();
      // Label just outside the node, legible.
      const lx = node.x + (node.x - live.cx) * 0.16;
      const ly = node.y + (node.y - live.cy) * 0.16;
      ctx.fillStyle = palette.label;
      ctx.globalAlpha = 0.95;
      ctx.fillText(shortLabel(node.label), lx, ly);
      ctx.globalAlpha = 1;
    }

    // Ripples at nodes for settled requests.
    live.ripples = live.ripples.filter((rip) => now - rip.born < 900);
    for (const rip of live.ripples) {
      const age = (now - rip.born) / 900;
      const rr = 7 + age * 30;
      ctx.strokeStyle = hexA(rip.ok ? palette.ok : palette.err, (1 - age) * 0.85);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(rip.x, rip.y, rr, 0, TAU);
      ctx.stroke();
    }

    // Particles: move along their leg, draw a short trail, and on arrival either
    // settle (outbound of a completed trip spawns the return) or vanish.
    ctx.lineCap = "round";
    const keep = [];
    for (const p of live.particles) {
      p.t += p.speed * (dt / 16);
      if (p.t >= 1) {
        if (p.returnLeg) {
          // Outbound leg finished: send the return particle back to the hub.
          p.returnLeg = false;
          keep.push({
            fromX: p.toX,
            fromY: p.toY,
            toX: p.fromX,
            toY: p.fromY,
            t: 0,
            speed: p.speed * 1.25,
            color: p.color,
            size: p.size * 0.85,
            kind: "back",
            returnLeg: false,
          });
        }
        continue;
      }
      const x = p.fromX + (p.toX - p.fromX) * p.t;
      const y = p.fromY + (p.toY - p.fromY) * p.t;
      // Trail: a short segment trailing the head.
      const tx = p.fromX + (p.toX - p.fromX) * Math.max(0, p.t - 0.14);
      const ty = p.fromY + (p.toY - p.fromY) * Math.max(0, p.t - 0.14);
      ctx.strokeStyle = hexA(p.color, 0.85);
      ctx.lineWidth = p.size;
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      ctx.lineTo(x, y);
      ctx.stroke();
      // Head.
      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.arc(x, y, p.size * 1.05, 0, TAU);
      ctx.fill();
      keep.push(p);
    }
    live.particles = keep;

    if (live.running) live.raf = requestAnimationFrame(drawFrame);
  }

  function shortLabel(provider) {
    const s = String(provider || "");
    return s.length > 14 ? s.slice(0, 13) + "…" : s;
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** #rrggbb + alpha → rgba(). Falls back to the raw colour on odd input. */
  function hexA(hex, a) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  }

  const api = {
    /** Attach to the canvas and start the render loop. Idempotent. */
    mount() {
      const canvas = document.getElementById("liveTrafficCanvas");
      if (!canvas) return;
      // Already attached to the same canvas: just make sure we are drawing.
      if (live.canvas === canvas && live.ctx) {
        resize();
        this.start();
        return;
      }
      live.canvas = canvas;
      live.ctx = canvas.getContext("2d");
      if (!live.ctx) return;
      resize();
      // ResizeObserver is the clean signal, but it is not everywhere — an old
      // mobile webview lacks it, and `new ResizeObserver` then throws. That used
      // to abort mount() before the render loop started, leaving a blank stage.
      // Set it up only if present; the per-tick resizeIfNeeded() covers the rest.
      if (!live._ro && typeof window.ResizeObserver === "function") {
        try {
          live._ro = new ResizeObserver(() => resize());
          live._ro.observe(canvas.parentElement || canvas);
        } catch {
          live._ro = null; // fell over for another reason — rely on the poll
        }
      }
      this.start();
    },

    /** True once the canvas is bound — the caller uses this to backfill once. */
    get mounted() {
      return !!live.ctx;
    },

    start() {
      if (live.running) return;
      live.running = true;
      live.lastFrame = 0;
      live.raf = requestAnimationFrame(drawFrame);
    },

    stop() {
      live.running = false;
      if (live.raf) cancelAnimationFrame(live.raf);
      live.raf = 0;
    },

    /** Hand a poll result to the animation. */
    ingest(events, snapshot) {
      ingest(events, snapshot);
    },

    get inFlight() {
      return live.inFlight;
    },

    /** Whether anything is currently animating, so the empty hint can hide. */
    get particleCount() {
      return live.particles.length + live.ripples.length;
    },

    /** Forget all nodes/particles — e.g. after clearing the log. */
    reset() {
      live.nodes.clear();
      live.order = [];
      live.particles = [];
      live.ripples = [];
      live.inFlight = 0;
    },
  };

  window.LiveTraffic = api;
})();
