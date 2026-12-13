// Landing page: mobile menu, header rule on scroll, reveal-on-scroll and the live list of campuses.
"use strict";
document.documentElement.classList.add("js");

const header = document.getElementById("top");
const nav = document.getElementById("nav");
const menuButton = document.getElementById("menuButton");

const setMenu = (open) => {
  nav.classList.toggle("open", open);
  menuButton.setAttribute("aria-expanded", String(open));
};
menuButton.addEventListener("click", () => setMenu(!nav.classList.contains("open")));
nav.addEventListener("click", (event) => { if (event.target.closest("a")) setMenu(false); });
document.addEventListener("keydown", (event) => { if (event.key === "Escape") setMenu(false); });

const onScroll = () => header.classList.toggle("scrolled", window.scrollY > 8);
window.addEventListener("scroll", onScroll, { passive: true });
onScroll();

document.getElementById("year").textContent = new Date().getFullYear();

// Reveal sections once as they come into view.
const revealed = document.querySelectorAll(".reveal");
if ("IntersectionObserver" in window) {
  const observer = new IntersectionObserver((entries) => entries.forEach((entry) => {
    if (!entry.isIntersecting) return;
    entry.target.classList.add("seen");
    observer.unobserve(entry.target);
  }), { rootMargin: "0px 0px -10% 0px" });
  revealed.forEach((el) => observer.observe(el));
} else {
  revealed.forEach((el) => el.classList.add("seen"));
}

// Replace the built-in campus list with the institutions and centres currently on record.
// If the request fails, the list written into the page stays.
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
fetch("/api/public/centres", { headers: { Accept: "application/json" } })
  .then((res) => (res.ok ? res.json() : Promise.reject(res.status)))
  .then(({ institutions = [], centres = {}, kinds = {} }) => {
    if (!institutions.length) return;
    const list = document.getElementById("campusList");
    list.replaceChildren(...institutions.map((name) => {
      const names = centres[name] || [];
      const item = document.createElement("li");
      const title = document.createElement("h3");
      const detail = document.createElement("p");
      title.textContent = name;
      detail.textContent = kinds[name] === "corpers"
        ? "For corps members serving in the region"
        : names.length > 1 ? `${plural(names.length, "fellowship centre")}: ${names.join(", ")}` : names[0] || "";
      item.append(title, detail);
      return item;
    }));
  })
  .catch(() => {});
