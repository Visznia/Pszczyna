import { XMLParser } from "fast-xml-parser";

/**
 * Pure OSM -> world-data conversion used by `npm run fetch-map`.
 * Kept free of file-system access so it can be unit-tested.
 */

const asArray = (value) => !value ? [] : Array.isArray(value) ? value : [value];
const tagsFor = (element) => Object.fromEntries(
  asArray(element.tag).map((tag) => [tag.k, String(tag.v)])
);

export function parseOsmXml(xmlText) {
  const osm = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" }).parse(xmlText).osm;
  if (!osm) throw new Error("Plik nie zawiera elementu <osm>");
  return osm;
}

/**
 * Merges several parsed OSM documents. Elements present in more than one file
 * are de-duplicated by id; the one with the higher `version` wins.
 */
export function mergeOsmDocuments(documents) {
  const nodes = new Map();
  const ways = new Map();
  const relations = new Map();
  let bounds = null;

  const keepNewest = (target, element, value) => {
    const id = Number(element.id);
    const existing = target.get(id);
    if (existing && Number(existing.version ?? 0) >= Number(element.version ?? 0)) return;
    target.set(id, value);
  };

  for (const osm of documents) {
    for (const box of asArray(osm.bounds)) {
      const next = {
        minlat: Number(box.minlat), minlon: Number(box.minlon),
        maxlat: Number(box.maxlat), maxlon: Number(box.maxlon),
      };
      if (![next.minlat, next.minlon, next.maxlat, next.maxlon].every(Number.isFinite)) continue;
      bounds = bounds
        ? {
            minlat: Math.min(bounds.minlat, next.minlat), minlon: Math.min(bounds.minlon, next.minlon),
            maxlat: Math.max(bounds.maxlat, next.maxlat), maxlon: Math.max(bounds.maxlon, next.maxlon),
          }
        : next;
    }
    for (const node of asArray(osm.node)) {
      if (node.action === "delete" || node.visible === "false") continue;
      keepNewest(nodes, node, {
        id: Number(node.id),
        version: Number(node.version ?? 0),
        lon: Number(node.lon),
        lat: Number(node.lat),
        tags: tagsFor(node),
      });
    }
    for (const way of asArray(osm.way)) {
      if (way.action === "delete" || way.visible === "false") continue;
      keepNewest(ways, way, {
        id: Number(way.id),
        version: Number(way.version ?? 0),
        refs: asArray(way.nd).map((nd) => Number(nd.ref)),
        tags: tagsFor(way),
      });
    }
    for (const relation of asArray(osm.relation)) {
      if (relation.action === "delete" || relation.visible === "false") continue;
      keepNewest(relations, relation, {
        id: Number(relation.id),
        version: Number(relation.version ?? 0),
        members: asArray(relation.member).map((member) => ({
          type: member.type,
          ref: Number(member.ref),
          role: member.role ?? "",
        })),
        tags: tagsFor(relation),
      });
    }
  }

  if (!bounds) {
    // Fall back to the extent of the nodes when no <bounds> element exists.
    for (const node of nodes.values()) {
      bounds ??= { minlat: node.lat, minlon: node.lon, maxlat: node.lat, maxlon: node.lon };
      bounds.minlat = Math.min(bounds.minlat, node.lat);
      bounds.maxlat = Math.max(bounds.maxlat, node.lat);
      bounds.minlon = Math.min(bounds.minlon, node.lon);
      bounds.maxlon = Math.max(bounds.maxlon, node.lon);
    }
  }
  if (!bounds) throw new Error("Dane OSM nie zawierają węzłów ani elementu <bounds>");
  return { bounds, nodes, ways, relations };
}

