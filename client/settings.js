/**
 * Player settings: a declarative schema (rendered by the HUD) and a store that validates,
 * persists (one JSON entry in localStorage) and broadcasts changes. Graphics options marked
 * `preset` are filled in by the quality preset; changing one of them by hand switches the
 * preset to "custom".
 */

export const SETTINGS_STORAGE_KEY = "pszczyna.settings";

/** Settings keys a quality preset controls, with the matching field of a preset in game.json. */
export const PRESET_FIELDS = {
  renderScale: "renderScale",
  shadowMapSize: "shadowMapSize",
  shadowSoftness: "shadowRadius",
  treeDensity: "treeDensity",
  treeShadows: "treeShadows",
  grassDensity: "grassDensity",
  ao: "ao",
  aoSamples: "aoSamples",
  bloom: "bloom",
};

const PRESET_FALLBACKS = {
  renderScale: 1,
  shadowMapSize: 2048,
  shadowSoftness: 3,
  treeDensity: 0.65,
  treeShadows: false,
  grassDensity: 70,
  ao: true,
  aoSamples: 12,
  bloom: true,
};

export function presetValues(preset = {}) {
  const values = {};
  for (const [key, field] of Object.entries(PRESET_FIELDS)) values[key] = preset[field] ?? PRESET_FALLBACKS[key];
  return values;
}

const percent = (value) => `${Math.round(value * 100)}%`;
const times = (value) => `×${value.toFixed(2).replace(".", ",")}`;
const kilometres = (value) => `${(value / 1000).toFixed(1).replace(".", ",")} km`;
const metres = (value) => `${Math.round(value)} m`;
const clock = (value) => {
  const minutes = Math.floor(value * 60) % (24 * 60);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
};

/**
 * Sections → items. `default` values come from game.json where the game already had one;
 * game.json "settings" can override any item's `default`, `min`, `max`, `step` or `options`
 * by key (e.g. `"settings": { "trafficDensity": { "default": 0.5 } }`).
 */
export function createSettingsSchema(gameConfig = {}) {
  const schema = buildSettingsSchema(gameConfig);
  const overrides = gameConfig.settings ?? {};
  for (const section of schema) {
    for (const item of section.items) {
      const override = item.key ? overrides[item.key] : null;
      if (!override || typeof override !== "object") continue;
      for (const field of ["default", "min", "max", "step", "options"]) {
        if (override[field] !== undefined) item[field] = override[field];
      }
    }
  }
  return schema;
}

