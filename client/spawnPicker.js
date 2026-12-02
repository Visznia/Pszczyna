// Stored as geographic coordinates: local x/z depend on the map origin, which
// changes whenever the set of exported OSM files changes.
const savedSpawnKey = "pszczyna.startPoint.geo";
const legacySpawnKey = "pszczyna.startPoint";
const nonDriveableWayTypes = new Set([
  "footway",
  "pedestrian",
  "cycleway",
  "steps",
  "path",
  "track",
  "bridleway",
  "corridor",
]);

export function getSavedSpawn(world) {
  localStorage.removeItem(legacySpawnKey);
  const saved = localStorage.getItem(savedSpawnKey);
  if (!saved) return world.getSpawn();

  let parsed = null;
  try {
    parsed = JSON.parse(saved);
  } catch {
    parsed = null;
  }
  const { lon, lat, heading } = parsed ?? {};
  const local = [lon, lat].every(Number.isFinite) ? world.geoToLocal(lon, lat) : null;
  const { x, z } = local ?? {};
  const bounds = world.bounds;
  const valid = local !== null &&
    [x, z, heading].every(Number.isFinite) &&
    x >= bounds.minX && x <= bounds.maxX &&
    z >= bounds.minZ && z <= bounds.maxZ;
  if (!valid) {
    console.warn("Zapisany punkt startowy jest nieprawidłowy; używam domyślnego punktu.");
    localStorage.removeItem(savedSpawnKey);
    return world.getSpawn();
  }
  return { x, z, heading };
}