function parseNumber(value) {
  const number = Number.parseFloat(String(value ?? "").replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

const MAXSPEED_ZONES = {
  "PL:urban": 50,
  "PL:rural": 90,
  "PL:expressway": 120,
  "PL:motorway": 140,
  "PL:living_street": 20,
  "PL:zone20": 20,
  "PL:zone30": 30,
  walk: 10,
};

export function parseMaxspeed(value) {
  if (value === undefined || value === null || value === "") return null;
  if (MAXSPEED_ZONES[value] !== undefined) return MAXSPEED_ZONES[value];
  const match = /^(\d+(?:\.\d+)?)\s*(mph)?$/i.exec(String(value).trim());
  if (!match) return null;
  const speed = Number(match[1]);
  return Math.round(match[2] ? speed * 1.609 : speed);
}

// Typical lane widths on Polish roads (WT for public roads): wider on higher classes.
const LANE_WIDTHS = {
  motorway: 3.75, trunk: 3.5, primary: 3.5, secondary: 3.25, tertiary: 3.0,
  unclassified: 2.75, residential: 2.75, living_street: 2.5, road: 2.75, service: 2.5, track: 2.75,
};
// Carriageway widths when neither width nor lanes is tagged (two-way, edge strips included).
const DEFAULT_WIDTHS = {
  motorway: 11.5, trunk: 10, primary: 7.5, secondary: 7, tertiary: 6.5,
  unclassified: 5, residential: 5.5, living_street: 4.5, road: 5, service: 3.5,
  track: 3, pedestrian: 5, footway: 1.8, cycleway: 2, path: 1.8, steps: 1.8, bridleway: 2,
};
const SERVICE_WIDTHS = { driveway: 3, parking_aisle: 5.5, alley: 3.5, "drive-through": 3.5, emergency_access: 3.5 };

/**
 * Carriageway width in metres: the `width` tag, otherwise lanes × the lane width of the road
 * class plus edge strips, otherwise a class default (one-way links and driveways narrower).
 */
export function wayWidth(tags) {
  const taggedWidth = parseNumber(tags["width:carriageway"]) ?? parseNumber(tags.width);
  if (taggedWidth !== null && taggedWidth > 0) return Math.min(taggedWidth, 40);
  const highway = String(tags.highway ?? "");
  const base = highway.replace(/_link$/, "");
  const laneWidth = LANE_WIDTHS[base];
  const lanes = parseNumber(tags.lanes);
  const oneway = tags.oneway === "yes" || tags.oneway === "1" || tags.oneway === "-1" || tags.junction === "roundabout";
  if (laneWidth && lanes !== null && lanes > 0) {
    const edges = ["motorway", "trunk", "primary"].includes(base) ? 1 : 0.5;
    // A two-way road tagged with one lane is a single-track road where cars still pass.
    const width = lanes * laneWidth + edges + (lanes === 1 && !oneway ? 0.75 : 0);
    return Math.min(Math.round(width * 10) / 10, 24);
  }
  if (base === "service" && SERVICE_WIDTHS[tags.service]) return SERVICE_WIDTHS[tags.service];
  if (laneWidth && (oneway || highway.endsWith("_link"))) {
    // One lane plus edge strips; roundabouts get a wider lane for long vehicles.
    return Math.round((laneWidth + (tags.junction === "roundabout" ? 2 : 1)) * 10) / 10;
  }
  return DEFAULT_WIDTHS[base] ?? 4;
}

export function areaKind(tags) {
  if (tags.natural === "water" || tags.water || tags.landuse === "reservoir" || tags.landuse === "basin") return "water";
  if ((tags.highway === "pedestrian" && tags.area === "yes") || tags.place === "square") return "plaza";
  if (tags.amenity === "parking" || tags.landuse === "garages") return "parking";
  if (tags.leisure === "park" || tags.leisure === "garden" || tags.leisure === "golf_course") return "park";
  if (tags.leisure === "pitch" || tags.leisure === "sports_centre" || tags.leisure === "track" ||
    tags.landuse === "recreation_ground") return "recreation";
  if (tags.leisure === "playground") return "playground";
  if (tags.natural === "wood" || tags.landuse === "forest") return "forest";
  if (tags.natural === "wetland" || tags.natural === "scrub" || tags.natural === "heath") return "wetland";
  if (tags.natural === "grassland" || tags.landuse === "grass" || tags.landuse === "meadow" ||
    tags.landuse === "village_green" || tags.landuse === "greenfield") return "grass";
  if (tags.landuse === "flowerbed") return "flowerbed";
  if (tags.landuse === "cemetery" || tags.amenity === "grave_yard") return "cemetery";
  if (tags.landuse === "farmland" || tags.landuse === "plant_nursery" ||
    tags.landuse === "greenhouse_horticulture") return "farmland";
  if (tags.landuse === "orchard" || tags.landuse === "vineyard") return "orchard";
  if (tags.landuse === "allotments") return "allotments";
  if (tags.landuse === "farmyard") return "farmyard";
  if (tags.landuse === "religious") return "religious";
  if (tags.landuse === "brownfield") return "construction";
  if (tags.power === "substation" || tags.man_made === "wastewater_plant" || tags.man_made === "works") {
    return "industrial";
  }
  if (["residential", "commercial", "industrial", "retail", "education", "construction"].includes(tags.landuse)) {
    return tags.landuse;
  }
  return null;
}

const BUILDING_PROFILES = {
  apartments: { facade: 0xb8b8b0, roof: 0x696d6c, glass: 0x405d70, height: 10, spacing: 3.2, windowWidth: 0.85, windowHeight: 1.2 },
  barn: { facade: 0xa08a70, roof: 0x6b5a4c, glass: 0x5b6266, height: 6, windows: false },
  church: { facade: 0xc3b69e, roof: 0x665d54, glass: 0x74664f, height: 14, spacing: 3.8, windowWidth: 0.75, windowHeight: 1.5 },
  construction: { facade: 0xb5a58c, roof: 0x77736b, glass: 0x65727a, height: 6, spacing: 4.2, windowWidth: 0.85, windowHeight: 1.05 },
  detached: { facade: 0xd8c9ac, roof: 0x915746, glass: 0x496879, height: 6.5, spacing: 4.7, windowWidth: 0.95, windowHeight: 1.15 },
  farm_auxiliary: { facade: 0xa89a82, roof: 0x7a6556, glass: 0x5b6670, height: 5, windows: false },
  garage: { facade: 0xa7a08e, roof: 0x777165, glass: 0x58656a, height: 3.5, windows: false },
  garages: { facade: 0x99978c, roof: 0x696c68, glass: 0x606a6d, height: 3.3, windows: false },
  government: { facade: 0xc0beb2, roof: 0x70695e, glass: 0x405766, height: 9.5, spacing: 3.7, windowWidth: 1, windowHeight: 1.35 },
  greenhouse: { facade: 0xb8c5a5, roof: 0x74816d, glass: 0x779294, height: 4.5, spacing: 2.2, windowWidth: 1.5, windowHeight: 1.4 },
  hospital: { facade: 0xc2c9c3, roof: 0x777e81, glass: 0x416578, height: 12, spacing: 3.6, windowWidth: 1, windowHeight: 1.35 },
  house: { facade: 0xd1bea2, roof: 0x95584a, glass: 0x4b6875, height: 6.5, spacing: 4.4, windowWidth: 0.95, windowHeight: 1.1 },
  hut: { facade: 0xa88e6e, roof: 0x6e5d4d, glass: 0x655b4e, height: 3.2, spacing: 4.5, windowWidth: 0.75, windowHeight: 0.9 },
  industrial: { facade: 0x929c9c, roof: 0x686f70, glass: 0x48616c, height: 9, windows: false },
  kindergarten: { facade: 0xd2c59d, roof: 0x8c6654, glass: 0x526d7a, height: 6.5, spacing: 3.7, windowWidth: 1.15, windowHeight: 1.2 },
  manufacture: { facade: 0x8d9991, roof: 0x667166, glass: 0x4d656c, height: 9, windows: false },
  office: { facade: 0xb3b8b5, roof: 0x6a7072, glass: 0x3c596a, height: 10.5, spacing: 3, windowWidth: 0.9, windowHeight: 1.35 },
  outbuilding: { facade: 0xb4a58d, roof: 0x7d695b, glass: 0x5b6b70, height: 4, spacing: 4.7, windowWidth: 0.75, windowHeight: 0.95 },
  public: { facade: 0xc6bfab, roof: 0x766e60, glass: 0x405969, height: 8, spacing: 4, windowWidth: 0.95, windowHeight: 1.2 },
  residential: { facade: 0xc2b59f, roof: 0x826b5b, glass: 0x4c6676, height: 7, spacing: 4.2, windowWidth: 0.9, windowHeight: 1.1 },
  retail: { facade: 0xc7b18d, roof: 0x756556, glass: 0x4d6575, height: 7, spacing: 4.1, windowWidth: 1.15, windowHeight: 1.35 },
  roof: { facade: 0xa89b83, roof: 0x625b50, glass: 0x5c625e, height: 2.8, windows: false },
  ruins: { facade: 0xa19683, roof: 0x706657, glass: 0x5c5b51, height: 4, windows: false },
  school: { facade: 0xcac29e, roof: 0x77756a, glass: 0x456577, height: 8.5, spacing: 3.7, windowWidth: 1, windowHeight: 1.25 },
  service: { facade: 0xa9aaa0, roof: 0x77736a, glass: 0x53646b, height: 6, spacing: 4.3, windowWidth: 0.85, windowHeight: 1.05 },
  shed: { facade: 0xa79a84, roof: 0x6f665a, glass: 0x5b6266, height: 2.8, windows: false },
  silo: { facade: 0xa5adab, roof: 0x747879, glass: 0x687476, height: 15, windows: false },
  sports_centre: { facade: 0xaab7b9, roof: 0x737d80, glass: 0x456b7a, height: 9, spacing: 4.2, windowWidth: 1.25, windowHeight: 1.4 },
  supermarket: { facade: 0xc3bdab, roof: 0x797970, glass: 0x526771, height: 8.5, spacing: 4.3, windowWidth: 1.2, windowHeight: 1.3 },
  terrace: { facade: 0xcfb99d, roof: 0x8c5848, glass: 0x4a6978, height: 6.5, spacing: 3.8, windowWidth: 0.85, windowHeight: 1.1 },
  train_station: { facade: 0xc6c5b9, roof: 0x6c7070, glass: 0x446a7a, height: 8.5, spacing: 3.4, windowWidth: 1.2, windowHeight: 1.4 },
  transformer_tower: { facade: 0x8c9698, roof: 0x5c6669, glass: 0x52666e, height: 12, windows: false },
  transportation: { facade: 0xb5b9b5, roof: 0x696e70, glass: 0x416579, height: 8, spacing: 3.8, windowWidth: 1, windowHeight: 1.25 },
  warehouse: { facade: 0x9da39e, roof: 0x747770, glass: 0x52666b, height: 8, windows: false },
  yes: { facade: 0xcbb99f, roof: 0x8a5c4d, glass: 0x506775, height: 6.5, spacing: 4.4, windowWidth: 0.9, windowHeight: 1.1 },
};

// Typical colours of tagged materials, used when no explicit colour is tagged.
const ROOF_MATERIAL_COLOURS = {
  roof_tiles: 0xa4553d, tile: 0xa4553d, clay: 0xa4553d, metal: 0x7b8285, tin: 0x7b8285, copper: 0x5f8f7c,
  concrete: 0x9a9a94, tar_paper: 0x4b4b4b, asphalt: 0x4b4b4b, slate: 0x4d5459, eternit: 0x8e8e87,
  asbestos: 0x8e8e87, glass: 0x8fb4c4, thatch: 0xa48a5a, wood: 0x7a5c41, gravel: 0x8a857c,
};
const BUILDING_MATERIAL_COLOURS = {
  brick: 0xa45a40, stone: 0xb2ab9b, sandstone: 0xc9b48b, wood: 0x8c6a4b, concrete: 0xa9a8a0,
  metal: 0x9aa1a4, glass: 0x8fb0bd, timber_framing: 0xd9d0bb, plaster: 0xd8cdb7,
};

const profileFor = (tags) => BUILDING_PROFILES[tags.building] ?? BUILDING_PROFILES.yes;

function colorVariant(color, seed) {
  const hash = Math.abs(Number(seed) || 0);
  const brightness = [0.88, 0.94, 1, 1.06, 1.12][hash % 5];
  const tint = [
    [1.06, 1, 0.93],
    [0.95, 1.02, 1.07],
    [1.02, 1.06, 0.94],
    [0.98, 0.96, 1.06],
  ][Math.floor(hash / 5) % 4];
  const r = Math.min(255, Math.round(((color >> 16) & 255) * brightness * tint[0]));
  const g = Math.min(255, Math.round(((color >> 8) & 255) * brightness * tint[1]));
  const b = Math.min(255, Math.round((color & 255) * brightness * tint[2]));
  return (r << 16) | (g << 8) | b;
}

const NAMED_COLOURS = {
  white: 0xf2f0ea, black: 0x2b2b2b, grey: 0x8f8f8a, gray: 0x8f8f8a, red: 0xa2493d,
  brown: 0x7b5a45, beige: 0xd6c7a6, yellow: 0xd9c477, orange: 0xc98a4b, green: 0x6f8f62,
  blue: 0x5f7f9f, maroon: 0x6e3b32, silver: 0xb5b7b3,
};

function taggedColor(value) {
  if (!value) return null;
  const text = String(value).trim().toLowerCase();
  if (/^#[\da-f]{6}$/.test(text)) return Number.parseInt(text.slice(1), 16);
  if (/^#[\da-f]{3}$/.test(text)) {
    return Number.parseInt(text.slice(1).split("").map((digit) => digit + digit).join(""), 16);
  }
  return NAMED_COLOURS[text] ?? null;
}

const POI_HIGHWAY = new Set(["traffic_signals", "stop", "give_way", "street_lamp", "bus_stop", "crossing"]);
const POI_AMENITY = new Set([
  "bench", "fountain", "bus_station", "bicycle_rental", "parking_entrance", "place_of_worship", "waste_basket",
  "restaurant", "fast_food", "cafe", "bank", "pharmacy", "bicycle_parking", "atm", "vending_machine",
]);
// POI kinds that are absorbed by the building they stand in (rendered as a storefront instead).
const BUILDING_ABSORBED_AMENITIES = new Set(["restaurant", "fast_food", "cafe", "bank", "pharmacy"]);

export function pointOfInterest(tags) {
  if (tags.highway && POI_HIGHWAY.has(tags.highway)) return tags.highway;
  if (tags.barrier === "bollard") return "barrier:bollard";
  if (tags.emergency === "fire_hydrant") return "emergency:fire_hydrant";
  if (tags.amenity && POI_AMENITY.has(tags.amenity)) return `amenity:${tags.amenity}`;
  if (tags.tourism === "information" || tags.tourism === "attraction") return `tourism:${tags.tourism}`;
  if (tags.historic) return `historic:${tags.historic}`;
  if (tags.shop && !tags.building) return `shop:${tags.shop}`;
  return null;
}

const DRIVEABLE_HIGHWAYS = new Set([
  "motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link",
  "tertiary", "tertiary_link", "unclassified", "residential", "living_street", "service", "road",
]);
const HIGHWAY_RANK = {
  motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5, unclassified: 4, residential: 3,
  living_street: 2, service: 1, road: 3,
};
const highwayRank = (type) => HIGHWAY_RANK[String(type).replace(/_link$/, "")] ?? 0;
const TRAFFIC_CONTROLS = new Set(["traffic_signals", "stop", "give_way"]);
const isOneway = (tags) => tags.oneway === "yes" || tags.oneway === "1" || tags.junction === "roundabout";

/**
 * Works out which traffic a signal or sign applies to, using the node topology that is lost
 * once ways become plain point lists. Each approach is the direction traffic travels when it
 * reaches the control (unit vector in local x/z), the carriageway width, whether the road is
 * one-way, and how far before the node the stop line belongs (non-zero on junction nodes).
 */
export function trafficControlApproaches(node, kind, waysByNode, nodes, geoToLocal) {
  const memberships = (waysByNode.get(node.id) ?? []).filter(({ way }) => DRIVEABLE_HIGHWAYS.has(way.tags.highway));
  if (!memberships.length) return [];
  const local = (id) => {
    const point = nodes.get(id);
    return point ? geoToLocal(point.lon, point.lat) : null;
  };
  const armsAt = (id) => {
    let arms = 0;
    for (const { way, index } of waysByNode.get(id) ?? []) {
      if (!DRIVEABLE_HIGHWAYS.has(way.tags.highway)) continue;
      if (index > 0) arms++;
      if (index < way.refs.length - 1) arms++;
    }
    return arms;
  };
  const here = local(node.id);
  const unit = (from, to) => {
    const length = Math.hypot(to.x - from.x, to.z - from.z);
    return length > 0.01 ? { dx: (to.x - from.x) / length, dz: (to.z - from.z) / length } : null;
  };
  const approach = (way, direction, back) => direction && {
    dx: Math.round(direction.dx * 1000) / 1000,
    dz: Math.round(direction.dz * 1000) / 1000,
    width: wayWidth(way.tags),
    oneway: isOneway(way.tags),
    back: Math.round(back * 10) / 10,
  };

  // Arms of the junction: every way leaving this node, with traffic arriving along it.
  const arms = [];
  for (const { way, index } of memberships) {
    const oneway = isOneway(way.tags);
    if (index > 0) arms.push({ way, from: way.refs[index - 1], allowed: true });
    if (index < way.refs.length - 1) arms.push({ way, from: way.refs[index + 1], allowed: !oneway });
  }
  if (arms.length >= 3) {
    const widest = Math.max(...arms.map(({ way }) => wayWidth(way.tags)));
    let chosen = arms.filter((arm) => arm.allowed);
    if (kind !== "traffic_signals") {
      const lowest = Math.min(...chosen.map(({ way }) => highwayRank(way.tags.highway)));
      const highest = Math.max(...chosen.map(({ way }) => highwayRank(way.tags.highway)));
      if (lowest < highest) chosen = chosen.filter(({ way }) => highwayRank(way.tags.highway) === lowest);
    }
    return chosen
      .map(({ way, from }) => {
        const start = local(from);
        return start && approach(way, unit(start, here), widest / 2 + 1.5);
      })
      .filter(Boolean);
  }

  // On a plain stretch of road: traffic heading towards the nearer junction, unless tagged.
  const { way, index } = memberships[0];
  const refs = way.refs;
  const directionTag = node.tags.direction ?? node.tags[`${kind}:direction`];
  const stepTowards = (step) => {
    const next = refs[index + step];
    return next === undefined ? null : unit(here, local(next));
  };
  const travel = (step) => {
    // Direction of travel when moving along refs in `step` direction through this node.
    const ahead = stepTowards(step);
    if (ahead) return ahead;
    const behind = stepTowards(-step);
    return behind && { dx: -behind.dx, dz: -behind.dz };
  };
  const distanceToJunction = (step) => {
    let distance = 0;
    let previous = here;
    for (let i = index + step; i >= 0 && i < refs.length && distance < 80; i += step) {
      const point = local(refs[i]);
      if (!point) return Infinity;
      distance += Math.hypot(point.x - previous.x, point.z - previous.z);
      previous = point;
      if (armsAt(refs[i]) >= 3) return distance;
    }
    return Infinity;
  };
  let steps;
  if (directionTag === "forward") steps = [1];
  else if (directionTag === "backward") steps = [-1];
  else if (directionTag === "both") steps = [1, -1];
  else {
    const forward = distanceToJunction(1);
    const backward = distanceToJunction(-1);
    if (forward === Infinity && backward === Infinity) steps = kind === "traffic_signals" ? [1, -1] : [1];
    else steps = [forward <= backward ? 1 : -1];
  }
  if (isOneway(way.tags)) steps = [1];
  return steps.map((step) => approach(way, travel(step), 0)).filter(Boolean);
}

const ACTIVE_RAILWAYS = new Set(["rail", "light_rail", "tram", "narrow_gauge", "subway", "preserved"]);
const BARRIER_TYPES = new Set(["hedge", "fence", "wall", "retaining_wall", "guard_rail", "city_wall"]);
const POWER_SUPPORTS = new Set(["tower", "pole", "portal", "terminal"]);
const isTruthyTag = (value) => value !== undefined && value !== "no" && value !== "false" && value !== "0";

function joinRings(wayRefs) {
  const segments = wayRefs.filter((refs) => refs?.length > 1).map((refs) => [...refs]);
  const rings = [];
  while (segments.length) {
    const ring = segments.shift();
    while (ring[0] !== ring[ring.length - 1]) {
      const end = ring[ring.length - 1];
      const index = segments.findIndex((segment) => segment[0] === end || segment[segment.length - 1] === end);
      if (index < 0) break;
      let segment = segments.splice(index, 1)[0];
      if (segment[segment.length - 1] === end) segment = segment.reverse();
      ring.push(...segment.slice(1));
    }
    if (ring.length > 3 && ring[0] === ring[ring.length - 1]) rings.push(ring);
  }
  return rings;
}

function pointInGeoRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i];
    const b = ring[j];
    if ((a.lat > lat) !== (b.lat > lat) &&
      lon < ((b.lon - a.lon) * (lat - a.lat)) / (b.lat - a.lat) + a.lon) {
      inside = !inside;
    }
  }
  return inside;
}

