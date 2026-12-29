import * as T from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
export function draw(reduced) {
  const root = document.querySelector("#computer"),
    scene = new T.Scene(),
    cam = new T.OrthographicCamera(-4, 4, 3.85, -3.85, 0.1, 80);
  const renderer = new T.WebGLRenderer({
    alpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  const white = 0xeee2c8,
    dark = 0x302d2a,
    orange = 0xff5916,
    taupe = 0xb8a98d;
  function box(w, h, d, x, y, z, color, r = 0.035) {
    const mesh = new T.Mesh(
      new RoundedBoxGeometry(w, h, d, 3, r),
      new T.MeshStandardMaterial({ color, roughness: 0.72 }),
    );
    mesh.position.set(x, y, z);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  }
  box(3.62, 0.36, 2.95, 0, 0.2, 0, taupe, 0.11);
  box(3.9, 4.65, 3.18, 0, 2.66, 0, white, 0.24);
  box(3.93, 4.64, 0.67, 0, 2.66, 1.39, white, 0.19);
  box(3.46, 2.88, 0.22, 0, 3.13, 1.74, 0xcaba9e, 0.24);
  box(3.22, 2.65, 0.22, 0, 3.13, 1.8, 0x756b5a, 0.28);
  box(3.04, 2.47, 0.25, 0, 3.13, 1.86, 0x202522, 0.28);
  function face(w, h, x, y) {
    const m = box(w, h, 0.025, x, 3.13 + y, 1.993, orange, 0.01);
    m.material = new T.MeshBasicMaterial({ color: 0xff692e });
  }
  face(0.22, 0.52, -0.46, 0.26);
  face(0.22, 0.52, 0.46, 0.26);
  face(0.98, 0.16, 0, -0.53);
  for (const side of [-1, 1]) {
    face(0.18, 0.18, 0.56 * side, -0.38);
    face(0.18, 0.2, 0.73 * side, -0.2);
  }
  box(1.48, 0.12, 0.08, 0.88, 1.14, 1.725, dark);
  box(0.35, 0.35, 0.08, -1.4, 1.14, 1.73, orange);
  for (let i = 0; i < 13; i++)
    box(0.035, 0.95, 0.085, 1.953, 1.17, 0.79 - i * 0.15, 0x726653);
  for (let i = 0; i < 8; i++)
    box(0.038, 0.27, 0.07, 1.957, 4.35, -0.26 - i * 0.13, taupe);
  box(4.28, 0.19, 1.53, -0.15, 0.125, 2.98, white, 0.08);
  for (let j = 0; j < 4; j++)
    for (let i = 0; i < 13; i++) {
      if (j === 3 && i > 2 && i < 10) continue;
      const space = j === 3 && i === 2;
      box(
        space ? 2.45 : 0.264,
        0.15,
        0.268,
        -2.01 + i * 0.31 + (space ? 1.085 : 0),
        0.254,
        2.49 + j * 0.32,
        j === 0 && i === 0 ? orange : j === 3 || i === 12 ? taupe : white,
        0.036,
      );
    }
  box(0.72, 0.36, 1.03, 2.69, 0.19, 2.16, white, 0.17);
  box(0.56, 0.075, 0.32, 2.69, 0.355, 1.97, taupe);
  const cable = new T.CatmullRomCurve3([
    new T.Vector3(2.69, 0.15, 1.9),
    new T.Vector3(2.87, 0.06, 0.55),
    new T.Vector3(2.55, 0.06, -0.46),
    new T.Vector3(1.55, 0.06, -0.67),
  ]);
  scene.add(
    new T.Mesh(
      new T.TubeGeometry(cable, 32, 0.035, 8),
      new T.MeshStandardMaterial({ color: taupe }),
    ),
  );
  const floor = new T.Mesh(
    new T.PlaneGeometry(50, 50),
    new T.ShadowMaterial({ opacity: 0.13 }),
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);
  const sun = new T.DirectionalLight(0xfff6e7, 2.15);
  sun.position.set(-1.65, 11, 5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.radius = 6;
  sun.shadow.normalBias = 0.018;
  scene.add(sun, new T.HemisphereLight(0xffffff, 0xe2c9a7, 1.67));
  function render(x = 0, y = 0) {
    cam.position.set(7 + x, 7.8 + y, 16);
    cam.lookAt(0, 2.28, 0.76);
    renderer.render(scene, cam);
  }
  function resize() {
    renderer.setSize(root.clientWidth, root.clientHeight, false);
    render();
  }
  resize();
  root.replaceChildren(renderer.domElement);
  new ResizeObserver(resize).observe(root);
  root.onpointermove = (e) => {
    if (!reduced.matches && e.pointerType === "mouse") {
      const r = root.getBoundingClientRect();
      render(
        ((e.clientX - r.left) / r.width - 0.5) * 4,
        ((e.clientY - r.top) / r.height - 0.5) * 2,
      );
    }
  };
  root.onpointerleave = () => render();
}
