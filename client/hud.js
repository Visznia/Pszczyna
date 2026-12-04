export function createHud(app) {
  app.insertAdjacentHTML("beforeend", `
    <div id="loading"><div class="loader-card">
      <strong>Pszczyna Drive 3D</strong><span>Ładowanie rzeczywistego fragmentu miasta...</span>
      <div class="mode-choice" role="group" aria-label="Tryb gry">
        <button type="button" data-mode="drive"><b>Jazda samochodem</b><small>Klawisz 1</small></button>
        <button type="button" data-mode="free"><b>Wolna kamera</b><small>Klawisz 2</small></button>
      </div>
      <p class="mode-hint">Tryb można później zmienić klawiszem F.</p>
    </div></div>
    <div id="status">W/S — jazda · A/D — skręt · Spacja — ręczny · R — reset · C — widok · H — interfejs · scroll — kamera</div>
    <button id="graphics-settings-toggle" type="button" aria-expanded="false" aria-controls="graphics-settings">Ustawienia</button>
    <section id="graphics-settings" aria-label="Ustawienia">
      <nav class="settings-tabs" role="tablist"></nav>
      <div class="settings-body"></div>
      <div class="settings-footer">
        <button id="settings-reset" type="button">Przywróć domyślne</button>
        <button id="start-position-toggle" type="button">Wybierz punkt startowy</button>
        <button id="osm-editor-toggle" type="button">Edytuj pliki OSM</button>
      </div>
    </section>
    <div id="hud">
      <div class="speedometer">
        <div class="speedometer-ring"></div>
        <div class="speedometer-copy">
          <strong><span id="speed">0</span></strong>
          <span id="speed-unit">KM/H</span>
        </div>
        <span id="gear">N</span>
        <span id="speed-limit" hidden title="Ograniczenie prędkości (OSM maxspeed)"></span>
      </div>
      <div class="hud-fps"><span class="hud-fps-dot"></span><span id="fps">0 FPS</span></div>
    </div>
    <div id="location" aria-live="polite">
      <span class="location-pin" aria-hidden="true"></span>
      <div class="location-copy">
        <span class="location-caption">Aktualna lokalizacja</span>
        <strong id="location-name">Pszczyna</strong>
        <span id="location-context">Powiat pszczyński</span>
      </div>
    </div>
    <div id="minimap"><canvas width="220" height="220"></canvas></div>
    <div id="attribution">Dane mapowe: <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>, ODbL</div>
  `);

  const settingsToggle = document.querySelector("#graphics-settings-toggle");
  const settingsPanel = document.querySelector("#graphics-settings");
  const locationName = document.querySelector("#location-name");
  const locationContext = document.querySelector("#location-context");
  const hudElement = document.querySelector("#hud");
  const speedElement = document.querySelector("#speed");
  const gearElement = document.querySelector("#gear");
  const fpsElement = document.querySelector("#fps");
  const speedLimitElement = document.querySelector("#speed-limit");
  const speedUnitElement = document.querySelector("#speed-unit");
  let speedLimit = null;
  let speedLimitAllowed = true;
  let units = "kmh";
  const MPH = 1 / 1.609344;
  const showSpeedLimit = () => {
    speedLimitElement.hidden = speedLimit === null || !speedLimitAllowed;
    if (speedLimit !== null) speedLimitElement.textContent = String(units === "mph" ? Math.round(speedLimit * MPH / 5) * 5 : speedLimit);
  };
  settingsToggle.addEventListener("click", () => {
    const expanded = settingsPanel.classList.toggle("open");
    settingsToggle.setAttribute("aria-expanded", String(expanded));
  });

  return {
    update({ speedKmh, gear }) {
      speedElement.textContent = Math.round(units === "mph" ? speedKmh * MPH : speedKmh);
      gearElement.textContent = gear;
      const speedPercent = Math.min(Math.max(speedKmh / 120, 0), 1) * 270;
      hudElement.style.setProperty("--speed-angle", `${speedPercent}deg`);
      hudElement.classList.toggle("overspeed", speedLimitAllowed && speedLimit !== null && speedKmh > speedLimit + 3);
    },
    setFps(fps) {
      fpsElement.textContent = `${fps} FPS`;
    },
    setSpeedLimit(limit) {
      speedLimit = Number.isFinite(limit) && limit > 0 ? limit : null;
      showSpeedLimit();
    },
    setLocation({ name, context }) {
      if (locationName.textContent !== name) locationName.textContent = name;
      if (locationContext.textContent !== context) locationContext.textContent = context;
    },
    setUnits(nextUnits) {
      units = nextUnits === "mph" ? "mph" : "kmh";
      speedUnitElement.textContent = units === "mph" ? "MPH" : "KM/H";
      showSpeedLimit();
    },
    /** Builds the settings panel from the store's schema and keeps it in sync with the store. */
    bindSettings(store) {
      const tabs = settingsPanel.querySelector(".settings-tabs");
      const body = settingsPanel.querySelector(".settings-body");
      const controls = new Map();
      const pages = [];

      function show(key, value) {
        const control = controls.get(key);
        if (!control) return;
        const { item, input, output } = control;
        if (item.type === "checkbox") input.checked = value;
        // Leave a slider alone while it is being dragged (the time slider moves on its own).
        else if (item.type !== "range" || document.activeElement !== input) input.value = String(value);
        if (output) output.textContent = item.format ? item.format(value) : String(value);
      }

      function selectPage(index) {
        pages.forEach(({ tab, page }, pageIndex) => {
          const selected = pageIndex === index;
          tab.setAttribute("aria-selected", String(selected));
          tab.tabIndex = selected ? 0 : -1;
          page.hidden = !selected;
        });
      }

      store.schema.forEach((section, sectionIndex) => {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.setAttribute("role", "tab");
        tab.textContent = section.title;
        tab.id = `settings-tab-${section.id}`;
        tab.setAttribute("aria-controls", `settings-page-${section.id}`);
        tab.addEventListener("click", () => selectPage(sectionIndex));
        tabs.append(tab);
        const page = document.createElement("div");
        page.className = "settings-page";
        page.id = `settings-page-${section.id}`;
        page.setAttribute("role", "tabpanel");
        page.setAttribute("aria-labelledby", tab.id);
        body.append(page);
        pages.push({ tab, page });

        for (const item of section.items) {
          if (item.heading) {
            const heading = document.createElement("h3");
            heading.textContent = item.heading;
            page.append(heading);
            continue;
          }
          const id = `setting-${item.key}`;
          const row = document.createElement("div");
          row.className = `setting setting-${item.type}`;
          const label = document.createElement("label");
          label.htmlFor = id;
          const name = document.createElement("span");
          name.textContent = item.label;
          if (item.preset) {
            name.classList.add("setting-preset");
            name.title = "Ustawiane przez preset jakości";
          }
          let input;
          let output = null;
          if (item.type === "select") {
            input = document.createElement("select");
            for (const [value, text] of item.options) input.append(new Option(text, String(value)));
            label.append(name);
            row.append(label, input);
          } else if (item.type === "checkbox") {
            input = document.createElement("input");
            input.type = "checkbox";
            label.append(input, name);
            row.append(label);
          } else {
            input = document.createElement("input");
            input.type = "range";
            input.min = String(item.min);
            input.max = String(item.max);
            input.step = String(item.step);
            output = document.createElement("output");
            output.htmlFor = id;
            label.append(name, output);
            row.append(label, input);
          }
          input.id = id;
          if (item.hint) {
            const hint = document.createElement("p");
            hint.textContent = item.hint;
            row.append(hint);
          }
          page.append(row);
          const read = () => (item.type === "checkbox" ? input.checked : input.value);
          input.addEventListener(item.type === "range" ? "input" : "change", () => store.set(item.key, read()));
          controls.set(item.key, { item, input, output });
          show(item.key, store.get(item.key));
        }
      });

      selectPage(0);
      store.onChange((key, value) => show(key, value));
      settingsPanel.querySelector("#settings-reset").addEventListener("click", () => {
        if (confirm("Przywrócić wszystkie ustawienia do domyślnych?")) store.reset();
      });
    },
    /** Shows or hides HUD parts; `scale` resizes them. */
    setLayout({ hud = true, speedometer = true, speedLimit = true, fps = true, minimap = true, location = true, controls = true, scale = 1 }) {
      document.body.classList.toggle("hud-hidden", !hud);
      hudElement.hidden = !speedometer && !fps;
      hudElement.querySelector(".speedometer").hidden = !speedometer;
      hudElement.querySelector(".hud-fps").hidden = !fps;
      speedLimitAllowed = speedLimit;
      showSpeedLimit();
      document.querySelector("#minimap").hidden = !minimap;
      document.querySelector("#location").hidden = !location;
      document.querySelector("#status").hidden = !controls;
      document.documentElement.style.setProperty("--ui-scale", String(scale));
    },
  };
}
