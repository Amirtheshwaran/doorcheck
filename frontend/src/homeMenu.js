// Copyright (c) 2026 Amazon
// SPDX-License-Identifier: MIT-0

import { dotClass, onlineLabel, orderDevices } from "./devices.js";
import { escapeHtml } from "./html.js";
import { showTutorial } from "./tutorial.js";

// The menu at the top right of Home.

export const MENU = `<div class="menu" id="menu">
        <button id="menuBtn" class="menu-btn" aria-label="Menu" aria-expanded="false" aria-controls="menuPanel">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
        </button>
        <div id="menuPanel" class="menu-panel" hidden>
          <button id="household" class="menu-item">Household details</button>
          <button id="visitorsMenu" class="menu-item">Visitors and pausing</button>
          <button id="pastVisitsMenu" class="menu-item">Past visits</button>
          <button id="familyMenu" class="menu-item">Family</button>
          <button id="doorCardMenu" class="menu-item">Door card</button>
          <button id="testRingMenu" class="menu-item">Test ring</button>
          <button id="showTutorial" class="menu-item">How this works</button>
          <div class="menu-sep"></div>
          <div class="menu-head" id="subHead">Subscription</div>
          <div id="subStatus" class="sub-status" role="group" aria-labelledby="subHead">Loading…</div>
          <div class="menu-sep"></div>
          <div class="menu-head" id="devicesHead">Connected devices</div>
          <ul id="deviceList" class="device-list" aria-labelledby="devicesHead"></ul>
          <div class="menu-sep"></div>
          <button id="settingsMenu" class="menu-item">Settings</button>
        </div>
      </div>`;

export let stopMenu = null; // drops the menu's listeners on the whole page
let closeMenu = null;

export function wireMenu() {
  stopMenu?.abort();
  stopMenu = new AbortController();
  const { signal } = stopMenu;
  const menu = document.getElementById("menu");
  const btn = document.getElementById("menuBtn");
  const panel = document.getElementById("menuPanel");

  const close = () => {
    panel.hidden = true;
    btn.setAttribute("aria-expanded", "false");
  };
  closeMenu = close;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
  });
  document.addEventListener("click", (e) => {
    if (!menu.contains(e.target)) close();
  }, { signal });
  menu.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !menu.contains(relatedTarget)) close();
  });
  // Keyboard: Escape closes the menu and returns focus to the button.
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) { close(); btn.focus(); }
  }, { signal });

  document.getElementById("household").addEventListener("click", () => {
    window.location.hash = "/setup";
  });
  document.getElementById("visitorsMenu").addEventListener("click", () => {
    window.location.hash = "/visitors";
  });
  document.getElementById("familyMenu").addEventListener("click", () => {
    window.location.hash = "/family";
  });
  document.getElementById("doorCardMenu").addEventListener("click", () => {
    window.location.hash = "/door-card";
  });
  document.getElementById("testRingMenu").addEventListener("click", () => {
    window.location.hash = "/test-ring";
  });

  // Replayable Help (Ring UX guide): re-open the tutorial on demand.
  document.getElementById("showTutorial").addEventListener("click", () => {
    close();
    btn.focus(); // where the focus returns afterwards
    showTutorial();
  });

  document.getElementById("pastVisitsMenu").addEventListener("click", () => {
    window.location.hash = "/past-visits";
  });
  document.getElementById("settingsMenu").addEventListener("click", () => {
    window.location.hash = "/settings";
  });
}

// Render the device list inside the dropdown: the device's product image (from
// Ring's device discovery API `image_url`) + name + status dot, one row per lens.
// Falls back to a camera icon if the device has no image_url or it fails to load.
export function renderDeviceList(devices) {
  const list = document.getElementById("deviceList");
  if (!list) return;
  if (!devices.length) {
    list.innerHTML = `<li class="device-empty">No devices</li>`;
    return;
  }

  const rows = [];
  for (const device of orderDevices(devices)) {
    const lenses = device.isMultiCamera
      ? device.components.map((l) => ({ label: `${device.name} · ${l.name}`, componentId: l.componentId }))
      : [{ label: device.name, componentId: undefined }];
    for (const lens of lenses) {
      const key = lens.componentId !== undefined && lens.componentId !== null
        ? `${device.id}__${lens.componentId}`
        : device.id;
      // Show EITHER the product image OR the camera icon - never both. When a
      // device has an image_url we render the <img> and keep the icon hidden;
      // if the image fails to load (error listener below) we reveal the icon.
      const thumbInner = device.imageUrl
        ? `<img class="device-img" src="${escapeHtml(device.imageUrl)}" alt="" loading="lazy" />` +
          `<span class="device-icon-wrap" hidden>${cameraSvg()}</span>`
        : cameraSvg();
      rows.push(`
        <li><button type="button" class="device-row" data-key="${escapeHtml(key)}">
          <span class="device-thumb">${thumbInner}</span>
          <span class="device-name">${escapeHtml(lens.label)}</span>
          <span class="device-status">
            <span class="${dotClass(device)}"></span>
            <span class="device-state">${onlineLabel(device).toLowerCase()}</span>
          </span>
        </button></li>`);
    }
  }
  list.innerHTML = rows.join("");

  // If a product image fails to load, hide it and reveal the icon fallback.
  list.querySelectorAll(".device-img").forEach((img) => {
    img.addEventListener("error", () => {
      img.hidden = true;
      const iconWrap = img.parentNode.querySelector(".device-icon-wrap");
      if (iconWrap) iconWrap.hidden = false;
    });
  });

  // Selecting a device goes to its tile and briefly highlights it.
  list.querySelectorAll(".device-row").forEach((row) => {
    row.addEventListener("click", () => {
      const tile = document.querySelector(`.tile[data-key="${CSS.escape(row.dataset.key)}"]`);
      if (tile) {
        const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
        tile.classList.add("flash");
        closeMenu();
        tile.focus({ preventScroll: true });
        tile.scrollIntoView({ behavior: still ? "auto" : "smooth", block: "center" });
        setTimeout(() => tile.classList.remove("flash"), 1200);
      }
    });
  });
}

function cameraSvg() {
  return `<svg class="device-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;
}