export function buildWorldData(merged, { generatedAt = new Date().toISOString() } = {}) {
  const { nodes, ways: waysById, relations } = merged;
  const origin = {
    lon: (merged.bounds.minlon + merged.bounds.maxlon) / 2,
    lat: (merged.bounds.minlat + merged.bounds.maxlat) / 2,
  };
  const geoToLocal = (lon, lat) => ({
    x: (lon - origin.lon) * 111320 * Math.cos(origin.lat * Math.PI / 180),
    z: -(lat - origin.lat) * 111320,
  });
  const pointsForRefs = (refs) => refs.map((id) => nodes.get(id)).filter(Boolean)
    .map(({ lon, lat }) => ({ lon, lat }));
  const isClosed = (refs) => refs.length > 3 && refs[0] === refs[refs.length - 1];
  const ringKey = (refs) => {
    const ring = refs[0] === refs[refs.length - 1] ? refs.slice(0, -1) : refs;
    return [...new Set(ring)].sort((a, b) => a - b).join(",");
  };

  const ways = [];
  const buildings = [];
  const areas = [];
  const waterways = [];
  const railways = [];
  const barriers = [];
  const powerLines = [];
  const trees = [];
  const pois = [];
  const places = [];
  const seenBuildingRings = new Set();
  const seenAreaRings = new Set();

  function addBuilding(tags, id, refs, holes = []) {
    if (!tags.building || tags.building === "no" || refs.length < 4) return;
    const key = ringKey(refs);
    if (seenBuildingRings.has(key)) return;
    seenBuildingRings.add(key);
    const levels = parseNumber(tags["building:levels"]);
    const roofLevels = parseNumber(tags["roof:levels"]);
    const taggedHeight = parseNumber(tags.height);
    const profile = profileFor(tags);
    const fallback = profile.height * [0.84, 0.92, 1, 1.08, 1.16][Math.abs(id) % 5];
    // `height` includes the roof; `building:levels` counts only the walls below it.
    let height = taggedHeight ?? (levels !== null && levels > 0 ? levels * 3.2 : fallback);
    const roofHeight = parseNumber(tags["roof:height"]) ?? (roofLevels !== null ? roofLevels * 2.8 : null);
    if (taggedHeight !== null && roofHeight !== null && taggedHeight - roofHeight > 2) height = taggedHeight - roofHeight;
    const building = {
      id,
      kind: tags.building,
      name: tags.name ?? null,
      levels,
      height: Math.min(Math.max(height, 2), 120),
      roofShape: tags["roof:shape"] ?? null,
      roofMaterial: tags["roof:material"] ?? null,
      buildingMaterial: tags["building:material"] ?? null,
      historic: tags.historic ?? null,
      shop: tags.shop ?? null,
      color: taggedColor(tags["building:colour"] ?? tags["building:color"] ?? tags.colour) ??
        colorVariant(BUILDING_MATERIAL_COLOURS[tags["building:material"]] ?? profile.facade, id),
      roofColor: taggedColor(tags["roof:colour"] ?? tags["roof:color"]) ??
        colorVariant(ROOF_MATERIAL_COLOURS[tags["roof:material"]] ?? profile.roof, id),
      windowColor: colorVariant(profile.glass, id),
      windowSpacing: profile.spacing ?? 4.4,
      windowWidth: profile.windowWidth ?? 0.9,
      windowHeight: profile.windowHeight ?? 1.1,
      windows: profile.windows !== false,
      points: pointsForRefs(refs),
    };
    if (roofHeight !== null) building.roofHeight = Math.min(roofHeight, 20);
    // Untagged colours are only defaults; the client picks its own palette for those.
    if (taggedColor(tags["building:colour"] ?? tags["building:color"] ?? tags.colour) !== null) building.colorTagged = true;
    if (taggedColor(tags["roof:colour"] ?? tags["roof:color"]) !== null) building.roofColorTagged = true;
    if (tags.amenity) building.amenity = tags.amenity;
    if (holes.length) building.holes = holes.map(pointsForRefs).filter((hole) => hole.length >= 4);
    buildings.push(building);
  }

  function addArea(tags, refs, holes = []) {
    const kind = areaKind(tags);
    if (!kind || refs.length < 4) return;
    const key = `${kind}:${ringKey(refs)}`;
    if (seenAreaRings.has(key)) return;
    seenAreaRings.add(key);
    const area = {
      kind,
      name: tags.name ?? null,
      leafType: tags.leaf_type ?? null,
      leafCycle: tags.leaf_cycle ?? null,
      sport: tags.sport ?? null,
      surface: tags.surface ?? null,
      lit: tags.lit ?? null,
      access: tags.access ?? null,
      points: pointsForRefs(refs),
    };
    if (tags.crop) area.crop = tags.crop;
    if (holes.length) area.holes = holes.map(pointsForRefs).filter((hole) => hole.length >= 4);
    areas.push(area);
  }

  // Multipolygon relations first, so that a holed version wins over a plain duplicate ring.
  for (const relation of relations.values()) {
    const tags = relation.tags;
    if (tags.type !== "multipolygon" && tags.type !== "boundary") continue;
    const memberRefs = (role) => relation.members
      .filter((member) => member.type === "way" && (role === "outer"
        ? member.role === "outer" || member.role === ""
        : member.role === role))
      .map((member) => waysById.get(member.ref)?.refs);
    const outers = joinRings(memberRefs("outer"));
    const inners = joinRings(memberRefs("inner"));
    for (const ring of outers) {
      const ringPoints = pointsForRefs(ring);
      const holes = inners.filter((inner) => {
        const first = nodes.get(inner[0]);
        return first && pointInGeoRing(first.lon, first.lat, ringPoints);
      });
      if (tags.boundary === "administrative" && tags.admin_level === "8" && tags.name && ringPoints.length >= 4) {
        places.push({ name: tags.name, kind: "administrative_area", points: ringPoints });
      }
      if (tags.type === "multipolygon") {
        addBuilding(tags, relation.id, ring, holes);
        addArea(tags, ring, holes);
      }
    }
  }

  for (const node of nodes.values()) {
    if (node.tags.natural === "tree") {
      trees.push({
        lon: node.lon,
        lat: node.lat,
        scale: 0.72 + (Math.abs(node.id % 1000) / 1000) * 0.56,
        leafType: node.tags.leaf_type ?? null,
        leafCycle: node.tags.leaf_cycle ?? null,
        species: node.tags.species ?? null,
      });
    }
    const kind = pointOfInterest(node.tags);
    if (kind) pois.push({ kind, name: node.tags.name ?? null, lon: node.lon, lat: node.lat, nodeId: node.id });
    if (node.tags.place && node.tags.name) {
      places.push({ name: node.tags.name, kind: node.tags.place, lon: node.lon, lat: node.lat });
    }
  }

  for (const way of waysById.values()) {
    const { tags, refs } = way;
    const points = pointsForRefs(refs);
    if (tags.highway && points.length > 1 && tags.area !== "yes") {
      const road = {
        id: way.id,
        type: tags.highway,
        name: tags.name ?? null,
        ref: tags.ref ?? null,
        width: wayWidth(tags),
        surface: tags.surface ?? null,
        points,
      };
      const maxspeed = parseMaxspeed(tags.maxspeed ?? tags["zone:maxspeed"]);
      if (maxspeed) road.maxspeed = maxspeed;
      if (isOneway(tags)) road.oneway = true;
      const lanes = parseNumber(tags.lanes);
      if (lanes) road.lanes = lanes;
      for (const [key, field] of [
        ["turn:lanes", "turnLanes"],
        ["turn:lanes:forward", "turnLanesForward"],
        ["turn:lanes:backward", "turnLanesBackward"],
      ]) {
        if (tags[key]) road[field] = tags[key];
      }
      if (isTruthyTag(tags.bridge)) road.bridge = true;
      if (isTruthyTag(tags.tunnel)) road.tunnel = true;
      if (tags.lit === "yes") road.lit = true;
      const layer = parseNumber(tags.layer);
      if (layer) road.layer = layer;
      ways.push(road);
    }
    if (tags.place && tags.name && points.length) {
      if (points.length >= 4 && isClosed(refs)) {
        places.push({ name: tags.name, kind: tags.place, points });
      } else {
        const middle = points[Math.floor(points.length / 2)];
        places.push({ name: tags.name, kind: tags.place, lon: middle.lon, lat: middle.lat });
      }
    }
    if (isClosed(refs)) {
      addBuilding(tags, way.id, refs);
      addArea(tags, refs);
    }
    if (tags.waterway && points.length > 1 && !isTruthyTag(tags.tunnel)) {
      const width = parseNumber(tags.width) ??
        (tags.waterway === "river" ? 5 : tags.waterway === "canal" ? 3 : tags.waterway === "stream" ? 1.4 : 0.9);
      waterways.push({ type: tags.waterway, width: Math.min(width, 30), points });
    }
    if (ACTIVE_RAILWAYS.has(tags.railway) && points.length > 1 && !isTruthyTag(tags.tunnel)) {
      const railway = { type: tags.railway, points };
      if (tags.service) railway.service = tags.service;
      if (isTruthyTag(tags.bridge)) railway.bridge = true;
      railways.push(railway);
    }
    if (BARRIER_TYPES.has(tags.barrier) && points.length > 1) {
      const barrier = { type: tags.barrier, points };
      const height = parseNumber(tags.height);
      if (height !== null && height > 0) barrier.height = Math.min(height, 6);
      barriers.push(barrier);
    }
    if ((tags.power === "line" || tags.power === "minor_line") && points.length > 1) {
      const supports = [];
      refs.forEach((ref, index) => {
        if (POWER_SUPPORTS.has(nodes.get(ref)?.tags.power)) supports.push(index);
      });
      const powerLine = { type: tags.power, points };
      // Without tagged supports, every vertex is treated as a pole by the client.
      if (supports.length >= 2) powerLine.supports = supports;
      const voltage = parseNumber(String(tags.voltage ?? "").split(";")[0]);
      if (voltage) powerLine.voltage = voltage;
      powerLines.push(powerLine);
    }
    if (tags.natural === "tree_row" && points.length > 1) {
      for (let index = 1; index < points.length; index++) {
        const a = points[index - 1];
        const b = points[index];
        const la = geoToLocal(a.lon, a.lat);
        const lb = geoToLocal(b.lon, b.lat);
        const length = Math.hypot(lb.x - la.x, lb.z - la.z);
        const count = Math.max(1, Math.floor(length / 7));
        for (let step = index === 1 ? 0 : 1; step <= count; step++) {
          const t = step / count;
          trees.push({
            lon: a.lon + (b.lon - a.lon) * t,
            lat: a.lat + (b.lat - a.lat) * t,
            scale: 0.75 + ((way.id + index * 7 + step * 13) % 40) / 100,
            leafType: tags.leaf_type ?? null,
            leafCycle: tags.leaf_cycle ?? null,
            species: tags.species ?? null,
          });
        }
      }
    }
    if (!tags.building) {
      const kind = pointOfInterest(tags);
      if (kind && points.length) {
        const middle = points[Math.floor(points.length / 2)];
        pois.push({ kind, name: tags.name ?? null, lon: middle.lon, lat: middle.lat });
      }
    }
  }

  // Attach shops, amenities and historic tags of nodes standing inside a building footprint.
  const buildingCellSize = 128;
  const buildingGrid = new Map();
  const buildingBounds = new Map();
  for (const building of buildings) {
    if (!building.points.length) continue;
    const locals = building.points.map((point) => geoToLocal(point.lon, point.lat));
    const box = {
      minX: Math.min(...locals.map((point) => point.x)),
      maxX: Math.max(...locals.map((point) => point.x)),
      minZ: Math.min(...locals.map((point) => point.z)),
      maxZ: Math.max(...locals.map((point) => point.z)),
    };
    buildingBounds.set(building, box);
    for (let cellX = Math.floor(box.minX / buildingCellSize); cellX <= Math.floor(box.maxX / buildingCellSize); cellX++) {
      for (let cellZ = Math.floor(box.minZ / buildingCellSize); cellZ <= Math.floor(box.maxZ / buildingCellSize); cellZ++) {
        const key = `${cellX}:${cellZ}`;
        if (!buildingGrid.has(key)) buildingGrid.set(key, []);
        buildingGrid.get(key).push(building);
      }
    }
  }
  const absorbedNodes = new Set();
  for (const node of nodes.values()) {
    const tags = node.tags;
    if (!tags.shop && !tags.amenity && !tags.tourism && !tags.historic) continue;
    const local = geoToLocal(node.lon, node.lat);
    const candidates = buildingGrid.get(`${Math.floor(local.x / buildingCellSize)}:${Math.floor(local.z / buildingCellSize)}`) ?? [];
    for (const building of candidates) {
      const box = buildingBounds.get(building);
      if (local.x < box.minX || local.x > box.maxX || local.z < box.minZ || local.z > box.maxZ ||
        !pointInGeoRing(node.lon, node.lat, building.points)) continue;
      if (tags.shop) {
        building.shop = tags.shop;
        if (tags.cuisine) building.shopCuisine = tags.cuisine;
        absorbedNodes.add(node.id);
      }
      if (tags.amenity) {
        building.amenity = tags.amenity;
        if (BUILDING_ABSORBED_AMENITIES.has(tags.amenity)) {
          building.shop ??= tags.amenity;
          absorbedNodes.add(node.id);
        }
      }
      if (tags.tourism) building.tourism = tags.tourism;
      if (tags.historic) building.historic = tags.historic;
      if (!building.name && tags.name) building.name = tags.name;
    }
  }
  const waysByNode = new Map();
  for (const way of waysById.values()) {
    if (!way.tags.highway) continue;
    way.refs.forEach((ref, index) => {
      if (!waysByNode.has(ref)) waysByNode.set(ref, []);
      waysByNode.get(ref).push({ way, index });
    });
  }
  for (const poi of pois) {
    if (!TRAFFIC_CONTROLS.has(poi.kind)) continue;
    const approaches = trafficControlApproaches(nodes.get(poi.nodeId), poi.kind, waysByNode, nodes, geoToLocal);
    if (approaches.length) poi.approaches = approaches;
  }

  const visiblePois = pois
    .filter((poi) => !absorbedNodes.has(poi.nodeId))
    .map(({ nodeId, ...poi }) => poi);

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const extend = (point) => {
    const local = geoToLocal(point.lon, point.lat);
    if (local.x < minX) minX = local.x;
    if (local.x > maxX) maxX = local.x;
    if (local.z < minZ) minZ = local.z;
    if (local.z > maxZ) maxZ = local.z;
  };
  for (const collection of [ways, buildings, areas, waterways, railways, barriers, powerLines]) {
    for (const feature of collection) feature.points.forEach(extend);
  }
  trees.forEach(extend);
  visiblePois.forEach(extend);
  // Places are left out on purpose: administrative boundaries reach kilometres beyond the mapped data.
  if (!Number.isFinite(minX)) throw new Error("Dane OSM nie zawierają geometrii możliwej do wyrenderowania");

  const nonDriveable = new Set(["footway", "pedestrian", "cycleway", "steps", "path", "track", "bridleway", "corridor", "platform"]);
  const spawnWay = ways
    .filter((way) => way.points.length >= 2 && !nonDriveable.has(way.type) && !way.tunnel && !way.bridge)
    .map((way) => {
      const middle = way.points[Math.floor(way.points.length / 2)];
      const local = geoToLocal(middle.lon, middle.lat);
      return { way, distance: Math.hypot(local.x, local.z) };
    })
    .sort((a, b) => a.distance - b.distance)[0]?.way;

  let spawn = { lon: origin.lon, lat: origin.lat, heading: 0 };
  if (spawnWay) {
    const middleIndex = Math.floor(spawnWay.points.length / 2);
    const middle = spawnWay.points[middleIndex];
    const previous = spawnWay.points[Math.max(0, middleIndex - 1)];
    const next = spawnWay.points[Math.min(spawnWay.points.length - 1, middleIndex + 1)];
    const pa = geoToLocal(previous.lon, previous.lat);
    const pn = geoToLocal(next.lon, next.lat);
    spawn = { lon: middle.lon, lat: middle.lat, heading: Math.atan2(-(pn.x - pa.x), -(pn.z - pa.z)) };
  }

  return {
    origin,
    bounds: { minX, maxX, minZ, maxZ, spawn },
    areaSize: Math.max(maxX - minX, maxZ - minZ) + 500,
    generatedAt,
    source: "OpenStreetMap contributors",
    license: "ODbL",
    ways,
    buildings,
    areas,
    waterways,
    railways,
    barriers,
    powerLines,
    trees,
    pois: visiblePois,
    places,
  };
}

