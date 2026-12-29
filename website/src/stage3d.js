import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

export function createFeatureStage(root, reduced) {
  const scene = new T.Scene();
  const cam = new T.OrthographicCamera(-3.8, 3.8, 3.2, -3.2, 0.1, 80);
  cam.position.set(6.2, 5.4, 13.5);
  cam.lookAt(0, 1.35, 0);

  const renderer = new T.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
  renderer.shadowMap.enabled = true;

  const cream = 0xeee2c8;
  const taupe = 0xb5a58a;
  const ink = 0x262421;
  const orange = 0xff692e;
  const sage = 0x7fd17c;
  const amber = 0xffbe55;
  const sky = 0x6cb5ff;
  const violet = 0xb896ff;
  const coral = 0xff6f61;

  const mat = (color, roughness = 0.68, emissive = 0x000000) =>
    new T.MeshStandardMaterial({
      color,
      roughness,
      emissive,
      emissiveIntensity: emissive ? 0.35 : 0,
    });

  function box(parent, w, h, d, x, y, z, color, r = 0.06, emissive = 0x000000) {
    const mesh = new T.Mesh(
      new RoundedBoxGeometry(w, h, d, 3, r),
      mat(color, 0.68, emissive),
    );
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  function makeScreen(w, h, drawFn) {
    const canvas = document.createElement("canvas");
    canvas.width = 256;
    canvas.height = 192;
    const ctx = canvas.getContext("2d");
    drawFn(ctx, 256, 192);
    const tex = new T.CanvasTexture(canvas);
    tex.colorSpace = T.SRGBColorSpace;
    const mesh = new T.Mesh(
      new T.PlaneGeometry(w, h),
      new T.MeshBasicMaterial({ map: tex }),
    );
    return mesh;
  }

  // Soft floor shadow plane
  const floor = new T.Mesh(
    new T.PlaneGeometry(36, 36),
    new T.ShadowMaterial({ opacity: 0.28 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const key = new T.DirectionalLight(0xfff5e4, 2.3);
  key.position.set(-2.4, 9.5, 6);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.radius = 5;
  scene.add(key);
  scene.add(new T.HemisphereLight(0xfef9ee, 0x3a322a, 1.35));

  const rim = new T.DirectionalLight(0xff8c5a, 0.55);
  rim.position.set(6, 4, -5);
  scene.add(rim);

  const stage = new T.Group();
  scene.add(stage);

  // Subtle pedestal base shared across chapters
  box(stage, 4.9, 0.22, 3.3, 0, 0.11, 0, 0x3a352f, 0.08);

  const models = {};
  const animRefs = {};

  // 01: Streaming — Retro CRT with live signal bars + traveling packet cubes
  {
    const g = new T.Group();
    box(g, 2.9, 2.55, 2.0, 0, 1.5, -0.25, cream, 0.18);
    box(g, 2.45, 1.72, 0.16, 0, 1.72, 0.78, taupe, 0.16);
    const scr = makeScreen(2.12, 1.44, (ctx, w, h) => {
      ctx.fillStyle = "#191c19";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#ff692e";
      ctx.fillRect(24, 28, 12, 12);
      ctx.fillStyle = "#f4ede0";
      ctx.font = "bold 20px monospace";
      ctx.fillText("WS CONNECTED", 46, 42);
      ctx.fillStyle = "#7fd17c";
      ctx.fillRect(24, 72, 168, 14);
      ctx.fillStyle = "#ff8557";
      ctx.fillRect(24, 100, 126, 14);
      ctx.fillStyle = "#f4ede0";
      ctx.fillRect(24, 128, 192, 14);
    });
    scr.position.set(0, 1.72, 0.875);
    g.add(scr);
    box(g, 0.26, 0.26, 0.08, -0.95, 0.56, 0.76, orange, 0.04, orange);
    box(g, 0.9, 0.08, 0.08, 0.65, 0.56, 0.76, ink, 0.02);
    const packets = [];
    for (let i = 0; i < 3; i++) {
      const p = box(
        g,
        0.34,
        0.34,
        0.34,
        -1.9 + i * 0.5,
        1.2,
        1.15,
        i === 1 ? sage : orange,
        0.07,
        i === 1 ? sage : orange,
      );
      packets.push(p);
    }
    models.stream = g;
    animRefs.stream = { packets };
    stage.add(g);
  }

  // 02: Context — Stacked local beige file folders + SQLite base block
  {
    const g = new T.Group();
    box(g, 3.3, 0.62, 2.25, 0, 0.55, 0, ink, 0.12);
    box(g, 0.36, 0.12, 0.06, -1.1, 0.55, 1.13, sage, 0.02, sage);
    box(g, 0.36, 0.12, 0.06, -0.55, 0.55, 1.13, orange, 0.02, orange);
    const cards = [];
    const specs = [
      { y: 1.25, z: -0.25, c: cream, tab: -0.85 },
      { y: 1.9, z: 0.05, c: 0xe6d7b9, tab: -0.15 },
      { y: 2.55, z: 0.32, c: 0xf7efe0, tab: 0.65 },
    ];
    for (let i = 0; i < specs.length; i++) {
      const card = new T.Group();
      const s = specs[i];
      box(card, 2.65, 0.24, 1.95, 0, 0, 0, s.c, 0.05);
      box(
        card,
        0.72,
        0.2,
        0.34,
        s.tab,
        0.16,
        -0.7,
        i === 2 ? sage : orange,
        0.04,
      );
      // Printed line marks
      box(card, 1.45, 0.03, 0.1, -0.2, 0.13, -0.12, taupe, 0.01);
      box(card, 1.05, 0.03, 0.1, -0.4, 0.13, 0.22, taupe, 0.01);
      card.position.set(0, s.y, s.z);
      card.rotation.z = (i - 1) * 0.035;
      g.add(card);
      cards.push({ card, baseY: s.y });
    }
    models.context = g;
    animRefs.context = { cards };
    stage.add(g);
  }

  // 03: Diffs — Dual fanned before/after slabs + approval seal cube
  {
    const g = new T.Group();
    const left = new T.Group();
    box(left, 1.85, 2.45, 0.18, 0, 0, 0, cream, 0.09);
    for (let i = 0; i < 4; i++) {
      box(
        left,
        1.25,
        0.14,
        0.06,
        -0.06,
        0.65 - i * 0.42,
        0.11,
        i === 1 ? coral : taupe,
        0.02,
        i === 1 ? coral : 0,
      );
    }
    left.position.set(-0.98, 1.58, -0.22);
    left.rotation.y = 0.24;
    g.add(left);

    const right = new T.Group();
    box(right, 1.85, 2.45, 0.18, 0, 0, 0, 0xf7efe0, 0.09);
    for (let i = 0; i < 4; i++) {
      box(
        right,
        1.25,
        0.14,
        0.06,
        -0.06,
        0.65 - i * 0.42,
        0.11,
        i === 1 ? sage : taupe,
        0.02,
        i === 1 ? sage : 0,
      );
    }
    right.position.set(0.98, 1.58, 0.22);
    right.rotation.y = -0.24;
    g.add(right);

    const badge = box(g, 0.56, 0.56, 0.24, 0, 2.75, 0.55, amber, 0.12, amber);
    models.diffs = g;
    animRefs.diffs = { left, right, badge };
    stage.add(g);
  }

  // 04: Tracking — Twin separated lanes (private chat vs shared issue + token bars)
  {
    const g = new T.Group();
    // Private chat lane (left)
    box(g, 1.65, 0.36, 2.35, -1.15, 0.45, 0, taupe, 0.07);
    const chatPill = box(g, 1.2, 1.05, 1.1, -1.15, 1.25, 0, cream, 0.16);
    box(g, 0.72, 0.14, 0.06, -1.15, 1.4, 0.57, orange, 0.03, orange);
    box(g, 0.5, 0.1, 0.06, -1.26, 1.12, 0.57, ink, 0.02);

    // Gap wall
    box(g, 0.08, 1.75, 1.65, 0, 1.12, 0, ink, 0.02);

    // Issue tracking lane (right) with token pillars
    box(g, 1.65, 0.36, 2.35, 1.15, 0.45, 0, 0x45413b, 0.07);
    const bars = [
      box(g, 0.38, 1.0, 0.38, 0.72, 1.13, 0.25, sky, 0.06, sky),
      box(g, 0.38, 1.65, 0.38, 1.15, 1.45, 0.0, sage, 0.06, sage),
      box(g, 0.38, 2.15, 0.38, 1.58, 1.7, -0.25, orange, 0.06, orange),
    ];
    models.tracking = g;
    animRefs.tracking = { chatPill, bars };
    stage.add(g);
  }

  // 05: Sessions — Cartridge locking smoothly into a retro dock
  {
    const g = new T.Group();
    box(g, 3.05, 1.35, 2.05, 0, 0.92, -0.1, cream, 0.16);
    box(g, 2.15, 0.24, 0.65, 0, 1.56, 0.15, ink, 0.04);
    box(g, 0.26, 0.26, 0.08, -1.02, 0.85, 0.93, violet, 0.04, violet);
    const cart = new T.Group();
    box(cart, 1.82, 1.42, 0.36, 0, 0, 0, 0xf7efe0, 0.09);
    box(cart, 1.36, 0.56, 0.06, 0, 0.25, 0.2, violet, 0.04, violet);
    box(cart, 0.85, 0.1, 0.06, 0, -0.35, 0.2, taupe, 0.02);
    cart.position.set(0, 2.35, 0.15);
    g.add(cart);
    models.resume = g;
    animRefs.resume = { cart };
    stage.add(g);
  }

  // Two terminals and a traveling message
  {
    const g = new T.Group();
    for (const side of [-1, 1]) {
      const x = side * 1.52;
      const color = side < 0 ? sky : sage;
      box(g, 1.62, 1.9, 1.3, x, 1.2, 0, cream, 0.14);
      box(g, 1.36, 1.2, 0.1, x, 1.38, 0.66, ink);
      for (let i = 0; i < 3; i++)
        box(
          g,
          1 - i * 0.19,
          0.09,
          0.04,
          x - i * 0.08,
          1.65 - i * 0.25,
          0.73,
          color,
          0.02,
          color,
        );
      box(g, 0.22, 0.12, 0.06, x - 0.45, 0.5, 0.67, orange);
    }
    const packet = box(g, 0.48, 0.48, 0.48, 0, 1.6, 0, amber, 0.06, amber);
    models.handoff = g;
    animRefs.handoff = { packet };
    stage.add(g);
  }
  let active = "stream";
  let pointerX = 0;
  let pointerY = 0;
  let raf = 0;
  let disposed = false;
  let visible = true;
  let paused = reduced.matches;

  function applyVisibility() {
    for (const [k, g] of Object.entries(models)) g.visible = k === active;
  }
  applyVisibility();

  function renderFrame(t) {
    const s = t * 0.001;
    const targetRotY = pointerX * 0.38;
    const targetRotX = pointerY * 0.16;
    if (paused) {
      stage.rotation.y = 0;
      stage.rotation.x = 0;
    } else {
      stage.rotation.y +=
        (targetRotY + Math.sin(s * 0.55) * 0.08 - stage.rotation.y) * 0.08;
      stage.rotation.x += (targetRotX - stage.rotation.x) * 0.08;
    }

    if (active === "handoff") {
      const t = paused ? 0.5 : (s * 0.45) % 1;
      animRefs.handoff.packet.position.set(
        3 * t - 1.5,
        2.45 + Math.sin(t * Math.PI) * 0.72,
        0,
      );
      animRefs.handoff.packet.rotation.y = t * Math.PI;
    } else if (active === "stream") {
      animRefs.stream.packets.forEach((p, i) => {
        const phase = paused ? i * 0.33 : (s * 0.55 + i * 0.33) % 1;
        p.position.x = -2.0 + phase * 1.45;
        p.position.y = 1.15 + Math.sin(phase * Math.PI) * 0.45;
      });
    } else if (active === "context") {
      animRefs.context.cards.forEach((entry, i) => {
        entry.card.position.y =
          entry.baseY + (paused ? 0 : Math.sin(s * 1.1 + i * 0.9) * 0.09);
      });
    } else if (active === "diffs") {
      const spread = paused ? 0 : Math.sin(s * 0.95) * 0.09;
      animRefs.diffs.left.position.x = -0.98 - spread;
      animRefs.diffs.right.position.x = 0.98 + spread;
      animRefs.diffs.badge.position.y =
        2.75 + (paused ? 0 : Math.sin(s * 1.8) * 0.1);
    } else if (active === "tracking") {
      animRefs.tracking.chatPill.position.y =
        1.25 + (paused ? 0 : Math.sin(s * 1.1) * 0.08);
      animRefs.tracking.bars.forEach((b, i) => {
        const pulse = paused ? 1 : 0.92 + Math.sin(s * 1.5 + i * 1.1) * 0.1;
        b.scale.y = pulse;
      });
    } else if (active === "resume") {
      const drop = paused ? 0 : (Math.sin(s * 1.15) * 0.5 + 0.5) * 0.36;
      animRefs.resume.cart.position.y = 2.08 + drop;
    }

    renderer.render(scene, cam);
  }

  function resize() {
    if (disposed || !root.clientWidth || !root.clientHeight) return;
    const aspect = root.clientWidth / root.clientHeight;
    const halfH = 3.2;
    cam.left = -halfH * aspect;
    cam.right = halfH * aspect;
    cam.top = halfH;
    cam.bottom = -halfH;
    cam.updateProjectionMatrix();
    renderer.setSize(root.clientWidth, root.clientHeight, false);
    renderFrame(performance.now());
  }

  function tick(t) {
    if (disposed) return;
    if (visible && !paused) {
      renderFrame(t);
      raf = requestAnimationFrame(tick);
    } else {
      raf = 0;
    }
  }

  resize();
  root.replaceChildren(renderer.domElement);
  const ro = new ResizeObserver(resize);
  ro.observe(root);

  const io = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible && !paused && !raf) raf = requestAnimationFrame(tick);
  });
  io.observe(root);

  const onMove = (e) => {
    if (paused || e.pointerType !== "mouse") return;
    const r = root.getBoundingClientRect();
    pointerX = ((e.clientX - r.left) / r.width - 0.5) * 2;
    pointerY = ((e.clientY - r.top) / r.height - 0.5) * 1.2;
  };
  const onLeave = () => {
    pointerX = 0;
    pointerY = 0;
  };
  root.addEventListener("pointermove", onMove);
  root.addEventListener("pointerleave", onLeave);

  if (!paused) raf = requestAnimationFrame(tick);

  return {
    setFeature(id) {
      if (!models[id]) return;
      active = id;
      applyVisibility();
      renderFrame(performance.now());
    },
    setPaused(value) {
      paused = value;
      if (paused) {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
        renderFrame(0);
      } else if (visible && !paused && !raf) {
        raf = requestAnimationFrame(tick);
      }
    },
    dispose() {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerleave", onLeave);
      renderer.dispose();
    },
  };
}