function buildSettingsSchema(gameConfig) {
  const graphics = gameConfig.graphics ?? {};
  const camera = gameConfig.camera ?? {};
  const carConfig = gameConfig.car ?? {};
  const presets = graphics.qualityPresets ?? {};
  const defaultQuality = presets[graphics.defaultQuality] ? graphics.defaultQuality : Object.keys(presets)[0] ?? "custom";
  const preset = presetValues(presets[defaultQuality]);
  const minDistance = graphics.minRenderDistance ?? 600;
  const maxDistance = graphics.maxRenderDistance ?? 4000;
  const qualityLabels = { low: "Niska — płynniejsza", medium: "Średnia — zalecana", high: "Wysoka — więcej detali" };

  return [
    {
      id: "graphics",
      title: "Grafika",
      items: [
        {
          key: "quality",
          label: "Preset jakości",
          type: "select",
          default: defaultQuality,
          options: [
            ...Object.keys(presets).map((name) => [name, qualityLabels[name] ?? name]),
            ["custom", "Własne ustawienia"],
          ],
          hint: "Preset ustawia opcje oznaczone kropką; zmiana którejś z nich przełącza na „Własne”.",
        },
        { heading: "Obraz" },
        { key: "renderScale", label: "Rozdzielczość renderowania", type: "range", min: 0.4, max: 1.5, step: 0.05, default: preset.renderScale, format: percent, preset: true },
        { key: "antialiasing", label: "Wygładzanie krawędzi (SMAA)", type: "checkbox", default: true },
        {
          key: "fpsLimit",
          label: "Limit klatek",
          type: "select",
          default: 0,
          options: [[0, "Bez limitu (V-Sync)"], [30, "30 FPS"], [45, "45 FPS"], [60, "60 FPS"], [90, "90 FPS"], [120, "120 FPS"]],
        },
        {
          key: "toneMapping",
          label: "Mapowanie tonów",
          type: "select",
          default: "aces",
          options: [["aces", "ACES Filmic — kontrastowe"], ["agx", "AgX — naturalne"], ["neutral", "Neutral — wierne kolory"], ["reinhard", "Reinhard — miękkie"]],
        },
        { key: "exposure", label: "Jasność (ekspozycja)", type: "range", min: 0.5, max: 2, step: 0.05, default: graphics.exposure ?? 1.15, format: times },
        { heading: "Cienie" },
        { key: "shadows", label: "Cienie w czasie rzeczywistym", type: "checkbox", default: graphics.defaultShadows ?? true },
        {
          key: "shadowMapSize",
          label: "Rozdzielczość cieni",
          type: "select",
          default: preset.shadowMapSize,
          options: [[512, "512 px"], [1024, "1024 px"], [2048, "2048 px"], [4096, "4096 px"]],
          preset: true,
        },
        { key: "shadowSoftness", label: "Miękkość cieni", type: "range", min: 1, max: 12, step: 0.5, default: preset.shadowSoftness, format: (value) => value.toFixed(1).replace(".", ","), preset: true },
        { key: "shadowDistance", label: "Zasięg cieni", type: "range", min: 25, max: 120, step: 5, default: 45, format: metres, hint: "Większy zasięg = cienie dalej od auta, ale mniej ostre." },
        { key: "treeShadows", label: "Cienie drzew", type: "checkbox", default: preset.treeShadows, preset: true },
        { heading: "Efekty" },
        { key: "ao", label: "Okluzja otoczenia (GTAO)", type: "checkbox", default: preset.ao, preset: true },
        {
          key: "aoSamples",
          label: "Jakość okluzji",
          type: "select",
          default: preset.aoSamples,
          options: [[4, "Bardzo niska (4)"], [8, "Niska (8)"], [12, "Średnia (12)"], [16, "Wysoka (16)"], [24, "Ultra (24)"]],
          preset: true,
        },
        { key: "bloom", label: "Poświata świateł (bloom)", type: "checkbox", default: preset.bloom, preset: true },
        { key: "bloomStrength", label: "Siła poświaty", type: "range", min: 0, max: 2.5, step: 0.05, default: 1, format: times },
        { heading: "Szczegóły i zasięg" },
        { key: "renderDistance", label: "Zasięg renderowania", type: "range", min: minDistance, max: maxDistance, step: 100, default: Math.min(Math.max(graphics.renderDistance ?? camera.far ?? 2500, minDistance), maxDistance), format: kilometres },
        { key: "fogStart", label: "Początek mgły", type: "range", min: 0.1, max: 0.9, step: 0.02, default: graphics.fogStartRatio ?? 0.42, format: percent, hint: "Część zasięgu renderowania, od której zaczyna się mgła odległości." },
        { key: "treeDensity", label: "Gęstość drzew", type: "range", min: 0.1, max: 1, step: 0.05, default: preset.treeDensity, format: percent, preset: true },
        { key: "grassDensity", label: "Gęstość kępek trawy", type: "range", min: 0, max: 110, step: 5, default: preset.grassDensity, format: (value) => (value === 0 ? "wył." : String(value)), preset: true },
      ],
    },
    {
      id: "world",
      title: "Świat",
      items: [
        { key: "hours", label: "Pora dnia", type: "range", min: 0, max: 23.75, step: 0.25, default: graphics.startHour ?? 13, format: clock },
        { key: "timeFlow", label: "Upływ czasu", type: "checkbox", default: false },
        {
          key: "dayLength",
          label: "Długość doby",
          type: "select",
          default: 24,
          options: [[6, "6 minut"], [12, "12 minut"], [24, "24 minuty"], [48, "48 minut"], [96, "96 minut"], [1440, "Czas rzeczywisty"]],
        },
        {
          key: "weather",
          label: "Pogoda",
          type: "select",
          default: "clear",
          options: [["clear", "Bezchmurnie"], ["cloudy", "Pochmurno"], ["rain", "Deszcz"], ["fog", "Mgła"]],
        },
        { key: "morningMist", label: "Poranne mgły", type: "checkbox", default: graphics.morningMist ?? true },
        {
          key: "season",
          label: "Pora roku",
          type: "select",
          default: "summer",
          options: [["auto", "Według daty"], ["spring", "Wiosna"], ["summer", "Lato"], ["autumn", "Jesień"], ["winter", "Zima"]],
        },
        { heading: "Życie" },
        { key: "trafficDensity", label: "Ruch uliczny", type: "range", min: 0, max: 2, step: 0.1, default: 1, format: percent, hint: "Auta jeżdżą po drogach z OSM z pierwszeństwem i zasadą prawej ręki; nocą jest ich mniej." },
        { key: "parkedDensity", label: "Zaparkowane auta", type: "range", min: 0, max: 1, step: 0.05, default: 1, format: percent, hint: "Przy ulicach osiedlowych i na parkingach z OSM." },
        { key: "pedestrianDensity", label: "Przechodnie", type: "range", min: 0, max: 2, step: 0.1, default: 1, format: percent, hint: "Na chodnikach i ścieżkach; mniej nocą i w deszczu." },
        { key: "wildlife", label: "Ptaki i kaczki", type: "checkbox", default: true },
      ],
    },
    {
      id: "camera",
      title: "Kamera",
      items: [
        {
          key: "cameraMode",
          label: "Widok (klawisz C)",
          type: "select",
          default: "chase",
          options: [["chase", "Zza samochodu"], ["far", "Daleki pościg"], ["hood", "Z maski"]],
        },
        { key: "fieldOfView", label: "Pole widzenia", type: "range", min: 45, max: 95, step: 1, default: camera.fieldOfView ?? 60, format: (value) => `${value}°` },
        { key: "speedFov", label: "Poszerzanie widoku przy prędkości", type: "range", min: 0, max: 20, step: 1, default: camera.speedFov ?? 7, format: (value) => (value === 0 ? "wył." : `+${value}°`) },
        { key: "cameraDistance", label: "Odległość kamery (kółko myszy)", type: "range", min: camera.minDistance ?? 5, max: camera.maxDistance ?? 18, step: camera.zoomStep ?? 0.5, default: camera.distance ?? 9, format: metres },
        { key: "cameraHeight", label: "Wysokość kamery", type: "range", min: 1.5, max: 10, step: 0.1, default: camera.height ?? 4.2, format: (value) => `${value.toFixed(1).replace(".", ",")} m` },
        { key: "cameraSmoothing", label: "Bezwładność kamery", type: "range", min: 0, max: 1, step: 0.05, default: camera.smoothing ?? 0.5, format: percent, hint: "0% — kamera sztywno przy aucie, 100% — mocno opóźniona." },
      ],
    },
    {
      id: "driving",
      title: "Jazda",
      items: [
        { key: "enginePower", label: "Moc silnika", type: "range", min: 0.5, max: 2.5, step: 0.05, default: 1, format: times },
        { key: "tireGrip", label: "Przyczepność opon", type: "range", min: 0.5, max: 1.6, step: 0.05, default: 1, format: times },
        { key: "brakeStrength", label: "Siła hamulców", type: "range", min: 0.5, max: 1.5, step: 0.05, default: 1, format: times },
        { key: "steeringSpeed", label: "Szybkość skrętu kierownicy", type: "range", min: 0.5, max: 2, step: 0.05, default: 1, format: times },
        { key: "steeringReturn", label: "Samocentrowanie kierownicy", type: "range", min: 0.5, max: 2, step: 0.05, default: 1, format: times },
        { key: "handbrakeSlide", label: "Poślizg na ręcznym", type: "range", min: 0, max: 1, step: 0.05, default: 0.7, format: percent, hint: "Siła ręcznego na tylnych kołach. 0% — tylko hamuje, od ok. 40% blokuje tył, który wtedy ślizga się bokiem." },
        { key: "countersteerAssist", label: "Asysta kontry", type: "range", min: 0, max: 1, step: 0.05, default: carConfig.countersteerAssist ?? 1, format: percent, hint: "W poślizgu przednie koła same ustawiają się w kierunku jazdy, a strzałki skręcają względem tego; chroni też przed obrotem. 0% — kontra tylko ręcznie." },
        { key: "driveBias", label: "Napęd na tył", type: "range", min: 0, max: 1, step: 0.05, default: carConfig.rearDriveShare ?? 0.85, format: percent, hint: "Udział tylnej osi w napędzie. Więcej — łatwiej o poślizg na gazie w zakręcie; 0% — napęd na przód." },
        { key: "absAssist", label: "ABS", type: "checkbox", default: true, hint: "Przy mocnym hamowaniu koła nie blokują się: droga hamowania jest krótsza, a auto da się dalej skręcać." },
        { key: "stabilityAssist", label: "Asystent stabilności (ESP)", type: "checkbox", default: false, hint: "Pozwala na niewielki poślizg, większy hamuje i odcina część mocy; ręczny nadal pozwala na poślizg." },
        {
          key: "speedLimiter",
          label: "Ogranicznik prędkości",
          type: "select",
          default: 0,
          options: [[0, "Wyłączony"], [30, "30 km/h"], [50, "50 km/h"], [70, "70 km/h"], [90, "90 km/h"], [110, "110 km/h"]],
        },
        { key: "bodyMotion", label: "Przechyły nadwozia", type: "range", min: 0, max: 2, step: 0.1, default: 1, format: percent },
      ],
    },
    {
      id: "interface",
      title: "Interfejs",
      items: [
        { key: "units", label: "Jednostki prędkości", type: "select", default: "kmh", options: [["kmh", "km/h"], ["mph", "mph"]] },
        { key: "uiScale", label: "Skala interfejsu", type: "range", min: 0.7, max: 1.5, step: 0.05, default: 1, format: percent },
        { key: "showHud", label: "Interfejs widoczny (klawisz H)", type: "checkbox", default: true },
        { key: "showSpeedometer", label: "Prędkościomierz", type: "checkbox", default: true },
        { key: "showSpeedLimit", label: "Znak ograniczenia prędkości", type: "checkbox", default: true },
        { key: "showFps", label: "Licznik FPS", type: "checkbox", default: true },
        { key: "showMinimap", label: "Minimapa", type: "checkbox", default: true },
        { key: "minimapRange", label: "Zasięg minimapy", type: "range", min: 200, max: 1500, step: 20, default: gameConfig.minimap?.rangeMeters ?? 520, format: metres },
        { key: "minimapRotate", label: "Obracaj minimapę z autem", type: "checkbox", default: false },
        { key: "showLocation", label: "Nazwa lokalizacji", type: "checkbox", default: true },
        { key: "showControls", label: "Podpowiedź sterowania", type: "checkbox", default: true },
      ],
    },
  ];
}

