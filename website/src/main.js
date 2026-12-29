import { animate, inView } from "motion";

const reduced = matchMedia("(prefers-reduced-motion: reduce)");

if (!reduced.matches) {
  animate(".intro", { opacity: [0, 1], y: [16, 0] }, { duration: 0.55 });
  for (const el of document.querySelectorAll(".detail-card")) {
    inView(
      el,
      () => {
        animate(el, { opacity: [0.82, 1], y: [10, 0] }, { duration: 0.25 });
      },
      { margin: "0px" },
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

const commands = document.querySelector("#commands");
function openCommands() {
  if (location.hash === "#commands") commands.open = true;
}
openCommands();
window.addEventListener("hashchange", openCommands);
document.querySelector('a[href="#commands"]').addEventListener("click", () => {
  commands.open = true;
});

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
