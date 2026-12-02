export function createHud(app) {
  app.insertAdjacentHTML("beforeend", `
    <div id="loading"><div class="loader-card"><strong>Pszczyna Drive 3D</strong><span>Ładowanie rzeczywistego fragmentu miasta...</span></div></div>
    <div id="status">W/S — jazda · A/D — skręt · Spacja — hamulec · R — reset · scroll — kamera</div>
    <button id="graphics-settings-toggle" type="button" aria-expanded="false" aria-controls="graphics-settings">Ustawienia</button>
    <section id="graphics-settings" aria-label="Ustawienia grafiki">
      <label for="graphics-quality">Jakość grafiki</label>
      <select id="graphics-quality">
        <option value="low">Niska — płynniejsza</option>
        <option value="medium">Średnia — zalecana</option>
        <option value="high">Wysoka — więcej detali</option>
      </select>
      <label class="graphics-checkbox" for="graphics-shadows">
        <input id="graphics-shadows" type="checkbox" />
        Cienie w czasie rzeczywistym
      </label>
      <label for="render-distance">Zasięg renderowania i mgły <output id="render-distance-value"></output></label>
      <input id="render-distance" type="range" min="600" max="4000" step="100" />
      <label for="time-of-day">Pora dnia <output id="time-of-day-value"></output></label>
      <input id="time-of-day" type="range" min="0" max="23.75" step="0.25" />
      <label class="graphics-checkbox" for="time-flow">
        <input id="time-flow" type="checkbox" />
        Upływ czasu (doba ≈ 24 min)
      </label>
      <label for="weather">Pogoda</label>
      <select id="weather">
        <option value="clear">Bezchmurnie</option>
        <option value="cloudy">Pochmurno</option>
        <option value="rain">Deszcz</option>
        <option value="fog">Mgła</option>
      </select>
      <p>Preset reguluje rozdzielczość, gęstość drzew i jakość cieni. Ustawienia są zapamiętywane.</p>
      <button id="start-position-toggle" type="button">Wybierz punkt startowy</button>
      <button id="osm-editor-toggle" type="button">Edytuj pliki OSM</button>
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
  let speedLimit = null;
  settingsToggle.addEventListener("click", () => {
    const expanded = settingsPanel.classList.toggle("open");
    settingsToggle.setAttribute("aria-expanded", String(expanded));
  });

  return {
    update({ speedKmh, gear }) {
      speedElement.textContent = Math.round(speedKmh);
      gearElement.textContent = gear;
      const speedPercent = Math.min(Math.max(speedKmh / 120, 0), 1) * 270;
      hudElement.style.setProperty("--speed-angle", `${speedPercent}deg`);
      hudElement.classList.toggle("overspeed", speedLimit !== null && speedKmh > speedLimit + 3);
    },
    setFps(fps) {
      fpsElement.textContent = `${fps} FPS`;
    },
    setSpeedLimit(limit) {
      speedLimit = Number.isFinite(limit) && limit > 0 ? limit : null;
      speedLimitElement.hidden = speedLimit === null;
      if (speedLimit !== null) speedLimitElement.textContent = String(speedLimit);
    },
    setLocation({ name, context }) {
      if (locationName.textContent !== name) locationName.textContent = name;
      if (locationContext.textContent !== context) locationContext.textContent = context;
    },
    bindRenderDistance({ min, max, value, onChange }) {
      const slider = document.querySelector("#render-distance");
      const output = document.querySelector("#render-distance-value");
      slider.min = String(min);
      slider.max = String(max);
      slider.value = String(value);
      slider.addEventListener("input", () => {
        const distance = Number(slider.value);
        output.textContent = `${(distance / 1000).toFixed(1).replace(".", ",")} km`;
        onChange(distance);
      });
      slider.dispatchEvent(new Event("input"));
    },
    bindEnvironment({ hours, timeFlow, weather, onTimeChange, onTimeFlowChange, onWeatherChange }) {
      const slider = document.querySelector("#time-of-day");
      const output = document.querySelector("#time-of-day-value");
      const flow = document.querySelector("#time-flow");
      const weatherSelect = document.querySelector("#weather");
      const show = (value) => {
        const minutes = Math.floor(value * 60) % (24 * 60);
        output.textContent = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
      };
      slider.value = String(hours);
      show(hours);
      flow.checked = timeFlow;
      weatherSelect.value = weather;
      slider.addEventListener("input", () => {
        show(Number(slider.value));
        onTimeChange(Number(slider.value));
      });
      flow.addEventListener("change", () => onTimeFlowChange(flow.checked));
      weatherSelect.addEventListener("change", () => onWeatherChange(weatherSelect.value));
      return {
        // Called while time flows; skipped while the user drags the slider.
        setHours(value) {
          if (document.activeElement === slider) return;
          slider.value = String(Math.round(value * 4) / 4);
          show(value);
        },
      };
    },
    bindGraphicsSettings({ quality, shadows, onQualityChange, onShadowsChange }) {
      const qualitySelect = document.querySelector("#graphics-quality");
      const shadowsToggle = document.querySelector("#graphics-shadows");
      qualitySelect.value = quality;
      shadowsToggle.checked = shadows;
      qualitySelect.addEventListener("change", () => onQualityChange(qualitySelect.value));
      shadowsToggle.addEventListener("change", () => onShadowsChange(shadowsToggle.checked));
    },
  };
}