/** Old per-option localStorage keys, read once when no combined settings exist yet. */
const LEGACY_KEYS = {
  quality: "pszczyna.graphics.quality",
  shadows: "pszczyna.graphics.shadows",
  renderDistance: "pszczyna.graphics.renderDistance",
  hours: "pszczyna.environment.hours",
  timeFlow: "pszczyna.environment.timeFlow",
  weather: "pszczyna.environment.weather",
};

export function createSettingsStore(schema, { storage = globalThis.localStorage, presets = {} } = {}) {
  const items = new Map();
  for (const section of schema) {
    for (const item of section.items) if (item.key) items.set(item.key, item);
  }
  const defaults = Object.fromEntries([...items].map(([key, item]) => [key, item.default]));
  const values = { ...defaults };
  const listeners = new Set();

  function sanitize(item, value) {
    if (item.type === "checkbox") {
      if (typeof value === "string") return value === "true";
      return Boolean(value);
    }
    if (item.type === "range") {
      const number = Number(value);
      if (value === null || value === "" || !Number.isFinite(number)) return item.default;
      return Math.min(item.max, Math.max(item.min, number));
    }
    if (item.type === "select") {
      const option = item.options.find(([optionValue]) => String(optionValue) === String(value));
      return option ? option[0] : item.default;
    }
    return value;
  }

  function applyPreset(name) {
    const preset = presets[name];
    if (!preset) return [];
    const changed = [];
    for (const [key, value] of Object.entries(presetValues(preset))) {
      if (!items.has(key)) continue;
      const next = sanitize(items.get(key), value);
      if (values[key] !== next) {
        values[key] = next;
        changed.push(key);
      }
    }
    return changed;
  }

  function read() {
    let saved = null;
    try {
      saved = JSON.parse(storage?.getItem(SETTINGS_STORAGE_KEY) ?? "null");
    } catch {
      saved = null;
    }
    if (!saved || typeof saved !== "object") {
      saved = {};
      for (const [key, legacyKey] of Object.entries(LEGACY_KEYS)) {
        const value = storage?.getItem(legacyKey);
        if (value !== null && value !== undefined) saved[key] = value;
      }
    }
    for (const [key, value] of Object.entries(saved)) {
      if (items.has(key)) values[key] = sanitize(items.get(key), value);
    }
    // A named preset always defines its options (also picks up edits of game.json).
    if (values.quality !== "custom") applyPreset(values.quality);
  }

  function save() {
    try {
      storage?.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(values));
    } catch {
      // Private mode or full storage: settings simply do not persist.
    }
  }

  function notify(keys, source) {
    for (const key of keys) for (const listener of listeners) listener(key, values[key], source);
  }

  read();

  return {
    schema,
    get(key) {
      if (!items.has(key)) throw new Error(`Nieznane ustawienie: ${key}`);
      return values[key];
    },
    all() {
      return { ...values };
    },
    item(key) {
      return items.get(key);
    },
    /**
     * Changes one option. `source` is passed on to listeners (e.g. "flow" for the clock
     * advancing on its own, so the environment is not reset on every tick).
     */
    set(key, value, source = "user") {
      const item = items.get(key);
      if (!item) throw new Error(`Nieznane ustawienie: ${key}`);
      const next = sanitize(item, value);
      if (values[key] === next) return;
      values[key] = next;
      const changed = [key];
      if (key === "quality") changed.push(...applyPreset(next));
      else if (item.preset && values.quality !== "custom") {
        values.quality = "custom";
        changed.push("quality");
      }
      save();
      notify(changed, source);
    },
    reset() {
      Object.assign(values, defaults);
      if (values.quality !== "custom") applyPreset(values.quality);
      save();
      notify([...items.keys()], "reset");
    },
    /** `listener(key, value, source)` for every change. Returns an unsubscribe function. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