export const TILE_SIZE = 256;

/**
 * Splits world data for streaming. The base keeps everything the client needs globally
 * (road network, land-use polygons, line features, places); heavy per-object data
 * (buildings, trees, POIs) goes to square tiles keyed by "x_z" in local metres.
 * Each tile also lists `obstacles`: footprints of neighbouring buildings within a few
 * metres of its edge, so vegetation generated near the border avoids them.
 */
export function splitIntoTiles(data, tileSize = TILE_SIZE) {
  const cosLat = Math.cos(data.origin.lat * Math.PI / 180);
  const toLocal = (point) => ({
    x: (point.lon - data.origin.lon) * 111320 * cosLat,
    z: -(point.lat - data.origin.lat) * 111320,
  });
  const keyOf = (x, z) => `${Math.floor(x / tileSize)}_${Math.floor(z / tileSize)}`;
  const tiles = new Map();
  const tileFor = (key) => {
    if (!tiles.has(key)) tiles.set(key, { buildings: [], trees: [], pois: [], obstacles: [] });
    return tiles.get(key);
  };
  const known = new Set();
  const markBox = (box) => {
    for (let x = Math.floor(box.minX / tileSize); x <= Math.floor(box.maxX / tileSize); x++) {
      for (let z = Math.floor(box.minZ / tileSize); z <= Math.floor(box.maxZ / tileSize); z++) known.add(`${x}_${z}`);
    }
  };
  const boxOf = (points) => {
    const box = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity };
    for (const point of points) {
      const local = toLocal(point);
      box.minX = Math.min(box.minX, local.x);
      box.maxX = Math.max(box.maxX, local.x);
      box.minZ = Math.min(box.minZ, local.z);
      box.maxZ = Math.max(box.maxZ, local.z);
    }
    return box;
  };

  const margin = 8;
  for (const building of data.buildings) {
    const box = boxOf(building.points);
    const owner = keyOf((box.minX + box.maxX) / 2, (box.minZ + box.maxZ) / 2);
    tileFor(owner).buildings.push(building);
    markBox(box);
    for (let x = Math.floor((box.minX - margin) / tileSize); x <= Math.floor((box.maxX + margin) / tileSize); x++) {
      for (let z = Math.floor((box.minZ - margin) / tileSize); z <= Math.floor((box.maxZ + margin) / tileSize); z++) {
        const key = `${x}_${z}`;
        if (key !== owner) tileFor(key).obstacles.push({ points: building.points });
      }
    }
  }
  for (const tree of data.trees) {
    const local = toLocal(tree);
    tileFor(keyOf(local.x, local.z)).trees.push(tree);
  }
  for (const poi of data.pois) {
    const local = toLocal(poi);
    tileFor(keyOf(local.x, local.z)).pois.push(poi);
  }
  // Tiles that only contain roads, land use or line features still need to be built.
  for (const area of data.areas) markBox(boxOf(area.points));
  for (const collection of [data.ways, data.waterways, data.railways, data.barriers, data.powerLines]) {
    for (const feature of collection) {
      // Lines mark the tiles they pass through (a bounding box would over-count diagonals).
      const locals = feature.points.map(toLocal);
      locals.forEach((point, index) => {
        known.add(keyOf(point.x, point.z));
        const previous = locals[index - 1];
        if (!previous) return;
        const steps = Math.ceil(Math.hypot(point.x - previous.x, point.z - previous.z) / (tileSize / 4));
        for (let step = 1; step < steps; step++) {
          const t = step / steps;
          known.add(keyOf(previous.x + (point.x - previous.x) * t, previous.z + (point.z - previous.z) * t));
        }
      });
    }
  }
  for (const key of tiles.keys()) known.add(key);

  const { buildings, trees, pois, ...base } = data;
  const tileIndex = [...known].sort().map((key) => {
    const [x, z] = key.split("_").map(Number);
    const tile = tiles.get(key);
    const hasContent = Boolean(tile && (tile.buildings.length || tile.trees.length || tile.pois.length || tile.obstacles.length));
    return { x, z, file: hasContent };
  });
  const tileFiles = new Map();
  for (const [key, tile] of tiles) {
    if (tile.buildings.length || tile.trees.length || tile.pois.length || tile.obstacles.length) tileFiles.set(key, tile);
  }
  return { base: { ...base, tileSize, tiles: tileIndex }, tiles: tileFiles };
}

/** Serialises world data compactly: no indentation, coordinates rounded to ~1 cm. */
export function serializeWorldData(data) {
  return JSON.stringify(data, (key, value) => {
    if ((key === "lon" || key === "lat") && typeof value === "number") return Math.round(value * 1e7) / 1e7;
    if (["minX", "maxX", "minZ", "maxZ", "heading", "areaSize"].includes(key) && typeof value === "number") {
      return Math.round(value * 1000) / 1000;
    }
    return value;
  });
}
