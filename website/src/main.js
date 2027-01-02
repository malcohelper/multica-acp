import { animate, inView } from "motion";

if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  animate(".intro", { opacity: [0, 1], y: [12, 0] }, { duration: 0.4 });
}
const $ = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];

for (const button of all(".shell button")) {
  const code = button.previousElementSibling;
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

const slug = $("#slug");
function updateCommands() {
  const valid = slug.validity.valid;
  slug.setAttribute("aria-invalid", String(!valid));
  $("#slug-help").textContent = valid
    ? "Use your workspace slug or ID. Commands update locally."
    : "Enter a slug or ID with letters, digits, underscores or internal hyphens.";
  for (const code of all("[data-template]")) {
    code.textContent = valid
      ? `multica-acp ${code.dataset.template} --workspace ${slug.value}`
      : "Enter a valid workspace";
    code.nextElementSibling.disabled = !valid;
  }
  for (const button of all(".shell button")) {
    button.setAttribute(
      "aria-label",
      "Copy " + button.previousElementSibling.textContent,
    );
    button.textContent = "Copy";
  }
}
slug.oninput = updateCommands;
updateCommands();
function selector(attribute) {
  const buttons = all("[data-" + attribute + "]");
  const select = (selected) => {
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button === selected));
      document.getElementById(button.dataset[attribute]).hidden =
        button !== selected;
    }
  };
  for (const button of buttons) button.onclick = () => select(button);
  select(buttons[0]);
}
selector("mode");
selector("example");
// The example is entirely local. Each choice advances only one permission step.
const scenes = {
  call: [
    "Can I inspect your local checkout page using Playwright?",
    "01 / 02 · Review local call",
    "playwright.browser_snapshot({})",
    "Run once",
    "Decline",
  ],
  share: [
    "The snapshot is ready. Send this report to the original QA chat?",
    "02 / 02 · Review outgoing text",
    "Checkout · /cart\nButton: Place order (disabled)\nAlert: Shipping address required",
    "Send once",
    "Keep local",
  ],
  sent: [
    "The QA agent received your report in a new task in the same chat.",
    "Shared · Follow-up task",
    "QA agent → The address is missing. Add it to your test fixture.",
  ],
  kept: [
    "The snapshot stayed on your machine.",
    "Local only",
    "Playwright ran once. No report was sent.",
  ],
  declined: [
    "You declined the local tool request.",
    "Request declined",
    "No snapshot was taken or shared.",
  ],
};
let current;
function showScene(key) {
  current = key;
  const [line, phase, payload, yes, no] = scenes[key];
  $("#line").textContent = line;
  $("#phase").textContent = phase;
  $("#payload").textContent = payload;
  $("#yes").textContent = yes || "Try again";
  $("#no").hidden = !no;
  $("#no").textContent = no || "";
}
$("#yes").onclick = () =>
  showScene(
    current === "call" ? "share" : current === "share" ? "sent" : "call",
  );
$("#no").onclick = () => {
  showScene(current === "call" ? "declined" : "kept");
  $("#yes").focus({ preventScroll: true });
};
$("#reset").onclick = () => showScene("call");
showScene("call");

const search = $("#search");
const sections = all("#tools details");
const initialCount = $("#matches").textContent;
function filter() {
  const q = search.value
    .trim()
    .toLowerCase()
    .replace(/^\/?mc:?\s+/, "mc:");
  let count = 0;
  for (const section of sections) {
    let matches = 0;
    for (const row of section.querySelectorAll(".tool, tbody tr")) {
      const text = [...row.children]
        .map((cell) => cell.textContent)
        .join(" ")
        .toLowerCase();
      row.hidden = !q.split(/\s+/).every((word) => text.includes(word));
      if (!row.hidden) matches++;
    }
    section.hidden = !matches;
    section.open = !!q && !!matches;
    const total = section.querySelector("small");
    if (total) total.textContent = matches;
    count += matches;
  }
  $("#matches").textContent = q
    ? count
      ? count + " matches"
      : "No matches"
    : initialCount;
}
search.oninput = filter;
filter();
function reveal(hash) {
  const target = document.getElementById(hash.slice(1));
  if (target instanceof HTMLDetailsElement) {
    if (target.id === "commands" && search.value) {
      search.value = "";
      filter();
    }
    target.open = true;
  }
}
reveal(location.hash);
window.addEventListener("hashchange", () => reveal(location.hash));
document.addEventListener("click", (e) => {
  const link = e.target.closest('a[href^="#"]');
  if (link) reveal(link.hash);
});
inView(
  $("#features"),
  () => {
    import("./showcase.jsx");
  },
  { margin: "350px" },
);