export function createSpawnPicker(app, world, car) {
  app.insertAdjacentHTML("beforeend", `
    <section id="spawn-picker" aria-label="Wybór punktu startowego">
      <canvas aria-label="Mapa dróg Pszczyny"></canvas>
      <div class="spawn-picker-panel">
        <div>
          <strong>Wybierz punkt startowy</strong>
          <p id="spawn-picker-status">Kliknij drogę na mapie. Pojazd zostanie ustawiony na najbliższej jezdni.</p>
        </div>
        <div class="spawn-picker-actions">
          <button id="spawn-picker-cancel" type="button">Anuluj</button>
          <button id="spawn-picker-confirm" type="button" disabled>Ustaw start</button>
        </div>
      </div>
    </section>
  `);

  const overlay = app.querySelector("#spawn-picker");
  const canvas = overlay.querySelector("canvas");
  const context = canvas.getContext("2d");
  const status = overlay.querySelector("#spawn-picker-status");
  const confirmButton = overlay.querySelector("#spawn-picker-confirm");
  const cancelButton = overlay.querySelector("#spawn-picker-cancel");
  const mapData = world.getMapData();
  const mapBounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
  for (const way of mapData.ways) {
    if (nonDriveableWayTypes.has(way.type)) continue;
    for (const point of way.points) {
      const local = world.geoToLocal(point.lon, point.lat);
      mapBounds.minX = Math.min(mapBounds.minX, local.x);
      mapBounds.maxX = Math.max(mapBounds.maxX, local.x);
      mapBounds.minZ = Math.min(mapBounds.minZ, local.z);
      mapBounds.maxZ = Math.max(mapBounds.maxZ, local.z);
    }
  }
  if (!Number.isFinite(mapBounds.minX) || !Number.isFinite(mapBounds.minZ)) {
    throw new Error("Nie można wyznaczyć zasięgu dróg dla mapy wyboru startu");
  }
  const { minX, maxX, minZ, maxZ } = mapBounds;
  let selected = null;
  let currentSpawn = null;
  let transform = null;

  function drawMarker(point, heading, color, radius) {
    const x = transform.offsetX + (point.x - minX) * transform.scale;
    const y = transform.offsetY + (point.z - minZ) * transform.scale;
    context.beginPath();
    context.arc(x, y, radius, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    context.strokeStyle = "#101820";
    context.lineWidth = 2;
    context.stroke();
    context.save();
    context.translate(x, y);
    context.rotate(Math.atan2(-Math.cos(heading), -Math.sin(heading)));
    context.beginPath();
    context.moveTo(radius + 8, 0);
    context.lineTo(-radius, -radius * 0.7);
    context.lineTo(-radius * 0.45, 0);
    context.lineTo(-radius, radius * 0.7);
    context.closePath();
    context.fillStyle = color;
    context.fill();
    context.restore();
  }

  function draw() {
    if (!overlay.classList.contains("open")) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    const padding = 36;
    const width = Math.max(maxX - minX, 1);
    const height = Math.max(maxZ - minZ, 1);
    const scale = Math.min((rect.width - padding * 2) / width, (rect.height - padding * 2) / height);
    transform = {
      scale,
      offsetX: (rect.width - width * scale) / 2,
      offsetY: (rect.height - height * scale) / 2,
    };

    context.lineCap = "round";
    context.lineJoin = "round";
    for (const way of mapData.ways) {
      if (way.points.length < 2) continue;
      const major = ["motorway", "trunk", "primary", "secondary", "tertiary"].includes(way.type);
      context.beginPath();
      way.points.forEach((point, index) => {
        const local = world.geoToLocal(point.lon, point.lat);
        const x = transform.offsetX + (local.x - minX) * scale;
        const y = transform.offsetY + (local.z - minZ) * scale;
        if (index === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      });
      context.strokeStyle = major ? "#8faaa9" : "#596b72";
      context.lineWidth = major ? 2 : 1;
      context.stroke();
    }

    if (currentSpawn) drawMarker(currentSpawn, currentSpawn.heading, "#d4dde0", 5);
    if (selected) drawMarker(selected, selected.heading, "#88e0b0", 7);
  }

  function close() {
    overlay.classList.remove("open");
    overlay.setAttribute("aria-hidden", "true");
  }

  function open() {
    selected = null;
    currentSpawn = {
      x: car.resetPosition.x,
      z: car.resetPosition.z,
      heading: car.resetHeading,
    };
    confirmButton.disabled = true;
    status.textContent = "Kliknij drogę na mapie. Pojazd zostanie ustawiony na najbliższej jezdni.";
    overlay.classList.add("open");
    overlay.setAttribute("aria-hidden", "false");
    requestAnimationFrame(draw);
  }

  function stopGameKey(event) {
    if (!overlay.classList.contains("open")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.code === "Escape" && event.type === "keydown") close();
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (!transform) return;
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left - transform.offsetX) / transform.scale + minX;
    const z = (event.clientY - rect.top - transform.offsetY) / transform.scale + minZ;
    const snapDistance = Math.max(50, 3 / transform.scale);
    selected = world.getNearestDriveablePosition(x, z, snapDistance);
    if (!selected) {
      status.textContent = `Nie znaleziono drogi w pobliżu (maks. ${Math.round(snapDistance)} m). Kliknij bliżej jezdni.`;
      confirmButton.disabled = true;
    } else {
      status.textContent = `Punkt dopasowany do drogi, ${Math.round(selected.distance)} m od wskazania.`;
      confirmButton.disabled = false;
    }
    draw();
  });

  app.querySelector("#start-position-toggle").addEventListener("click", () => {
    document.querySelector("#graphics-settings").classList.remove("open");
    document.querySelector("#graphics-settings-toggle").setAttribute("aria-expanded", "false");
    open();
  });
  cancelButton.addEventListener("click", close);
  confirmButton.addEventListener("click", () => {
    if (!selected) return;
    car.setSpawn(selected);
    const { lon, lat } = world.localToGeo(selected.x, selected.z);
    localStorage.setItem(savedSpawnKey, JSON.stringify({ lon, lat, heading: selected.heading }));
    close();
  });
  window.addEventListener("resize", draw);
  window.addEventListener("keydown", stopGameKey, true);
  window.addEventListener("keyup", stopGameKey, true);

  return {
    isOpen: () => overlay.classList.contains("open"),
  };
}
