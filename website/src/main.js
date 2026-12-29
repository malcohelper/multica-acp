import { animate, inView } from "motion";

const reduced = matchMedia("(prefers-reduced-motion: reduce)");

if (!reduced.matches) {
  animate(".intro", { opacity: [0, 1], y: [16, 0] }, { duration: 0.55 });
  for (const el of document.querySelectorAll(".detail-card")) {
    inView(
      el,
      () => {
        animate(el, { opacity: [0.35, 1], y: [18, 0] }, { duration: 0.45 });
      },
      { margin: "0px 0px -80px 0px" },
    );
  }
}

for (const button of document.querySelectorAll(".shell button")) {
  const code = button.previousElementSibling;
  button.setAttribute("aria-label", "Copy " + code.textContent);
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(code);
      button.textContent = "Selected";
    }
    setTimeout(() => (button.textContent = "Copy"), 1800);
  };
}

import("./computer.js").then((m) => m.draw(reduced)).catch(() => {});

const featuresEl = document.querySelector("#features");
if (featuresEl) {
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry.isIntersecting) {
        import("./showcase.jsx");
        observer.disconnect();
      }
    },
    { rootMargin: "500px" },
  );
  observer.observe(featuresEl);
}
