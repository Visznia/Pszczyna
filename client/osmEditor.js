export function createOsmEditor(app) {
  app.insertAdjacentHTML("beforeend", `
    <section id="osm-editor" aria-label="Graficzny edytor plików OSM">
      <header class="osm-editor-header">
        <div><strong>Edytor mapy OSM</strong><span id="osm-editor-file-name">Wybierz plik</span></div>
        <button id="osm-editor-close" type="button">Zamknij</button>
      </header>
      <div class="osm-editor-toolbar">
        <select id="osm-editor-file" aria-label="Plik OSM"></select>
        <button id="osm-editor-upload" type="button">Otwórz z dysku</button>
        <button class="osm-tool active" data-tool="select" type="button">Wskaźnik</button>
        <button class="osm-tool" data-tool="node" type="button">Dodaj węzeł</button>
        <button class="osm-tool" data-tool="way" type="button">Rysuj linię</button>
        <button id="osm-editor-fit" type="button">Dopasuj</button>
        <button id="osm-editor-undo" type="button" disabled>Cofnij</button>
        <button id="osm-editor-redo" type="button" disabled>Ponów</button>
        <button id="osm-editor-delete" type="button">Usuń zaznaczenie</button>
        <button id="osm-editor-download" type="button">Pobierz</button>
        <button id="osm-editor-save" type="button" class="osm-editor-primary">Zapisz</button>
        <input id="osm-editor-file-input" type="file" accept=".osm,application/xml,text/xml" hidden />
      </div>
      <div class="osm-editor-workspace">
        <div class="osm-editor-map-wrap">
          <canvas id="osm-editor-map" aria-label="Mapa do edycji"></canvas>
          <div id="osm-editor-map-status">Ładowanie mapy...</div>
        </div>
        <aside class="osm-editor-properties">
          <strong>Właściwości</strong>
          <div id="osm-editor-selection">Nic nie zaznaczono</div>
          <div id="osm-object-details"></div>
          <label class="osm-property-search">Znajdź obiekt
            <input id="osm-object-search" type="search" placeholder="nazwa, ID, klucz lub wartość" />
          </label>
          <div id="osm-object-results"></div>
          <div class="osm-tag-heading"><strong>Znaczniki</strong><button id="osm-tag-add" type="button">Dodaj</button></div>
          <div id="osm-tag-list"></div>
        </aside>
      </div>
      <footer class="osm-editor-status" id="osm-editor-status" aria-live="polite">Gotowy.</footer>
    </section>
  `);

  const editor = app.querySelector("#osm-editor");
  const fileSelect = app.querySelector("#osm-editor-file");
  const fileInput = app.querySelector("#osm-editor-file-input");
  const canvas = app.querySelector("#osm-editor-map");
  const context = canvas.getContext("2d");
  const status = app.querySelector("#osm-editor-status");
  const mapStatus = app.querySelector("#osm-editor-map-status");
  const fileName = app.querySelector("#osm-editor-file-name");
  const selectionLabel = app.querySelector("#osm-editor-selection");
  const tagList = app.querySelector("#osm-tag-list");
  const objectDetails = app.querySelector("#osm-object-details");
  const objectSearch = app.querySelector("#osm-object-search");
  const objectResults = app.querySelector("#osm-object-results");

  let xmlDocument = null;
  let nodes = new Map();
  let ways = [];
  let relations = [];
  let spatialGrid = new Map();
  let screenNodes = new Map();
  let undoStack = [];
  let redoStack = [];
  let currentName = "";
  let isDirty = false;
  let tool = "select";
  let selected = null;
  let newWay = null;
  let transform = null;
  let dragNodeId = null;
  let dragHistoryPushed = false;
  let pan = null;
  let mapBounds = null;
  let mapCenter = null;
  let mapLonScale = 1;

  function setStatus(message, type = "") {
    status.textContent = message;
    status.className = `osm-editor-status${type ? ` ${type}` : ""}`;
  }

  function parseDocument(text) {
    const parsed = new DOMParser().parseFromString(text, "application/xml");
    if (parsed.querySelector("parsererror")) throw new Error(parsed.querySelector("parsererror").textContent.trim());
    if (parsed.documentElement?.localName !== "osm") throw new Error("Element główny dokumentu musi mieć nazwę <osm>");

    nodes = new Map();
    for (const element of parsed.querySelectorAll("osm > node")) {
      nodes.set(element.getAttribute("id"), {
        element,
        lat: Number(element.getAttribute("lat")),
        lon: Number(element.getAttribute("lon")),
      });
    }
    ways = [...parsed.querySelectorAll("osm > way")].map((element) => ({
      element,
      id: element.getAttribute("id"),
      refs: [...element.querySelectorAll(":scope > nd")].map((nd) => nd.getAttribute("ref")),
    }));
    relations = [...parsed.querySelectorAll("osm > relation")].map((element) => ({
      element,
      id: element.getAttribute("id"),
    }));
    mapBounds = calculateBounds();
    mapCenter = {
      lon: (mapBounds.minLon + mapBounds.maxLon) / 2,
      lat: (mapBounds.minLat + mapBounds.maxLat) / 2,
    };
    mapLonScale = Math.cos(mapCenter.lat * Math.PI / 180);
    transform = null;
    return parsed;
  }

  function calculateBounds() {
    const lons = [];
    const lats = [];
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const node of nodes.values()) {
      if (Number.isFinite(node.lon) && Number.isFinite(node.lat)) {
        minLon = Math.min(minLon, node.lon);
        maxLon = Math.max(maxLon, node.lon);
        minLat = Math.min(minLat, node.lat);
        maxLat = Math.max(maxLat, node.lat);
      }
    }
    if (!Number.isFinite(minLon)) return { minLon: 0, maxLon: 1, minLat: 0, maxLat: 1 };
    return { minLon, maxLon, minLat, maxLat };
  }

  function fitTransform(width, height) {
    const b = mapBounds;
    const padding = 42;
    const lonScale = Math.cos(((b.minLat + b.maxLat) / 2) * Math.PI / 180);
    const xSize = Math.max((b.maxLon - b.minLon) * lonScale, 0.00001);
    const ySize = Math.max(b.maxLat - b.minLat, 0.00001);
    transform = {
      scale: Math.min((width - padding * 2) / xSize, (height - padding * 2) / ySize),
      offsetX: 0,
      offsetY: 0,
    };
    transform.offsetX = (width - xSize * transform.scale) / 2 -
      (b.minLon - (b.minLon + b.maxLon) / 2) * lonScale * transform.scale;
    transform.offsetY = (height - ySize * transform.scale) / 2 -
      ((b.minLat - (b.minLat + b.maxLat) / 2)) * transform.scale;
  }

  function toScreen(node) {
    return {
      x: transform.offsetX + (node.lon - mapCenter.lon) * mapLonScale * transform.scale,
      y: transform.offsetY - (node.lat - mapCenter.lat) * transform.scale,
    };
  }

  function fromScreen(x, y) {
    return {
      lon: mapCenter.lon + (x - transform.offsetX) / (mapLonScale * transform.scale),
      lat: mapCenter.lat - (y - transform.offsetY) / transform.scale,
    };
  }

  function rebuildSpatialGrid() {
    spatialGrid = new Map();
    screenNodes = new Map();
    const rect = canvas.getBoundingClientRect();
    for (const [id, node] of nodes) {
      const point = toScreen(node);
      screenNodes.set(id, point);
      if (point.x < -20 || point.x > rect.width + 20 ||
        point.y < -20 || point.y > rect.height + 20) continue;
      const gx = Math.floor(point.x / 64);
      const gy = Math.floor(point.y / 64);
      const key = `${gx},${gy}`;
      if (!spatialGrid.has(key)) spatialGrid.set(key, []);
      spatialGrid.get(key).push({ id, node, point });
    }
  }

  function draw() {
    if (!editor.classList.contains("open") || !nodes.size) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    if (!transform) fitTransform(rect.width, rect.height);
    rebuildSpatialGrid();
    context.lineJoin = "round";
    context.lineCap = "round";

    for (const way of ways) {
      const points = way.refs.map((id) => nodes.get(id)).filter(Boolean).map(toScreen);
      if (points.length < 2) continue;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const point of points) {
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minY = Math.min(minY, point.y);
        maxY = Math.max(maxY, point.y);
      }
      const visible = maxX >= -20 && minX <= rect.width + 20 &&
        maxY >= -20 && minY <= rect.height + 20;
      if (!visible) continue;
      context.beginPath();
      points.forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y));
      context.strokeStyle = way.element === selected?.element ? "#79d7ff" : "#d9c78f";
      context.lineWidth = way.element === selected?.element ? 5 : 3;
      context.stroke();
      context.strokeStyle = "#0d151c";
      context.lineWidth = 1;
      context.stroke();
    }

    const nodeStep = nodes.size > 8000 ? Math.ceil(nodes.size / 8000) : 1;
    let nodeIndex = 0;
    for (const [id, node] of nodes) {
      const point = toScreen(node);
      const isSelected = selected?.kind === "node" && selected.id === id;
      if (nodeIndex++ % nodeStep !== 0 && !isSelected) continue;
      if (point.x < -10 || point.x > rect.width + 10 || point.y < -10 || point.y > rect.height + 10) continue;
      context.beginPath();
      context.arc(point.x, point.y, isSelected ? 7 : 4.5, 0, Math.PI * 2);
      context.fillStyle = isSelected ? "#ffcc66" : "#55a7ef";
      context.fill();
      context.strokeStyle = "#081018";
      context.lineWidth = 2;
      context.stroke();
    }

    if (newWay?.length) {
      context.beginPath();
      newWay.forEach((id, index) => {
        const point = toScreen(nodes.get(id));
        index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y);
      });
      context.strokeStyle = "#72e2a5";
      context.lineWidth = 3;
      context.setLineDash([7, 5]);
      context.stroke();
      context.setLineDash([]);
    }
  }

  function nearestNode(x, y, threshold = 12) {
    let nearest = null;
    let distance = threshold;
    const gx = Math.floor(x / 64);
    const gy = Math.floor(y / 64);
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        for (const candidate of spatialGrid.get(`${gx + ox},${gy + oy}`) ?? []) {
          const current = Math.hypot(candidate.point.x - x, candidate.point.y - y);
          if (current < distance) {
            nearest = { id: candidate.id, node: candidate.node };
            distance = current;
          }
        }
      }
    }
    return nearest;
  }

  function nearestWay(x, y) {
    let nearest = null;
    let distance = 10;
    for (const way of ways) {
      for (let index = 1; index < way.refs.length; index++) {
        const a = nodes.get(way.refs[index - 1]);
        const b = nodes.get(way.refs[index]);
        if (!a || !b) continue;
        const pa = toScreen(a);
        const pb = toScreen(b);
        const dx = pb.x - pa.x;
        const dy = pb.y - pa.y;
        const lengthSq = dx * dx + dy * dy;
        const t = lengthSq ? Math.max(0, Math.min(1, ((x - pa.x) * dx + (y - pa.y) * dy) / lengthSq)) : 0;
        const px = pa.x + t * dx;
        const py = pa.y + t * dy;
        const current = Math.hypot(x - px, y - py);
        if (current < distance) {
          nearest = way;
          distance = current;
        }
      }
    }
    return nearest;
  }

  function tagsFor(element) {
    return [...element.querySelectorAll(":scope > tag")].map((tag) => ({
      key: tag.getAttribute("k"),
      value: tag.getAttribute("v"),
    }));
  }

  function refreshProperties() {
    tagList.innerHTML = "";
    objectDetails.innerHTML = "";
    if (!selected) {
      selectionLabel.textContent = "Nic nie zaznaczono";
      objectDetails.textContent = "Zaznacz węzeł lub linię na mapie.";
      return;
    }
    const element = selected.kind === "node" ? nodes.get(selected.id)?.element : selected.element;
    if (!element) return;
    selectionLabel.textContent = selected.kind === "node"
      ? `Węzeł ${selected.id}`
      : `Linia ${selected.id}`;

    if (selected.kind === "node") {
      const node = nodes.get(selected.id);
      objectDetails.innerHTML =
        `<dl><dt>Szerokość geograficzna</dt><dd><input class="osm-coordinate" data-coordinate="lat" value="${node.lat.toFixed(7)}"></dd>` +
        `<dt>Długość geograficzna</dt><dd><input class="osm-coordinate" data-coordinate="lon" value="${node.lon.toFixed(7)}"></dd></dl>`;
    } else {
      const way = ways.find((item) => item.element === selected.element);
      objectDetails.innerHTML =
        `<dl><dt>Liczba węzłów</dt><dd>${way?.refs.length ?? 0}</dd>` +
        `<dt>Rodzaj obiektu</dt><dd>way</dd></dl>`;
    }

    for (const tag of [...element.querySelectorAll(":scope > tag")]) {
      const row = document.createElement("div");
      row.className = "osm-tag-row";
      row.innerHTML =
        `<input class="osm-tag-key" value="${escapeHtml(tag.getAttribute("k") ?? "")}" aria-label="Klucz znacznika">` +
        `<input class="osm-tag-value" value="${escapeHtml(tag.getAttribute("v") ?? "")}" aria-label="Wartość znacznika">` +
        `<button type="button" class="osm-tag-remove" aria-label="Usuń znacznik">×</button>`;
      const keyField = row.querySelector(".osm-tag-key");
      const valueField = row.querySelector(".osm-tag-value");
      keyField.addEventListener("change", () => {
        pushHistory();
        tag.setAttribute("k", keyField.value.trim());
        markDirty();
      });
      valueField.addEventListener("change", () => {
        pushHistory();
        tag.setAttribute("v", valueField.value);
        markDirty();
      });
      row.querySelector(".osm-tag-remove").addEventListener("click", () => {
        pushHistory();
        tag.remove();
        markDirty();
        refreshProperties();
      });
      tagList.appendChild(row);
    }

    objectDetails.querySelectorAll(".osm-coordinate").forEach((input) => {
      input.addEventListener("change", () => {
        const node = nodes.get(selected.id);
        if (!node) return;
        const value = Number(input.value);
        if (!Number.isFinite(value)) return;
        pushHistory();
        if (input.dataset.coordinate === "lat") {
          node.lat = value;
          node.element.setAttribute("lat", value.toFixed(7));
        } else {
          node.lon = value;
          node.element.setAttribute("lon", value.toFixed(7));
        }
        mapBounds = calculateBounds();
        markDirty();
        draw();
      });
    });
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;",
    })[character]);
  }

  function markDirty() {
    isDirty = true;
    fileName.textContent = `${currentName || "nowa-mapa.osm"} *`;
    updateHistoryButtons();
  }

  function serializedDocument() {
    return xmlDocument ? new XMLSerializer().serializeToString(xmlDocument) : "";
  }

  function pushHistory() {
    if (!xmlDocument) return;
    undoStack.push(serializedDocument());
    if (undoStack.length > 40) undoStack.shift();
    redoStack = [];
    updateHistoryButtons();
  }

  function restoreSnapshot(snapshot) {
    xmlDocument = parseDocument(snapshot);
    selected = null;
    newWay = null;
    isDirty = true;
    fileName.textContent = `${currentName || "nowa-mapa.osm"} *`;
    refreshProperties();
    requestAnimationFrame(draw);
  }

  function updateHistoryButtons() {
    const undo = app.querySelector("#osm-editor-undo");
    const redo = app.querySelector("#osm-editor-redo");
    if (undo) undo.disabled = undoStack.length === 0;
    if (redo) redo.disabled = redoStack.length === 0;
  }

  function uniqueId() {
    let id = -1;
    while (nodes.has(String(id)) || ways.some((way) => way.id === String(id))) id--;
    return String(id);
  }

  function canvasPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (!transform || !nodes.size) return;
    const point = canvasPoint(event);
    let nodeHit = nearestNode(point.x, point.y);

    if (event.button === 1) {
      pan = { x: point.x, y: point.y };
      canvas.setPointerCapture(event.pointerId);
      return;
    }

    if (tool === "select") {
      if (nodeHit) {
        selected = { kind: "node", id: nodeHit.id };
        dragNodeId = nodeHit.id;
        dragHistoryPushed = false;
        canvas.setPointerCapture(event.pointerId);
      } else {
        const way = nearestWay(point.x, point.y);
        selected = way ? { kind: "way", id: way.id, element: way.element } : null;
      }
      refreshProperties();
      draw();
    } else if (tool === "node") {
      pushHistory();
      const geo = fromScreen(point.x, point.y);
      const id = uniqueId();
      const element = xmlDocument.createElement("node");
      element.setAttribute("id", id);
      element.setAttribute("lat", geo.lat.toFixed(7));
      element.setAttribute("lon", geo.lon.toFixed(7));
      xmlDocument.documentElement.appendChild(element);
      nodes.set(id, { element, lat: geo.lat, lon: geo.lon });
      selected = { kind: "node", id };
      markDirty();
      refreshProperties();
      draw();
    } else if (tool === "way") {
      if (!nodeHit) {
        pushHistory();
        const geo = fromScreen(point.x, point.y);
        const id = uniqueId();
        const element = xmlDocument.createElement("node");
        element.setAttribute("id", id);
        element.setAttribute("lat", geo.lat.toFixed(7));
        element.setAttribute("lon", geo.lon.toFixed(7));
        xmlDocument.documentElement.appendChild(element);
        nodes.set(id, { element, lat: geo.lat, lon: geo.lon });
        nodeHit = { id, node: nodes.get(id) };
      }
      if (!newWay) newWay = [];
      if (newWay[newWay.length - 1] !== nodeHit.id) newWay.push(nodeHit.id);
      markDirty();
      mapStatus.textContent = "Wybieraj węzły. Enter kończy linię.";
      draw();
    }
  });

  canvas.addEventListener("pointermove", (event) => {
    const point = canvasPoint(event);
    if (pan) {
      transform.offsetX += point.x - pan.x;
      transform.offsetY += point.y - pan.y;
      pan = point;
      draw();
      return;
    }
    if (!dragNodeId) return;
    if (!dragHistoryPushed) {
      pushHistory();
      dragHistoryPushed = true;
    }
    const geo = fromScreen(point.x, point.y);
    const node = nodes.get(dragNodeId);
    node.lon = geo.lon;
    node.lat = geo.lat;
    node.element.setAttribute("lon", geo.lon.toFixed(7));
    node.element.setAttribute("lat", geo.lat.toFixed(7));
    markDirty();
    draw();
  });

  canvas.addEventListener("pointerup", () => {
    dragNodeId = null;
    pan = null;
  });
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    if (!transform) return;
    const rect = canvas.getBoundingClientRect();
    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    const before = fromScreen(point.x, point.y);
    const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
    transform.scale *= factor;
    transform.offsetX = point.x - (before.lon - mapCenter.lon) * mapLonScale * transform.scale;
    transform.offsetY = point.y + (before.lat - mapCenter.lat) * transform.scale;
    draw();
  }, { passive: false });

  window.addEventListener("keydown", (event) => {
    if (!editor.classList.contains("open")) return;
    if (event.key === "Enter" && tool === "way" && newWay?.length >= 2) {
      event.preventDefault();
      pushHistory();
      const id = uniqueId();
      const element = xmlDocument.createElement("way");
      element.setAttribute("id", id);
      for (const ref of newWay) {
        const nd = xmlDocument.createElement("nd");
        nd.setAttribute("ref", ref);
        element.appendChild(nd);
      }
      xmlDocument.documentElement.appendChild(element);
      ways.push({ element, id, refs: [...newWay] });
      selected = { kind: "way", id, element };
      newWay = null;
      markDirty();
      mapStatus.textContent = "Linia została dodana.";
      refreshProperties();
      draw();
    }
  });

  app.querySelectorAll(".osm-tool").forEach((button) => {
    button.addEventListener("click", () => {
      app.querySelectorAll(".osm-tool").forEach((item) => item.classList.remove("active"));
      button.classList.add("active");
      tool = button.dataset.tool;
      newWay = null;
      mapStatus.textContent = tool === "select"
        ? "Wskaż obiekt. Środkowy przycisk przesuwa mapę."
        : tool === "node"
          ? "Kliknij miejsce, aby dodać węzeł."
          : "Klikaj węzły lub miejsce. Enter kończy linię.";
    });
  });

  app.querySelector("#osm-tag-add").addEventListener("click", () => {
    if (!selected) return;
    const element = selected.kind === "node" ? nodes.get(selected.id)?.element : selected.element;
    if (!element) return;
    pushHistory();
    const tag = xmlDocument.createElement("tag");
    tag.setAttribute("k", "");
    tag.setAttribute("v", "");
    element.appendChild(tag);
    markDirty();
    refreshProperties();
  });

  app.querySelector("#osm-editor-delete").addEventListener("click", () => {
    if (!selected) return;
    pushHistory();
    if (selected.kind === "node") {
      const node = nodes.get(selected.id);
      if (node) node.element.remove();
      for (const way of ways) {
        way.refs = way.refs.filter((id) => id !== selected.id);
        [...way.element.querySelectorAll(":scope > nd")]
          .filter((nd) => nd.getAttribute("ref") === selected.id)
          .forEach((nd) => nd.remove());
      }
      nodes.delete(selected.id);
    } else {
      selected.element.remove();
      ways = ways.filter((way) => way.element !== selected.element);
    }
    selected = null;
    markDirty();
    refreshProperties();
    draw();
  });

  async function loadFiles() {
    try {
      const response = await fetch("/api/osm/files");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { files } = await response.json();
      fileSelect.innerHTML = files.length
        ? files.map((name) => `<option value="${name}">${name}</option>`).join("")
        : '<option value="">Brak plików .osm</option>';
      fileSelect.value = files.includes("map.osm") ? "map.osm" : files[0] || "";
      if (fileSelect.value) await loadFile(fileSelect.value);
    } catch (error) {
      setStatus(`Nie udało się pobrać listy: ${error.message}`, "error");
    }
  }

  async function loadFile(name) {
    if (isDirty && !window.confirm("Masz niezapisane zmiany. Otworzyć inny plik?")) {
      fileSelect.value = currentName;
      return;
    }
    try {
      setStatus(`Ładowanie ${name}...`);
      const response = await fetch(`/api/osm/file?name=${encodeURIComponent(name)}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      xmlDocument = parseDocument(text);
      currentName = name;
      fileName.textContent = name;
      isDirty = false;
      selected = null;
      newWay = null;
      mapStatus.textContent = `${nodes.size} węzłów, ${ways.length} linii`;
      setStatus(`Załadowano ${name}.`);
      refreshProperties();
      requestAnimationFrame(draw);
    } catch (error) {
      setStatus(`Nie udało się otworzyć pliku: ${error.message}`, "error");
    }
  }

  fileSelect.addEventListener("change", () => fileSelect.value && loadFile(fileSelect.value));
  app.querySelector("#osm-editor-close").addEventListener("click", () => {
    if (isDirty && !window.confirm("Zamknąć edytor z niezapisanymi zmianami?")) return;
    editor.classList.remove("open");
  });
  app.querySelector("#osm-editor-upload").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    if (isDirty && !window.confirm("Masz niezapisane zmiany. Otworzyć plik z dysku?")) return;
    const text = await file.text();
    xmlDocument = parseDocument(text);
    currentName = file.name.toLowerCase().endsWith(".osm") ? file.name : `${file.name}.osm`;
    fileName.textContent = currentName;
    isDirty = true;
    selected = null;
    mapStatus.textContent = `${nodes.size} węzłów, ${ways.length} linii`;
    setStatus(`Otworzono ${file.name}. Zapisanie wyśle go na serwer.`);
    refreshProperties();
    requestAnimationFrame(draw);
  });

  app.querySelector("#osm-editor-fit").addEventListener("click", () => {
    const rect = canvas.getBoundingClientRect();
    transform = null;
    fitTransform(rect.width, rect.height);
    draw();
  });

  app.querySelector("#osm-editor-undo").addEventListener("click", () => {
    if (!undoStack.length) return;
    redoStack.push(serializedDocument());
    restoreSnapshot(undoStack.pop());
    updateHistoryButtons();
  });

  app.querySelector("#osm-editor-redo").addEventListener("click", () => {
    if (!redoStack.length) return;
    undoStack.push(serializedDocument());
    restoreSnapshot(redoStack.pop());
    updateHistoryButtons();
  });

  objectSearch.addEventListener("input", () => {
    const query = objectSearch.value.trim().toLowerCase();
    objectResults.innerHTML = "";
    if (!query) return;
    const matches = [];
    for (const [id, node] of nodes) {
      const tags = tagsFor(node.element);
      const haystack = `${id} node ${tags.map((tag) => `${tag.key} ${tag.value}`).join(" ")}`.toLowerCase();
      if (haystack.includes(query)) matches.push({ kind: "node", id, label: `Węzeł ${id}`, node });
      if (matches.length >= 30) break;
    }
    if (matches.length < 30) {
      for (const way of ways) {
        const tags = tagsFor(way.element);
        const name = tags.find((tag) => tag.key === "name")?.value;
        const haystack = `${way.id} way ${name ?? ""} ${tags.map((tag) => `${tag.key} ${tag.value}`).join(" ")}`.toLowerCase();
        if (haystack.includes(query)) matches.push({ kind: "way", id: way.id, element: way.element, label: name ? `Linia ${way.id} · ${name}` : `Linia ${way.id}` });
        if (matches.length >= 30) break;
      }
    }
    for (const match of matches) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "osm-search-result";
      button.textContent = match.label;
      button.addEventListener("click", () => {
        selected = { kind: match.kind, id: match.id, element: match.element };
        if (match.kind === "node") {
          const point = toScreen(match.node);
          transform.offsetX += canvas.getBoundingClientRect().width / 2 - point.x;
          transform.offsetY += canvas.getBoundingClientRect().height / 2 - point.y;
        }
        refreshProperties();
        draw();
      });
      objectResults.appendChild(button);
    }
  });

  app.querySelector("#osm-editor-download").addEventListener("click", () => {
    if (!xmlDocument) return;
    const text = new XMLSerializer().serializeToString(xmlDocument);
    const blob = new Blob([text], { type: "application/xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = currentName || "map.osm";
    link.click();
    URL.revokeObjectURL(url);
  });

  app.querySelector("#osm-editor-save").addEventListener("click", async () => {
    if (!xmlDocument) return;
    const name = currentName || "map.osm";
    try {
      setStatus(`Zapisywanie ${name}...`);
      const text = new XMLSerializer().serializeToString(xmlDocument);
      const response = await fetch(`/api/osm/file?name=${encodeURIComponent(name)}`, {
        method: "PUT",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: text,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      isDirty = false;
      fileName.textContent = name;
      setStatus(`Zapisano ${name}. Utworzono kopię ${result.backup}.`);
    } catch (error) {
      setStatus(`Nie udało się zapisać: ${error.message}`, "error");
    }
  });

  app.querySelector("#osm-editor-toggle").addEventListener("click", () => {
    document.querySelector("#graphics-settings").classList.remove("open");
    document.querySelector("#graphics-settings-toggle").setAttribute("aria-expanded", "false");
    editor.classList.add("open");
    if (!xmlDocument) loadFiles();
    else requestAnimationFrame(draw);
  });

  window.addEventListener("resize", draw);

  return {
    open() {
      editor.classList.add("open");
      if (!xmlDocument) loadFiles();
      else requestAnimationFrame(draw);
    },
    isOpen() {
      return editor.classList.contains("open");
    },
  };
}
