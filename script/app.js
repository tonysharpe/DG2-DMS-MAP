"use strict";

function themeColor(property) {
  return getComputedStyle(document.documentElement).getPropertyValue(property).trim();
}
function themeNumber(property) {
  return Number.parseFloat(themeColor(property));
}

/*
 * LAAR NAVIGATION
 *
 * Required scripts:
 *   Leaflet, Proj4, app.js, live-location.js, backgrounds.js
 *
 * Required GeoJSON:
 *   roads, destinations, destination_areas, routing-network.json
 *
 * Naming:
 *   Reads Name first, then name.
 *   Destination/polygon matching remains exact.
 *
 * Duplicate destinations:
 *   First centroid retained.
 *
 * Metadata:
 *   meta.json is optional.
 *   network_reviewed_at is displayed without inventing a date.
 */


/* SETTINGS */

const MAX_SNAP = 200;

const ROADS_FILE = "data/roads.geojson";
const emergencyMode = new URLSearchParams(window.location.search).get("user") === "emergency";
const ENDPOINT_SNAP_DISTANCE = 10;
const INITIAL_SCALE_BAR_METRES = 800;
const SCALE_BAR_MAX_WIDTH = 100;
let vehicleMode = emergencyMode ? "emergency" : "truck";
let networkInputs = null;
let prebuiltRoutingNetwork = null;
let prebuiltRoutingLinks = null;
let bannedTurnsData = null;
let displayedRoadLayer = null;
let displayedRoadLayerGroup = null;
let vehicleChangeInProgress = false;

function setMapLoading(isLoading) {
  const dialog = $("mapLoadingDialog");
  if (dialog) dialog.hidden = !isLoading;
}

function setRoutesLoading(isLoading) {
  const dialog = $("routesLoadingDialog");
  if (dialog) dialog.hidden = !isLoading;
}

/*
 * Wait for the mobile map viewport and its Leaflet layers to finish their
 * first visible render. RAF callbacks run before paint, so use multiple
 * frames and re-check the actual container dimensions before releasing the
 * route-loading overlay.
 */
async function waitForInitialMapPresentation() {
  if (!map) return;

  await new Promise(resolve => map.whenReady(resolve));

  const container = map.getContainer();
  let previousSize = "";
  let stableFrames = 0;

  for (let frame = 0; frame < 30 && stableFrames < 3; frame++) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    const rect = container.getBoundingClientRect();
    const size = map.getSize();
    const currentSize = [
      Math.round(rect.width),
      Math.round(rect.height),
      size.x,
      size.y
    ].join("x");

    if (currentSize === previousSize && rect.width > 0 && rect.height > 0) {
      stableFrames++;
    } else {
      stableFrames = 0;
      previousSize = currentSize;
    }
  }

  // Recalculate Leaflet's viewport after mobile CSS/browser viewport changes.
  map.invalidateSize({ pan: false, animate: false });

  // Leaflet's Canvas renderer schedules vector drawing separately from the
  // map's layout/centering. Wait for every active renderer to finish its
  // pending redraw, then require several idle frames before hiding the dialog.
  const renderers = new Set();
  if (map._renderer) renderers.add(map._renderer);
  map.eachLayer(layer => {
    if (layer._renderer) renderers.add(layer._renderer);
    if (typeof layer.eachLayer === "function") {
      layer.eachLayer(child => {
        if (child._renderer) renderers.add(child._renderer);
      });
    }
  });

  let idleFrames = 0;
  for (let frame = 0; frame < 180 && idleFrames < 3; frame++) {
    await new Promise(resolve => requestAnimationFrame(resolve));
    const pendingRedraw = [...renderers].some(renderer =>
      renderer._redrawRequest !== null &&
      renderer._redrawRequest !== undefined
    );
    idleFrames = pendingRedraw ? 0 : idleFrames + 1;
  }

  // Give the completed canvas/vector paint an additional browser paint
  // opportunity, especially important on slower mobile GPUs.
  await new Promise(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(resolve)
  ));
}

function setVehicleUpdating(isUpdating) {
  vehicleChangeInProgress = isUpdating;
  document.querySelectorAll('input[name="vehicleTypeChoice"]').forEach(input => {
    input.disabled = isUpdating;
  });
  if ($("vehicleType")) $("vehicleType").disabled = isUpdating;
}

function setMapClickHitAreaEnabled(enabled) {
  if (!map) return;
  map.getContainer().classList.toggle("map-click-selectable", Boolean(enabled));
  setMapClickHoverCursor(null);
}

function setMapClickHoverCursor(_latlng) {
  if (!map) return;
  const container = map.getContainer();
  // Map-click mode accepts clicks anywhere; snapping and route eligibility
  // are resolved after the click rather than by the cursor hit-test.
  container.classList.toggle(
    "map-click-selectable",
    Boolean(destinationSelectionMode || $("startMode")?.value === "map")
  );
}

function roadField(properties, field) {
  const key = Object.keys(properties || {}).find(k => k.toLowerCase() === field);
  return key === undefined ? "" : String(properties[key] ?? "").trim().toLowerCase();
}

function isRoundaboutLink(properties) {
  // The Roads layer identifies roundabout links through its Name field.
  // Match the field name case-insensitively and ignore surrounding whitespace.
  const nameField = Object.keys(properties || {}).find(
    key => key.trim().toLowerCase() === "name"
  );
  const name = nameField === undefined
    ? ""
    : String(properties[nameField] ?? "").trim();
  return /^roundabout(?:\b|\s|$)/i.test(name);
}

function roadAccess(properties, vehicle = vehicleMode) {
  const type = roadField(properties, "type");
  const supportedTypes = ["major", "minor", "local", "public", "haul", "community", "main", "emergency"];
  const vehicleFields = ["car", "suv", "pickup", "minibus", "bus", "truck", "concrete", "tanker"];
  if (!supportedTypes.includes(type)) return false;
  // Emergency vehicles can use every supported road type, regardless of
  // the individual vehicle access fields.
  if (emergencyMode && vehicle === "emergency") return true;
  if (type === "emergency") return emergencyMode;
  if (!vehicleFields.includes(vehicle)) return false;
  // Each standard vehicle is permitted only when its matching roads.geojson field is yes.
  // Missing or blank fields do not grant access.
  return roadField(properties, vehicle) === "yes";
}

function roadStyle(feature) {
  const type = roadField(feature?.properties || {}, "type");
  const palette = {
    major: { color: "--map-major-road", outline: "--map-major-road-outline", width: "--map-road-width", casing: 6 },
    main: { color: "--map-major-road", outline: "--map-major-road-outline", width: "--map-road-width", casing: 6 },
    minor: { color: "--map-public-road", outline: "--map-road-outline", width: "--map-road-width", casing: 5.5 },
    local: { color: "--map-public-road", outline: "--map-road-outline", width: "--map-road-width", casing: 5.5 },
    public: { color: "--map-public-road", outline: "--map-road-outline", width: "--map-road-width", casing: 5.5 },
    haul: { color: "--map-haul-road", outline: "--map-road-outline", width: "--map-road-width", casing: 5.5 },
    community: { color: "--map-haul-road", outline: "--map-road-outline", width: "--map-road-width", casing: 4.5 }
  };
  const style = palette[type];
  return {
    color: themeColor(style?.color || "--map-unknown-road"),
    weight: themeNumber(style?.width || "--map-road-width") || 4,
    opacity: 1,
    dashArray: null,
    lineCap: "round",
    lineJoin: "round"
  };
}

function roadCasingStyle(feature) {
  const type = roadField(feature?.properties || {}, "type");
  const palette = {
    major: { color: "--map-major-road-outline", casing: 6 },
    main: { color: "--map-major-road-outline", casing: 6 },
    minor: { color: "--map-road-outline", casing: 5.5 },
    local: { color: "--map-road-outline", casing: 5.5 },
    public: { color: "--map-road-outline", casing: 5.5 },
    haul: { color: "--map-road-outline", casing: 5.5 },
    community: { color: "--map-road-outline", casing: 4.5 }
  };
  const style = palette[type];
  return {
    color: themeColor(style?.color || "--map-road-outline"),
    weight: style?.casing || 5.5,
    opacity: 1,
    lineCap: "round",
    lineJoin: "round"
  };
}

function bindRoadPopup(feature, layer) {
  layer.bindPopup(() => {
    const p = feature.properties || {};
    const box = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = p.Name || p.name || p.road_id || "Road";
    const details = document.createElement("div");
    details.className = "road-popup__details";
    details.textContent = "Type: " + (roadField(p, "type") || "missing") +
      "\nTruck: " + (roadField(p, "truck") || "missing") +
      "\nVehicle: " + vehicleMode +
      "\nAccess: " + (roadAccess(p) ? "permitted by road attributes" : "not permitted") +
      (isRoundaboutLink(p) ? "\nRoundabout: first-to-last coordinate direction" : "");
    box.append(title, details);
    return box;
  });

  // Replace Leaflet's automatic popup click handler so map-origin mode can
  // consume road clicks without opening a popup. In other modes, retain it.
  layer.off("click", layer._openPopup, layer);
  layer.on("click", event => {
    if ($("startMode")?.value === "map") {
      // Let the map-level click handler process the click exactly once.
      // Stopping propagation here can prevent origin selection on some renderers.
      map.closePopup();
      return;
    }
    layer.openPopup(event.latlng);
  });
}

function reportAccessData(data) {
  const roadFeatures = features(data, ROADS_FILE);
  const invalid = roadFeatures.filter(feature => {
    const p = feature.properties || {};
    const type = roadField(p, "type");
    const car = roadField(p, "car");
    const truck = roadField(p, "truck");
    return !["major", "minor", "local", "public", "haul", "community", "main", "emergency"].includes(type) ||
      (type !== "emergency" && (!["yes", "no"].includes(truck) ||
      (car !== "" && !["yes", "no"].includes(car))));
  });
  const invalidGeometry = roadFeatures.filter(feature => {
    const geometry = feature.geometry;
    const parts = geometry?.type === "LineString" ? [geometry.coordinates] :
      geometry?.type === "MultiLineString" ? geometry.coordinates : [];
    return !parts.some(part => Array.isArray(part) && part.length >= 2);
  });
  if (invalid.length) console.warn("Roads with unsupported type/access fields", invalid.map(f => f.properties));
  if (invalidGeometry.length) console.warn("Roads skipped because they have no usable line geometry:", invalidGeometry.length);
  return invalid.length + invalidGeometry.length;
}

function refreshVehicleRoads() {
  if (!displayedRoadLayer) return;
  displayedRoadLayer.setStyle(roadStyle);
  displayedRoadLayer.eachLayer(layer => { if (layer.isPopupOpen()) layer.closePopup(); });
}

async function changeVehicle() {
  if (vehicleChangeInProgress) return;
  const switchStartedAt = performance.now();
  const timing = {};
  const mark = (name, startedAt) => {
    const endedAt = performance.now();
    timing[name] = Number(((endedAt - startedAt) / 1000).toFixed(3));
    window.recordMapLoadTiming?.("Vehicle switch: " + name, startedAt, endedAt);
  };
  // Preserve the selected destination by its stable name, not its
  // vehicle-specific location-array index. Keep the active start mode and
  // map-click origin; prepareRoutingStart will reattach that origin to the
  // newly selected vehicle's permitted network.
  const selectedDestinationName = selectedDestination()?.name || null;
  const selectedStartMode = $("startMode").value;

  setVehicleUpdating(true);
  setRoutesLoading(true);
  const paintStartedAt = performance.now();
  // Let the browser paint the progress indicator before graph construction starts.
  await new Promise(resolve => requestAnimationFrame(() => resolve()));
  mark("allow progress dialog to paint", paintStartedAt);
  clearRoute();
  vehicleMode = $("vehicleType").value;
  let networkSource = "prebuilt routing network";
  try {
    const { r, d, metadata } = networkInputs;
    const networkStartedAt = performance.now();
    await build(r, d, metadata);
    mark("build selected vehicle network", networkStartedAt);

    const destinationsStartedAt = performance.now();
    buildDestinationOptions();

    // Restore the selected LAAR against the new vehicle-specific location
    // array. Area-only destinations remain selectable as well.
    const retainedDestination = selectedDestinationName
      ? destinationOptions.find(option => option.name === selectedDestinationName)
      : null;
    $("end").value = retainedDestination
      ? (retainedDestination.hasAccessPoint
          ? String(retainedDestination.index)
          : "missing:" + retainedDestination.name)
      : "";
    // Keep the user's search text and the chosen start mode unchanged.
    $("startMode").value = selectedStartMode;
    renderDestinationOptions();
    mark("prepare and render destination options", destinationsStartedAt);

    const mapRefreshStartedAt = performance.now();
    refreshVehicleRoads();
    updateDestinationUrl(retainedDestination?.name || null);
    mark("refresh map and controls", mapRefreshStartedAt);

    if (retainedDestination) {
      status(vehicleMode + ": updating route to " + retainedDestination.name + "…");
      calculate();
    } else {
      status(vehicleMode + ": " + roads.length + " eligible roads. Select a destination to calculate a route.");
    }
  } catch (error) {
    roads = [];
    adjacency = new Map();
    locations.forEach(location => { location.valid = false; });
    refreshVehicleRoads();
    status("Vehicle network error: " + error.message);
    console.error(error);
  } finally {
    mark("TOTAL", switchStartedAt);
    console.info("[Vehicle route diagnostics]", {
      vehicle: vehicleMode,
      networkSource,
      timingsSeconds: timing,
      eligibleRoads: roads.length,
      graphNodes: nodes.size,
      destinations: destinationOptions.length,
      graphBuild: networkSource
    });
    setVehicleUpdating(false);
    setRoutesLoading(false);
  }
}

/* Endpoint-first origin/destination attachment; coordinates are projected metres. */
function snapToNetwork(point, eligibleRoads = roads) {
  let endpointMatch = null;
  for (const road of eligibleRoads) {
    const endpoints = [
      { q: road.pts[0], m: 0, node: road.startNode },
      { q: road.pts[road.pts.length - 1], m: road.ms[road.ms.length - 1], node: road.endNode }
    ];
    for (const endpoint of endpoints) {
      const offset = dist(point, endpoint.q);
      if (offset <= ENDPOINT_SNAP_DISTANCE && (!endpointMatch || offset < endpointMatch.offset)) {
        endpointMatch = { road, ...endpoint, offset, snapType: "endpoint" };
      }
    }
  }
  if (endpointMatch) return endpointMatch;
  let roadMatch = null;
  for (const road of eligibleRoads) {
    const candidate = nearest(point, road.pts);
    if (!Number.isFinite(candidate.offset)) continue;
    if (!roadMatch || candidate.offset < roadMatch.offset) {
      roadMatch = { road, q: candidate.q, m: candidate.m, node: null,
        offset: candidate.offset, snapType: "road" };
    }
  }
  return roadMatch;
}


const ROAD_CUT_TOLERANCE = 0.01;

const UTM =
  "+proj=utm +zone=38 +datum=WGS84 +units=m +no_defs";


/* SHARED GLOBALS */

const $ = id => document.getElementById(id);

const status = _text => {
  // Status messages are intentionally not rendered as an on-screen dialog.
};

let map;
let siteBounds;
window.siteBoundaryData = null;

let routeLayer = null;
let routeOutlineLayer = null;
let startConnectorLayer = null;


function clearRouteFailureBanner() {
  const existing = document.getElementById("routeFailureBanner");
  if (existing) existing.remove();
}

function showRouteFailureBanner(message) {
  clearRouteFailureBanner();
  const container = document.getElementById("map");
  if (!container) return;
  const banner = document.createElement("div");
  banner.id = "routeFailureBanner";
  banner.className = "route-failure-banner";
  banner.setAttribute("role", "alert");

  const text = document.createElement("span");
  text.className = "route-failure-banner__text";
  text.textContent = message;
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "×";
  close.setAttribute("aria-label", "Dismiss route error");
  close.title = "Dismiss";
  close.className = "route-failure-banner__close";
  close.addEventListener("click", () => banner.remove());
  banner.append(text, close);
  container.appendChild(banner);
}

let selectedAreaLayer = null;

let locations = [];
let roads = [];
let allRoadCandidates = [];

let nodes = new Map();
let adjacency = new Map();


let roadConnections = [];
let interiorConnections = [];

let destinationAreas = new Map();
let ignoredDestinationNames = [];

let destinationOptions = [];
let destinationSelectionMode = false;
let destinationSelectionLayer = null;
let selectedContractors = new Set();
let selectedDestinationTypes = new Set();

let costMode = "distance";
const routeEstimateSpeedKmh = 30;


/* DATA LOADING */

(function installMapLoadDiagnostics() {
  const state = window.mapLoadTimingState = {
    startedAt: performance.now(),
    entries: []
  };

  window.recordMapLoadTiming = function (label, startedAt, endedAt = performance.now()) {
    const duration = Math.max(0, endedAt - startedAt);
    state.entries.push({ label, duration, elapsed: endedAt - state.startedAt });
    const list = document.getElementById("mapLoadTimings");
    const summary = document.getElementById("mapLoadTimingSummary");
    if (list) {
      list.replaceChildren();
      state.entries.forEach(entry => {
        const item = document.createElement("li");
        item.textContent = entry.label + ": " + (entry.duration / 1000).toFixed(2) +
          " s (+" + (entry.elapsed / 1000).toFixed(2) + " s after scripts start)";
        list.appendChild(item);
      });
    }
    if (summary) {
      summary.textContent = "Elapsed since app scripts started: " +
        ((performance.now() - state.startedAt) / 1000).toFixed(2) +
        " s. Timings are measured in this browser session.";
    }
  };

  window.updateMapLoadTimingSummary = function () {
    const summary = document.getElementById("mapLoadTimingSummary");
    if (summary) {
      summary.textContent = "Elapsed since app scripts started: " +
        ((performance.now() - state.startedAt) / 1000).toFixed(2) +
        " s. Timings are measured in this browser session.";
    }
  };
})();

async function read(filename, optional = false) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const response = await fetch(filename, {
      cache: "no-store",
      signal: controller.signal
    });

    if (!response.ok) {
      if (optional && response.status === 404) {
        return {};
      }

      throw new Error(
        "Cannot load " + filename + ": HTTP " + response.status
      );
    }

    const text = await response.text();

    try {
      return JSON.parse(text);
    } catch (error) {
      throw new Error(
        filename + " is not valid JSON: " + error.message
      );
    }

  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(
        "Loading " + filename + " exceeded 60 seconds."
      );
    }

    throw error;

  } finally {
    clearTimeout(timeout);
  }
}


function features(data, filename) {
  if (
    !data ||
    data.type !== "FeatureCollection" ||
    !Array.isArray(data.features)
  ) {
    throw new Error(
      filename + " must contain a GeoJSON FeatureCollection."
    );
  }

  return data.features;
}


function canonicalDestinationName(name) {
  const value = String(name ?? "").trim();
  // Asset polygons may use underscores where their matching access-point
  // names use hyphens. Keep the ASSET- prefix and canonicalise separators
  // so both destination tables resolve to the same destination.
  return /^ASSET-/i.test(value) ? value.replace(/_/g, "-") : value;
}


function nameOf(properties, label) {
  const value = properties?.Name ?? properties?.name;

  if (
    value === undefined ||
    value === null ||
    String(value).trim() === ""
  ) {
    throw new Error(
      label + " is missing Name/name. Available fields: " +
      (Object.keys(properties || {}).join(", ") || "none")
    );
  }

  return String(value);
}


/* COORDINATES */

function validatePosition(coordinates, label) {
  if (
    !Array.isArray(coordinates) ||
    coordinates.length < 2 ||
    !Number.isFinite(coordinates[0]) ||
    !Number.isFinite(coordinates[1])
  ) {
    throw new Error(label + " has invalid coordinates.");
  }

  if (
    Math.abs(coordinates[0]) > 180 ||
    Math.abs(coordinates[1]) > 90
  ) {
    throw new Error(
      label + " must use EPSG:4326 longitude/latitude."
    );
  }

  return [coordinates[0], coordinates[1]];
}


function pointOf(feature, label) {
  const geometry = feature.geometry;

  if (geometry?.type === "Point") {
    return validatePosition(geometry.coordinates, label);
  }

  if (
    geometry?.type === "MultiPoint" &&
    geometry.coordinates?.length === 1
  ) {
    return validatePosition(geometry.coordinates[0], label);
  }

  throw new Error(
    label + " must be a Point or single-point MultiPoint."
  );
}


function xy(coordinates) {
  const point = proj4("EPSG:4326", UTM, coordinates);

  if (!point.every(Number.isFinite)) {
    throw new Error("Unable to transform coordinates.");
  }

  return point;
}


function ll(point) {
  const coordinates = proj4(UTM, "EPSG:4326", point);
  return [coordinates[1], coordinates[0]];
}

function dist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}


/* POLYGON LOOKUP */

function loadDestinationAreas(data) {
  destinationAreas = new Map();

  for (
    const feature of features(data, "data/destination_areas.geojson")
  ) {
    const name = canonicalDestinationName(nameOf(feature.properties, "Destination area"));
    const geometry = feature.geometry;

    if (
      !geometry ||
      !["Polygon", "MultiPolygon"].includes(geometry.type)
    ) {
      throw new Error(
        "LAAR " + name + " must be Polygon or MultiPolygon."
      );
    }

    const polygons = geometry.type === "Polygon"
      ? [geometry.coordinates]
      : geometry.coordinates;

    if (!Array.isArray(polygons) || !polygons.length) {
      throw new Error("LAAR " + name + " has empty geometry.");
    }

    for (const polygon of polygons) {
      if (!Array.isArray(polygon) || !polygon.length) {
        throw new Error("LAAR " + name + " has no rings.");
      }

      for (const ring of polygon) {
        if (!Array.isArray(ring) || ring.length < 4) {
          throw new Error("Invalid polygon ring: " + name);
        }

        ring.forEach(coordinate => {
          validatePosition(coordinate, "LAAR " + name);
        });

        const first = ring[0];
        const last = ring[ring.length - 1];

        if (first[0] !== last[0] || first[1] !== last[1]) {
          throw new Error("Unclosed polygon ring: " + name);
        }
      }
    }

    if (!destinationAreas.has(name)) {
      destinationAreas.set(name, []);
    }

    destinationAreas.get(name).push(feature);
  }
}


function nearest(point, points) {
  let best = { offset: Infinity };
  let walked = 0;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const length = dist(a, b);

    if (!length) continue;

    const fraction = Math.max(
      0,
      Math.min(
        1,
        (
          (point[0] - a[0]) * (b[0] - a[0]) +
          (point[1] - a[1]) * (b[1] - a[1])
        ) / (length * length)
      )
    );

    const q = [
      a[0] + fraction * (b[0] - a[0]),
      a[1] + fraction * (b[1] - a[1])
    ];

    const offset = dist(point, q);

    if (offset < best.offset) {
      best = {
        offset,
        m: walked + fraction * length,
        q
      };
    }

    walked += length;
  }

  return best;
}


function at(road, position) {
  for (let i = 0; i < road.pts.length - 1; i++) {
    if (position <= road.ms[i + 1]) {
      const span = road.ms[i + 1] - road.ms[i];
      const fraction = span
        ? (position - road.ms[i]) / span
        : 0;

      const a = road.pts[i];
      const b = road.pts[i + 1];

      return [
        a[0] + fraction * (b[0] - a[0]),
        a[1] + fraction * (b[1] - a[1])
      ];
    }
  }

  return road.pts[road.pts.length - 1];
}


function section(road, startPosition, endPosition) {
  return [
    at(road, startPosition),

    ...road.pts.filter((point, i) => {
      return (
        road.ms[i] > startPosition &&
        road.ms[i] < endPosition
      );
    }),

    at(road, endPosition)
  ];
}


/* BUILD BASE GRAPH */

async function build(
  roadData,
  destinationData,
  metadata
) {
  nodes = new Map();
  adjacency = new Map();
  const topology = prebuiltRoutingNetwork?.schemaVersion === 1 ? prebuiltRoutingNetwork : null;
  if (!topology) throw new Error("Backend road-shape routing network is unavailable. Run the Build routing network workflow.");
  prebuiltRoutingLinks = topology
    ? new Map(topology.links.map(link => [link.sourceFeatureIndex + ":" + link.sourcePartIndex, link]))
    : null;

  roads = [];
  allRoadCandidates = [];
  locations = [];
  roadConnections = [];
  interiorConnections = [];
  ignoredDestinationNames = [];

  // Use each road's GeoJSON speed (km/h). The fallback is only for older
  // road features that do not provide a valid positive speed.

  status("Building network: junctions and roads…");

  const junctionLoadStartedAt = performance.now();
  if (topology) {
    for (const node of topology.nodes) {
      const point = node.xy;
      nodes.set(node.id, point);
    }
  }
  window.recordMapLoadTiming?.("Build: load backend road-shape topology", junctionLoadStartedAt);
  const roadProcessingStartedAt = performance.now();
  const roadIds = new Set();
  const endpointErrors = [];
  let skippedRoadParts = 0;
  const roadFeatures = features(roadData, "data/roads.geojson");

  for (let featureIndex = 0; featureIndex < roadFeatures.length; featureIndex++) {
    const feature = roadFeatures[featureIndex];
    const p = feature.properties || {};
    const geometry = feature.geometry;
    const rawId = p.road_id ?? p.id;
    const baseId = rawId !== undefined && rawId !== null && String(rawId).trim() !== ""
      ? String(rawId).trim()
      : "R_" + String(featureIndex + 1).padStart(4, "0");

    let coordinateParts;
    if (geometry?.type === "LineString") coordinateParts = [geometry.coordinates];
    else if (geometry?.type === "MultiLineString") {
      coordinateParts = Array.isArray(geometry.coordinates) ? geometry.coordinates : [];
    } else {
      skippedRoadParts++;
      continue;
    }

    const usableParts = coordinateParts
      .map((part, sourcePartIndex) => ({ part, sourcePartIndex }))
      .filter(item => Array.isArray(item.part) && item.part.length >= 2)
      .map(({ part, sourcePartIndex }) => ({
        sourcePartIndex,
        points: part.map(coordinate => xy(validatePosition(coordinate, "Road " + baseId)))
      }))
      .map(part => {
        let geometryLength = 0;
        for (let i = 1; i < part.points.length; i++) {
          geometryLength += dist(part.points[i - 1], part.points[i]);
        }
        return { ...part, geometryLength };
      })
      .filter(part => Number.isFinite(part.geometryLength) && part.geometryLength > 0);

    if (!usableParts.length) {
      skippedRoadParts++;
      continue;
    }
    const totalGeometryLength = usableParts.reduce((sum, part) => sum + part.geometryLength, 0);

    for (let partIndex = 0; partIndex < usableParts.length; partIndex++) {
      const part = usableParts[partIndex];
      const id = usableParts.length > 1 ? baseId + "_P" + (partIndex + 1) : baseId;
      if (roadIds.has(id)) throw new Error("Duplicate road: " + id);
      roadIds.add(id);

      const points = part.points;
      allRoadCandidates.push({
        id, sourceFeatureIndex: featureIndex, sourcePartIndex: part.sourcePartIndex,
        properties: p, pts: points
      });

      const topologyLink = prebuiltRoutingLinks.get(featureIndex + ":" + part.sourcePartIndex);
      if (!topologyLink) {
        throw new Error("Backend routing topology is missing road part " + featureIndex + ":" + part.sourcePartIndex + ".");
      }
      if (!roadAccess(p, vehicleMode) || (vehicleMode !== "emergency" && topologyLink.access?.[vehicleMode] !== "yes")) continue;

      const separation = dist(points[0], points[points.length - 1]);
      const start = { id: topologyLink.startNode };
      const end = { id: topologyLink.endNode };
      if (start.id === end.id && separation > 0.01) {
        endpointErrors.push(id + ": distinct endpoints collapse.");
        continue;
      }

      const startPoint = nodes.get(start.id);
      const endPoint = nodes.get(end.id);
      if (!startPoint || !endPoint) {
        throw new Error("Backend routing topology references a missing endpoint node for road " + id + ".");
      }
      points[0] = startPoint;
      points[points.length - 1] = endPoint;
      const measures = [0];
      for (let i = 1; i < points.length; i++) {
        measures.push(measures[i - 1] + dist(points[i - 1], points[i]));
      }

      const geometryLength = measures[measures.length - 1];
      const sourceLength = Number(p.length);
      const length = Number.isFinite(sourceLength) && sourceLength > 0
        ? sourceLength * (part.geometryLength / totalGeometryLength)
        : geometryLength;
      const rawSpeed = Number(p.speed);
      const speedKmh = p.speed !== undefined && p.speed !== null &&
        String(p.speed).trim() !== "" && Number.isFinite(rawSpeed) && rawSpeed > 0
        ? rawSpeed
        : routeEstimateSpeedKmh;
      let direction = String(p.direction || "both").trim().toLowerCase();
      const roundabout = isRoundaboutLink(p);
      if (direction === "one") direction = "forward";
      if (["two-way", "twoway", "bidirectional"].includes(direction)) direction = "both";
      if (roundabout) direction = "forward";

      if (!Number.isFinite(length) || length <= 0 || geometryLength <= 0) {
        throw new Error("Invalid road length: " + id);
      }
      if (!["both", "forward", "reverse"].includes(direction)) {
        throw new Error("Invalid road direction: " + id + " (" + direction + ")");
      }

      roads.push({
        id, sourceFeatureIndex: featureIndex, sourcePartIndex: part.sourcePartIndex,
        name: p.Name || p.name || id,
        startNode: start.id, endNode: end.id,
        pts: points, ms: measures, length, direction, roundabout,
        speedKmh, properties: p,
        type: roadField(p, "type"), truck: roadField(p, "truck"),
        cuts: topologyLink
          ? topologyLink.cuts.map(cut => ({ m: cut.m, node: cut.node }))
          : [
              { m: 0, node: start.id },
              { m: geometryLength, node: end.id }
            ]
      });
      roadConnections.push({ road_id: id, start_node: start.id, end_node: end.id });
    }
  }

  if (skippedRoadParts) {
    console.warn("Skipped road features/parts with unsupported or empty geometry:", skippedRoadParts);
  }

  if (endpointErrors.length) {
    throw new Error(endpointErrors.slice(0, 5).join("\n"));
  }

  // Empty vehicle networks remain switchable but cannot produce routes.

  window.recordMapLoadTiming?.("Build: process road features and match endpoints", roadProcessingStartedAt);
  const interiorConnectionStartedAt = performance.now();
  interiorConnections = Array.isArray(topology.connections) ? topology.connections : [];
  window.recordMapLoadTiming?.("Build: use backend road-shape connections", interiorConnectionStartedAt);

  status("Building network: attaching destinations…");

  const locationAttachmentStartedAt = performance.now();
  const datasets = [
    ["destination", destinationData, "data/destination_points.geojson"]
  ];

  for (const [kind, data, filename] of datasets) {
    const usedNames = new Set();

    const sourceFeatures = features(data, filename);
    for (let sourceFeatureIndex = 0; sourceFeatureIndex < sourceFeatures.length; sourceFeatureIndex++) {
      const feature = sourceFeatures[sourceFeatureIndex];
      const name = String(feature.properties?.name ?? "").trim();
      if (!name) {
        throw new Error(
          filename + " feature " + sourceFeatureIndex +
          " is missing the required name property."
        );
      }
      const destinationType = kind === "destination"
        ? String(feature.properties?.type ?? "").trim()
        : "";

      if (kind === "destination" && !["WAN", "LAAR", "ASSET", "CARPARK"].includes(destinationType)) {
        throw new Error(
          "Destination " + name + " has invalid type '" + destinationType +
          "'. Expected WAN, LAAR, ASSET, or CARPARK."
        );
      }

      if (usedNames.has(name)) {
        ignoredDestinationNames.push(name);
        console.warn("Ignoring duplicate destination:", name);
        continue;
      }

      usedNames.add(name);

      const point = xy(pointOf(feature, kind + " " + name));
      let match;
      // Identify the nearest mapped road across all road classes first.
      // Never bypass a closer haul/public road that this vehicle cannot use.
      let nearestMappedRoad = null;
      for (const candidate of allRoadCandidates) {
        const projection = nearest(point, candidate.pts);
        if (Number.isFinite(projection.offset) &&
            (!nearestMappedRoad || projection.offset < nearestMappedRoad.offset)) {
          nearestMappedRoad = { candidate, ...projection };
        }
      }
      const permittedRoad = nearestMappedRoad
        ? roads.find(candidate => candidate.id === nearestMappedRoad.candidate.id)
        : null;

      // Destination points attach only to the nearest road permitted for this vehicle.
      match = permittedRoad ? snapToNetwork(point, [permittedRoad]) : null;
      const best = match || { offset: Infinity };
      const road = match?.road || null;

      if (!road || !Number.isFinite(best.offset)) {
        locations.push({
          name, kind, type: destinationType, sourceFeatureIndex, point, node: null, offset: Infinity, valid: false,
          snapType: "unavailable",
          nearestRoadType: nearestMappedRoad
            ? roadField(nearestMappedRoad.candidate.properties, "type")
            : "",
          nearestRoadTruck: nearestMappedRoad
            ? roadField(nearestMappedRoad.candidate.properties, "truck")
            : "",
          nearestRoadOffset: nearestMappedRoad?.offset ?? Infinity,
          contractor: kind === "destination" ? String(feature.properties?.contractor ?? "").trim() : "",
          emergency: kind === "destination" && String(feature.properties?.emergency ?? "no").trim().toLowerCase() === "yes",
          operatingHours: feature.properties?.operating_hours,
          permittedVehicleTypes: feature.properties?.permitted_vehicle_types
        });
        continue;
      }

      let cut = best.snapType === "endpoint"
        ? { m: best.m, node: best.node }
        : road.cuts.find(item => Math.abs(item.m - best.m) <= ROAD_CUT_TOLERANCE);

      if (!cut) {
        let id = "__location_" + locations.length;
        while (nodes.has(id)) id += "_";

        cut = { m: best.m, node: id };
        road.cuts.push(cut);
        nodes.set(id, best.q);
      }

      locations.push({
        name,
        kind,
        type: destinationType,
        sourceFeatureIndex,
        point,
        node: cut.node,
        offset: best.offset,
        valid: best.offset <= MAX_SNAP,
        snapType: best.snapType,
        attachedRoadId: road.id,
        nearestRoadType: nearestMappedRoad
          ? roadField(nearestMappedRoad.candidate.properties, "type")
          : "",
        nearestRoadTruck: nearestMappedRoad
          ? roadField(nearestMappedRoad.candidate.properties, "truck")
          : "",
        nearestRoadOffset: nearestMappedRoad?.offset ?? Infinity,
        contractor: kind === "destination" ? String(feature.properties?.contractor ?? "").trim() : "",
          emergency: kind === "destination" && String(feature.properties?.emergency ?? "no").trim().toLowerCase() === "yes",
        package: kind === "destination" ? String(feature.properties?.package ?? "").trim() : "",
        operatingHours: feature.properties?.operating_hours,
        permittedVehicleTypes: feature.properties?.permitted_vehicle_types
      });
    }
  }

  window.recordMapLoadTiming?.("Build: attach destinations to roads", locationAttachmentStartedAt);
  const adjacencyStartedAt = performance.now();
  for (const id of nodes.keys()) adjacency.set(id, []);

  // Intentional shared-position IDs join without duplicating road distance.
  const roadLookup = new Map(roads.map(road => [road.id, road]));
  for (const connection of interiorConnections) {
    if (!connection.shared_position) continue;
    const a = connection.node;
    const b = connection.connected_node;
    const road = roadLookup.get(connection.road_id);
    if (!road || !adjacency.has(a) || !adjacency.has(b) || a === b) continue;
    for (const [from, to] of [[a, b], [b, a]]) {
      const edges = adjacency.get(from);
      if (edges.some(edge => edge.to === to && edge.topologyConnection)) continue;
      edges.push({ to, length: 0, seconds: 0, weight: 0, pts: [],
        name: road.name, roadId: road.id, topologyConnection: true });
    }
  }


  for (const road of roads) {
    road.cuts.sort((a, b) => a.m - b.m);

    for (let i = 0; i < road.cuts.length - 1; i++) {
      const a = road.cuts[i];
      const b = road.cuts[i + 1];

      if (b.m <= a.m) continue;

      const length =
        road.length * (b.m - a.m) /
        road.ms[road.ms.length - 1];

      const seconds = length / (road.speedKmh / 3.6);
      const points = section(road, a.m, b.m);

      if (road.direction !== "reverse") {
        adjacency.get(a.node).push({
          to: b.node,
          length,
          seconds,
          weight: length,
          pts: points,
          name: road.name,
          roadId: road.id
        });
      }

      if (road.direction !== "forward") {
        adjacency.get(b.node).push({
          to: a.node,
          length,
          seconds,
          weight: length,
          pts: [...points].reverse(),
          name: road.name,
          roadId: road.id
        });
      }
    }
  }
  window.recordMapLoadTiming?.("Build: create directed road edges", adjacencyStartedAt);
}


/* DISPLAY-ONLY SITE GATE MARKERS */

function gateSvg() {
  return `
    <svg class="security-guard-symbol" viewBox="0 0 44 44" aria-hidden="true" focusable="false">
      <path class="security-guard-symbol__body" d="M3.5 41c.6-12.8 6.8-20 18.5-20s17.9 7.2 18.5 20z"/>
      <circle class="security-guard-symbol__head" cx="22" cy="14.5" r="6"/>
      <path class="security-guard-symbol__cap" d="M13.5 13a8.5 8.5 0 0 1 17 0v1.5h-17z"/>
      <path class="security-guard-symbol__badge" d="M22 25l3 3-3 3-3-3z"/>
    </svg>
  `;
}

function createGateIcon() {
  return L.divIcon({
    className: "laar-gate-icon",
    html: `<div class="laar-gate-marker">${gateSvg()}</div>`,
    iconSize: [44, 44],
    iconAnchor: [22, 22],
    tooltipAnchor: [0, -22]
  });
}

function renderGateMarkers(gateData) {
  const features = Array.isArray(gateData?.features) ? gateData.features : [];
  const markers = [];

  for (const feature of features) {
    if (feature?.geometry?.type !== "Point") continue;
    const coordinates = feature.geometry.coordinates;
    if (!Array.isArray(coordinates) || coordinates.length < 2 ||
        !coordinates.slice(0, 2).every(Number.isFinite)) continue;

    const properties = feature.properties || {};
    const name = String(properties.Name ?? properties.name ?? properties.ShortName ?? "").trim();
    if (!name) continue;

    const marker = L.marker([coordinates[1], coordinates[0]], {
      icon: createGateIcon(),
      pane: "gateMarkerPane",
      title: name,
      alt: "Site gate: " + name,
      interactive: false,
      keyboard: false,
      riseOnHover: false
    });
    marker.bindTooltip(name, {
      permanent: true,
      direction: "top",
      offset: [0, 0],
      className: "laar-gate-label",
      interactive: false
    });
    markers.push(marker);
  }

  if (window.laarGateMarkerLayer) map.removeLayer(window.laarGateMarkerLayer);
  window.laarGateMarkerLayer = L.layerGroup(markers).addTo(map);
  console.info("Rendered display-only site gates:", markers.length);
}


/* MAP LEGEND */

function addMapLegend() {
  const legend = L.control({ position: "bottomright" });

  legend.onAdd = () => {
    const container = L.DomUtil.create("div", "map-legend");

    container.innerHTML = `
      <div class="map-legend__title">Map key</div>
      <div class="map-legend__row"><svg class="map-key-svg" width="30" height="8" viewBox="0 0 30 8" aria-hidden="true"><path d="M3 4 H27" stroke="#7189A8" stroke-width="6" stroke-linecap="round"/><path d="M3 4 H27" stroke="#92A9C6" stroke-width="4" stroke-linecap="round"/></svg><span>Main Road</span></div>
      <div class="map-legend__row"><svg class="map-key-svg" width="30" height="8" viewBox="0 0 30 8" aria-hidden="true"><path d="M3 4 H27" stroke="#B0C2D4" stroke-width="5" stroke-linecap="round"/><path d="M3 4 H27" stroke="#D9E1E8" stroke-width="3.5" stroke-linecap="round"/></svg><span>Minor Roads</span></div>
      <div class="map-legend__row"><svg class="map-key-svg" width="30" height="8" viewBox="0 0 30 8" aria-hidden="true"><path d="M3 4 H27" stroke="#7189A8" stroke-width="6" stroke-linecap="round"/><path d="M3 4 H27" stroke="#92A9C6" stroke-width="4" stroke-linecap="round"/></svg><span>Haul road</span></div>
      <div class="map-legend__row">
        <span class="legend-gate">${gateSvg()}</span>
        <span>Site gate</span>
      </div>
      <div class="map-legend__row">
        <span class="legend-location"></span>
        <span>Live location</span>
      </div>
      <div class="map-legend__row">
        <svg class="map-key-svg map-key-destination" width="30" height="20" viewBox="0 0 30 20" aria-hidden="true"><rect x="2" y="2" width="26" height="16" rx="1" fill="#3388ff" fill-opacity="0.25" stroke="#3388ff" stroke-width="2"/></svg>
        <span>Destination</span>
      </div>
      <div class="map-legend__row">
        <svg class="map-key-svg map-key-route" width="30" height="8" viewBox="0 0 30 8" aria-hidden="true"><path d="M3 4 H27" stroke="#175cd3" stroke-width="6" stroke-linecap="round"/></svg>
        <span>Road-network route</span>
      </div>
    `;

    L.DomEvent.disableClickPropagation(container);
    L.DomEvent.disableScrollPropagation(container);

    return container;
  };

  legend.addTo(map);
}


/* SEARCHABLE DESTINATION SELECTOR */

function searchKey(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}


function buildDestinationOptions() {
  const pointIndexes = new Map();
  locations.forEach((location, index) => {
    const name = canonicalDestinationName(location.name);
    if (location.kind === "destination" && !pointIndexes.has(name)) {
      pointIndexes.set(name, {location, index});
    }
  });

  // Include every named destination from either source. A polygon without a
  // matching access point remains selectable so its area can still be shown.
  const names = new Set([...destinationAreas.keys(), ...pointIndexes.keys()]);
  destinationOptions = [...names].map(name => {
    const match = pointIndexes.get(name);
    const typeFromName = name.match(/^(?:DGII-)?([^-]+)-/i)?.[1] || "";
    return {
      index: match?.index ?? null,
      name,
      type: match?.location.type || typeFromName,
      valid: match?.location.valid ?? false,
      contractor: match?.location.contractor || "",
      emergency: match?.location.emergency === true,
      package: match?.location.package || "",
      hasPolygon: destinationAreas.has(name),
      hasAccessPoint: Boolean(match),
      reachable: null
    };
  }).filter(item => emergencyMode || !item.emergency);
}

function destinationMatchesActiveFilters(item) {
  return (!selectedContractors.size || selectedContractors.has(item.contractor)) &&
    (!selectedDestinationTypes.size ||
      selectedDestinationTypes.has(String(item.type || "").toUpperCase()));
}

function clearDestinationSelectionLayer() {
  if (destinationSelectionLayer && map?.hasLayer(destinationSelectionLayer)) {
    map.removeLayer(destinationSelectionLayer);
  }
  destinationSelectionLayer = null;
}

function renderDestinationSelectionLayer() {
  clearDestinationSelectionLayer();
  if (!destinationSelectionMode || !map) return;

  const allowedNames = new Set(
    destinationOptions
      .filter(item => item.hasPolygon && destinationMatchesActiveFilters(item))
      .map(item => item.name)
  );
  const visibleFeatures = [...destinationAreas.entries()]
    .filter(([name]) => allowedNames.has(name))
    .flatMap(([, features]) => features);

  if (!visibleFeatures.length) {
    status("No destination areas match the current filters.");
    return;
  }

  destinationSelectionLayer = L.geoJSON(
    { type: "FeatureCollection", features: visibleFeatures },
    {
      pane: "destinationSelectionPane",
      bubblingMouseEvents: true,
      style: feature => {
        const name = canonicalDestinationName(nameOf(feature.properties || {}, "Destination area"));
        const selected = selectedDestination()?.name === name;
        return {
          color: selected ? themeColor("--map-area-outline") : "#2874B8",
          weight: selected ? 3 : 1.8,
          opacity: 1,
          fillColor: selected ? themeColor("--map-area-fill") : "#58A6E7",
          fillOpacity: selected ? 0.22 : 0.12,
          lineJoin: "round"
        };
      },
      onEachFeature: (feature, layer) => {
        const name = canonicalDestinationName(nameOf(feature.properties || {}, "Destination area"));
        layer.bindTooltip(name, { sticky: true, className: "destination-map-tooltip" });
        layer.on("mouseover", () => layer.setStyle({ weight: 3, fillOpacity: 0.24 }));
        layer.on("mouseout", () => layer.setStyle({
          weight: selectedDestination()?.name === name ? 3 : 1.8,
          fillOpacity: selectedDestination()?.name === name ? 0.22 : 0.12
        }));
        // Map-level click handling performs the hit test. Keeping polygon
        // events bubbling ensures that handler also works with Leaflet's
        // Canvas renderer (preferCanvas is enabled for this map).
      }
    }
  ).addTo(map);
}

function setDestinationSelectionMode(enabled) {
  destinationSelectionMode = Boolean(enabled);
  const radio = document.querySelector('input[name="destinationModeChoice"][value="map"]');
  if (radio) radio.checked = destinationSelectionMode;
  const listRadio = document.querySelector('input[name="destinationModeChoice"][value="list"]');
  if (listRadio) listRadio.checked = !destinationSelectionMode;
  if (typeof setMapClickHitAreaEnabled === "function") {
    setMapClickHitAreaEnabled(destinationSelectionMode || $("startMode")?.value === "map");
  }
  renderDestinationSelectionLayer();
  if (destinationSelectionMode) {
    // Remove any previously calculated route and its map highlights before
    // presenting destination areas for selection.
    clearRoute();
    
    clearRouteFailureBanner();
    map?.closePopup();
    status("Select a highlighted destination area on the map. This does not change the starting location.");
  }
}

function selectDestinationFromMap(name) {
  name = canonicalDestinationName(name);
  const item = destinationOptions.find(option =>
    option.name === name && option.hasPolygon && destinationMatchesActiveFilters(option)
  );
  if (!item) return;

  const end = $("end");
  end.value = item.hasAccessPoint ? String(item.index) : "missing:" + item.name;
  setDestinationSelectionMode(false);
  renderDestinationOptions();
  end.dispatchEvent(new Event("change", { bubbles: true }));
}

function renderDestinationOptions() {
  const previous = $("end").value;
  const query = searchKey($("destinationSearch").value);
  const contractorFiltered = selectedContractors.size > 0;
  const typeFiltered = selectedDestinationTypes.size > 0;
  const matchesFilters = item =>
    (!contractorFiltered || selectedContractors.has(item.contractor)) &&
    (!typeFiltered || selectedDestinationTypes.has(String(item.type || "").toUpperCase()));
  const matching = destinationOptions.filter(item =>
    matchesFilters(item) && searchKey(item.name).includes(query)
  );
  const optionValue = item => item.hasAccessPoint ? String(item.index) : "missing:" + item.name;
  const selected = destinationOptions.find(item => optionValue(item) === previous && matchesFilters(item));
  const visible = [...matching];
  const retained = selected && !visible.some(item => item.index === selected.index);
  if (retained) visible.push(selected);
  visible.sort((a, b) => {
    const left = searchKey(a.name);
    const right = searchKey(b.name);
    const rank = value => !query ? 0 : value === query ? 0 : value.startsWith(query) ? 1 : 2;
    return rank(left) - rank(right) || a.name.localeCompare(b.name, undefined, { numeric: true });
  });
  const end = $("end");
  const pickerToggle = $("destinationPickerToggle");
  const pickerList = $("destinationPickerList");
  end.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = matching.length ? "Select destination…" : "No destinations match";
  end.appendChild(placeholder);
  for (const item of visible) {
    const option = document.createElement("option");
    option.value = item.hasAccessPoint ? String(item.index) : "missing:" + item.name;
    option.textContent = item.name +
      (item.contractor && item.contractor !== "-" ? " — " + item.contractor : "") +
      (item.reachable === false ? " — no route found" : "");
    if (item.reachable === false) option.classList.add("is-unreachable");
    end.appendChild(option);
  }
  end.value = selected ? previous : "";
  if (pickerToggle) {
    pickerToggle.textContent = selected
      ? selected.name + (selected.contractor && selected.contractor !== "-" ? " — " + selected.contractor : "")
      : (matching.length ? "Select destination…" : "No destinations match");
    pickerToggle.disabled = end.disabled;
  }
  if (pickerList) {
    pickerList.replaceChildren();
    for (const item of visible) {
      const option = document.createElement("button");
      option.type = "button";
      option.className = "destination-picker-option";
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(Boolean(selected && optionValue(selected) === optionValue(item))));
      if (item.reachable === false) option.classList.add("is-unreachable");
      option.textContent = item.name +
        (item.contractor && item.contractor !== "-" ? " — " + item.contractor : "") +
        (item.reachable === false ? " — no route found" : "");
      option.addEventListener("click", () => {
        end.value = optionValue(item);
        pickerToggle.textContent = item.name + (item.contractor && item.contractor !== "-" ? " — " + item.contractor : "");
        pickerToggle.setAttribute("aria-expanded", "false");
        pickerList.hidden = true;
        end.dispatchEvent(new Event("change", { bubbles: true }));
      });
      pickerList.appendChild(option);
    }
    if (!visible.length) {
      const empty = document.createElement("p");
      empty.className = "destination-picker-empty";
      empty.textContent = "No matching destinations.";
      pickerList.appendChild(empty);
    }
  }
  const activeFilterCount = selectedContractors.size + selectedDestinationTypes.size;
  $("searchStatus").textContent = matching.length + " matching destination(s)" +
    (activeFilterCount ? " with " + activeFilterCount + " filter(s) applied" : "") +
    (retained ? ". Current selection retained." : ".");
  const clearFilters = $("contractorFilterClear");
  if (clearFilters) clearFilters.disabled = activeFilterCount === 0;
  renderDestinationSelectionLayer();
}


/* URL STATE AND SHARED DESTINATION LOADING */

function updateDestinationUrl(destinationName = null) {
  try {
    const url = new URL(window.location.href);

    if (destinationName === null) {
      url.searchParams.delete("destination");
    } else {
      url.searchParams.set("destination", destinationName);
    }

    // Keep the current vehicle in the URL.
    url.searchParams.set("vehicle", $("vehicleType").value || vehicleMode);

    window.history.replaceState(
      window.history.state,
      "",
      url.href
    );

  } catch (error) {
    console.warn("Could not update destination URL:", error);
  }
}


function selectedDestination() {
  const value = $("end").value;
  if (value === "") return null;

  if (value.startsWith("missing:")) {
    const name = value.slice("missing:".length);
    const item = destinationOptions.find(option => option.name === name);
    if (!item) return null;
    return {
      ...item,
      kind: "destination",
      offset: Infinity,
      node: null,
      valid: false,
      nearestRoadType: ""
    };
  }

  const index = Number(value);
  if (!Number.isInteger(index)) return null;
  const location = locations[index];
  return location?.kind === "destination" ? location : null;
}


function loadDestinationFromUrl() {
  const requested = new URLSearchParams(
    window.location.search
  ).get("destination");

  if (requested === null || !requested.trim()) return;

  // Match against the same combined destination list used by the visible
  // picker (including destinations represented by an area polygon only).
  const destination = destinationOptions.find(item =>
    searchKey(item.name) === searchKey(requested)
  );

  if (!destination) {
    status(
      "Shared destination not found: " + requested +
      "\nCheck its exact Name value or select a LAAR manually."
    );
    return;
  }

  // A URL is an explicit destination choice, so stale picker filters must
  // not hide it or cause renderDestinationOptions() to clear the selection.
  selectedContractors.clear();
  selectedDestinationTypes.clear();
  $("destinationSearch").value = "";
  $("startMode").value = "live";
  $("end").value = destination.hasAccessPoint
    ? String(destination.index)
    : "missing:" + destination.name;

  // Rebuild both the native select and the custom visible picker from the
  // selected value so their labels and selected states stay in sync.
  renderDestinationOptions();
  clearRoute();
  status(
    destination.hasAccessPoint
      ? "Shared destination loaded: " + destination.name + ". Press Show / update LAAR route to calculate it."
      : "Shared destination area loaded: " + destination.name + ". No mapped access point is available."
  );
}


/* ROUTE SUMMARY */

function calculate(collapseMobilePanelOnSuccess = false, fitMapToNewRoute = false) {
  window.routeGuidancePlan = null;
  window.laarRouteAvailable = false;
  document.dispatchEvent(new CustomEvent("laar-route-state-change"));
  clearRoute();
  
  clearRouteFailureBanner();
  const baseGraph = adjacency;

  try {
    if (!roads.length) throw new Error("No eligible roads for " + vehicleMode + ".");
    const destination = selectedDestination();

    if (!destination) {
      throw new Error("Select a destination.");
    }

    updateDestinationUrl(destination.name);

    showDestinationArea(destination);

    if (!destination.valid) {
      if (!Number.isFinite(destination.offset)) {
        if (destination.nearestRoadType) {
          const roadType = destination.nearestRoadType === "haul"
            ? "haul road" : destination.nearestRoadType === "public"
              ? "public road" : "mapped road";
          throw new Error(
            "Nearest road is a " + roadType + " not permitted for " +
            vehicleMode + "."
          );
        }
        throw new Error("No mapped road attachment for this LAAR.");
      }
      throw new Error(
        "LAAR is " + destination.offset.toFixed(0) +
        " m from its nearest permitted road; limit " + MAX_SNAP + " m."
      );
    }

    const liveMode = $("startMode").value === "live";
    const prepared = prepareRoutingStart();

    const allowedRoadIds = new Set(roads.map(road => road.id));
    adjacency = new Map([...prepared.graph].map(([id, edges]) => [
      id, edges.filter(edge => allowedRoadIds.has(edge.roadId))
    ]));

    const best = new Map();
    const previous = new Map();
    const source = new Map();
    const visited = new Set();
    const searchStates = new Map();
    const roadById = new Map(roads.map(road => [road.id, road]));
    const isCarParkName = name => String(name ?? "").trim().toLowerCase() === "carpark";
    // CarPark links do not create turn-guidance junctions unless the selected
    // route itself uses a CarPark road.
    let includeCarParkRoads = false;
    const bannedTurnRestrictions = [];
    const restrictionRoadTolerance = 1.5;
    const restrictionNodeTolerance = 0.5;
    for (const feature of features(bannedTurnsData, "data/banned_turns.geojson")) {
      if (String(feature.properties?.name ?? "").trim().toLowerCase() !== "banned") continue;
      const geometry = feature.geometry;
      const coordinates = geometry?.type === "MultiLineString"
        ? geometry.coordinates?.[0]
        : geometry?.type === "LineString" ? geometry.coordinates : null;
      if (!Array.isArray(coordinates) || coordinates.length !== 3) {
        console.warn("Skipping banned turn: expected exactly three ordered coordinates.", feature);
        continue;
      }

      const approachPoint = xy(validatePosition(coordinates[0], "Banned turn approach"));
      const junctionPoint = xy(validatePosition(coordinates[1], "Banned turn junction"));
      const departurePoint = xy(validatePosition(coordinates[2], "Banned turn departure"));
      const nearestRoad = point => {
        let bestMatch = null;
        for (const candidate of allRoadCandidates) {
          const match = nearest(point, candidate.pts);
          if (!bestMatch || match.offset < bestMatch.offset) {
            bestMatch = { roadId: candidate.id, offset: match.offset };
          }
        }
        return bestMatch;
      };
      const approach = nearestRoad(approachPoint);
      const departure = nearestRoad(departurePoint);
      let junction = null;
      let junctionOffset = Infinity;
      for (const [nodeId, point] of nodes) {
        const offset = dist(junctionPoint, point);
        if (offset < junctionOffset) {
          junction = nodeId;
          junctionOffset = offset;
        }
      }

      if (!approach || approach.offset > restrictionRoadTolerance ||
          !departure || departure.offset > restrictionRoadTolerance ||
          !junction || junctionOffset > restrictionNodeTolerance) {
        console.warn("Skipping unmatched banned turn restriction.", {
          approachOffset: approach?.offset,
          departureOffset: departure?.offset,
          junctionOffset
        });
        continue;
      }
      if (approach.roadId === departure.roadId) {
        console.warn("Skipping banned turn whose approach and departure resolve to the same road.", feature);
        continue;
      }
      bannedTurnRestrictions.push({
        node: junction,
        fromRoadId: approach.roadId,
        toRoadId: departure.roadId
      });
    }

    const stateKey = (node, communityEntered, incomingRoadId = null, previousNode = null) =>
      JSON.stringify([node, communityEntered, incomingRoadId, previousNode]);

    for (const start of prepared.sources) {
      const id = start.location.node;
      // If the origin is attached directly to a community road, the route
      // has entered the community-road network before its first graph edge.
      const attachedRoad = roadById.get(start.location.attachedRoadId);
      const communityEntered = attachedRoad?.type === "community";
      const key = stateKey(id, communityEntered, start.location.attachedRoadId ?? null, null);

      if (!best.has(key)) {
        best.set(key, 0);
        source.set(key, start);
        searchStates.set(key, { node: id, communityEntered, incomingRoadId: start.location.attachedRoadId ?? null, previousNode: null });
      }
    }

    const end = destination.node;
    let endStateKey = null;

    while (true) {
      let currentKey = null;
      let distance = Infinity;

      for (const [key, value] of best) {
        if (!visited.has(key) && value < distance) {
          currentKey = key;
          distance = value;
        }
      }

      if (currentKey === null) break;
      const currentState = searchStates.get(currentKey);
      if (currentState.node === end) {
        endStateKey = currentKey;
        break;
      }

      visited.add(currentKey);

      for (const edge of adjacency.get(currentState.node) || []) {
        if (edge.roadId !== undefined && edge.roadId !== null) {
          }

        const edgeRoad = roadById.get(edge.roadId);
        const edgeIsCommunity = edgeRoad?.type === "community";

        // After entering a community road, only community-road edges may
        // be used. The state is part of the Dijkstra key so reaching the same
        // node before and after entering community roads remains distinct.
        if (!emergencyMode && currentState.communityEntered && !edgeIsCommunity) continue;

        const nextCommunityEntered =
          currentState.communityEntered || edgeIsCommunity;
        // Never immediately reverse the link just traversed. This prevents
        // U-turns at shape points and junction nodes while allowing the same
        // road to continue in its forward direction through subsequent links.
        if (currentState.previousNode !== null && edge.to === currentState.previousNode) continue;

        const turnIsBanned = bannedTurnRestrictions.some(restriction =>
          restriction.node === currentState.node &&
          restriction.fromRoadId === currentState.incomingRoadId &&
          restriction.toRoadId === edge.roadId
        );
        if (turnIsBanned) continue;

        const nextKey = stateKey(edge.to, nextCommunityEntered, edge.roadId ?? null, currentState.node);
        if (visited.has(nextKey)) continue;

        // Dijkstra minimizes travel time using the speed of each road link.
        const candidate = distance + edge.seconds;

        if (candidate < (best.get(nextKey) ?? Infinity)) {
          best.set(nextKey, candidate);
          previous.set(nextKey, { from: currentKey, edge });
          source.set(nextKey, source.get(currentKey));
          searchStates.set(nextKey, {
            node: edge.to,
            communityEntered: nextCommunityEntered,
            incomingRoadId: edge.roadId ?? null,
            previousNode: currentState.node
          });
        }
      }
    }

    if (endStateKey === null) {
      throw new Error(
        liveMode
          ? "No connected road route from your attached position."
          : $("startMode").value === "map"
            ? "No connected route from this map click to the selected LAAR. Try a nearby click or check the road network connections."
            : "No connected road route from the current location."
      );
    }

    const start = source.get(endStateKey);
    if (!start) throw new Error("Starting point unavailable.");


    const edges = [];
    let currentKey = endStateKey;

    while (currentKey !== stateKey(
      start.location.node,
      roadById.get(start.location.attachedRoadId)?.type === "community",
      start.location.attachedRoadId ?? null,
      null
    )) {
      const step = previous.get(currentKey);
      if (!step) throw new Error("Cannot reconstruct route.");

      edges.push(step.edge);
      currentKey = step.from;
    }

    edges.reverse();

    // Ignore CarPark links throughout junction detection, except for the
    // specific CarPark road links actually used by this calculated route.
    const routeCarParkRoadIds = new Set(
      edges
        .filter(edge => isCarParkName(roadById.get(edge.roadId)?.name || edge.name))
        .map(edge => edge.roadId)
        .filter(id => id !== undefined && id !== null)
    );

    // Build turn guidance from route graph edges. A junction is a route node
    // with at least three distinct connected neighbours.
    const routeGuidancePoints = [];
    const routeGuidanceJunctions = [];
    const routeRoundabouts = [];
    const turnDiagnosticEvents = [];
    const turnDiagnosticCounts = {
      transitionsChecked: 0, degreeJunctions: 0, roadLinkTransitions: 0,
      skippedTopology: 0, skippedSameRoad: 0, skippedRoundabout: 0,
      missingGeometry: 0, added: 0
    };
    let routeDistanceMetres = 0;
    const projectedBearing = (a, b) =>
      (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180 / Math.PI + 360) % 360;
    const turnDifference = angle => ((angle + 540) % 360) - 180;

    // Supply enough continuous route geometry on both sides of each turn
    // for the HUD's 56.6 m source clipping radius. Route graph edges can be
    // short because they are split at topology nodes, so walk across adjacent
    // directed route edges instead of drawing only the immediate edge.
    const ROUTE_IMAGE_EXTENT_METRES = 40 * Math.SQRT2 + 10;
    const collectRouteSide = (edgeIndex, direction, maxDistance) => {
      const collected = [];
      let travelled = 0;
      for (let index = edgeIndex;
           index >= 0 && index < edges.length;
           index += direction) {
        const routeEdge = edges[index];
        if (isRoundaboutRouteEdge(routeEdge)) break;
        if (routeEdge.topologyConnection ||
            !Array.isArray(routeEdge.pts) || routeEdge.pts.length < 2) continue;
        const points = direction < 0
          ? routeEdge.pts.slice().reverse()
          : routeEdge.pts;
        for (const point of points) {
          const previous = collected[collected.length - 1];
          if (!previous) {
            collected.push(point);
            continue;
          }
          const segmentLength = dist(previous, point);
          if (segmentLength <= 0.000001) continue;
          if (travelled + segmentLength >= maxDistance) {
            const fraction = (maxDistance - travelled) / segmentLength;
            collected.push([
              previous[0] + (point[0] - previous[0]) * fraction,
              previous[1] + (point[1] - previous[1]) * fraction
            ]);
            return direction < 0 ? collected.reverse() : collected;
          }
          collected.push(point);
          travelled += segmentLength;
        }
      }
      return direction < 0 ? collected.reverse() : collected;
    };

    // Sample a stable local tangent over a short physical distance instead
    // of trusting a single digitised segment at the junction.
    const pointAlongEdge = (points, edgeLength, distanceMetres, fromEnd) => {
      if (!Array.isArray(points) || points.length < 2) return null;
      const lengths = [];
      let total = 0;
      for (let i = 1; i < points.length; i++) {
        const length = Math.hypot(
          points[i][0] - points[i - 1][0],
          points[i][1] - points[i - 1][1]
        );
        lengths.push(length);
        total += length;
      }
      if (!total) return null;
      const fraction = Number.isFinite(edgeLength) && edgeLength > 0
        ? Math.min(1, distanceMetres / edgeLength) : 1;
      let remaining = total * fraction;
      const indices = fromEnd
        ? lengths.map((_, i) => lengths.length - 1 - i)
        : lengths.map((_, i) => i);
      for (const index of indices) {
        const length = lengths[index];
        if (!length) continue;
        if (remaining <= length) {
          const a = fromEnd ? points[index + 1] : points[index];
          const b = fromEnd ? points[index] : points[index + 1];
          const t = remaining / length;
          return [
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t
          ];
        }
        remaining -= length;
      }
      return fromEnd ? points[0] : points[points.length - 1];
    };

    // Identify roundabout route edges from both the parsed Roads-layer flag
    // and the original network link Name carried on the directed edge.
    const isRoundaboutRouteEdge = edge => {
      const road = roadById.get(edge.roadId);
      return Boolean(road?.roundabout) ||
        /roundabout/i.test(String(edge.name || road?.name || ""));
    };
    let prefixMetres = 0;
    let activeRoundabout = null;
    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      const road = roadById.get(edge.roadId);
      if (isRoundaboutRouteEdge(edge)) {
        // A route can pass directly from one roundabout component to another
        // through zero-length topology connectors. Start a fresh traversal
        // when this edge belongs to a different Roads-layer ring component.
        if (activeRoundabout) {
          const activeRingIds = new Set(
            (activeRoundabout.networkRingLinks || []).map(link => String(link.roadId))
          );
          if (activeRingIds.size && !activeRingIds.has(String(edge.roadId))) {
            activeRoundabout.endMetres = prefixMetres;
            activeRoundabout = null;
          }
        }
        if (!activeRoundabout) {
          let entryPoints = [];
          for (let j = i - 1; j >= 0; j--) {
            if (!isRoundaboutRouteEdge(edges[j]) && edges[j].pts?.length >= 2) {
              entryPoints = edges[j].pts;
              break;
            }
          }
          const entryEdge = [...edges.slice(0, i)].reverse().find(candidate =>
            !isRoundaboutRouteEdge(candidate) && !candidate.topologyConnection && candidate.pts?.length >= 2
          );
          // Restrict the Roads-layer ring geometry to the connected component
          // containing this route's roundabout edge. The Roads layer can contain
          // many unrelated roundabouts, so using every matching feature distorts
          // the scale and produces scattered fragments in the HUD.
          const roundaboutNetworkRoads = allRoadCandidates
            .filter(candidate => isRoundaboutLink(candidate.properties) &&
              Array.isArray(candidate.pts) && candidate.pts.length >= 2)
            .map(candidate => ({
              candidate,
              link: prebuiltRoutingLinks.get(candidate.sourceFeatureIndex + ":" + candidate.sourcePartIndex)
            }))
            .filter(item => item.link);
          const routeSeed = roundaboutNetworkRoads.find(item =>
            String(item.candidate.id) === String(edge.roadId)
          );
          const connectedRingRoads = [];
          const roundaboutNodeIds = new Set();
          if (routeSeed) {
            const pending = [routeSeed];
            const visited = new Set();
            while (pending.length) {
              const item = pending.pop();
              const id = String(item.candidate.id);
              if (visited.has(id)) continue;
              visited.add(id);
              connectedRingRoads.push(item);
              const endpoints = [item.link.startNode, item.link.endNode]
                .filter(node => node != null);
              // Include topology cut nodes: connecting arms can meet the
              // roundabout along the interior of a ring feature, not only at
              // that feature's two endpoints.
              const ringNodes = [
                ...endpoints,
                ...(item.link.cuts || []).map(cut => cut?.node).filter(node => node != null)
              ];
              for (const node of ringNodes) roundaboutNodeIds.add(node);
              for (const other of roundaboutNetworkRoads) {
                if (visited.has(String(other.candidate.id))) continue;
                if (endpoints.includes(other.link.startNode) ||
                    endpoints.includes(other.link.endNode)) {
                  pending.push(other);
                }
              }
            }
          }
          const networkRingLinks = connectedRingRoads.map(({candidate}) => {
            const routed = roads.find(road => road.id === candidate.id);
            return {
              roadId: candidate.id,
              name: candidate.properties?.Name || candidate.properties?.name || candidate.id,
              length: routed?.length || 0,
              properties: candidate.properties || routed?.properties || {},
              pts: candidate.pts
            };
          });
          const networkArms = [];
          for (const candidate of allRoadCandidates) {
            if (isRoundaboutLink(candidate.properties) ||
                !Array.isArray(candidate.pts) || candidate.pts.length < 2) continue;
            const link = prebuiltRoutingLinks.get(candidate.sourceFeatureIndex + ":" + candidate.sourcePartIndex);
            if (!link) continue;
            const armNodes = [
              link.startNode, link.endNode,
              ...(link.cuts || []).map(cut => cut?.node)
            ].filter(node => node != null);
            if (!armNodes.some(node => roundaboutNodeIds.has(node))) continue;
            networkArms.push({
              roadId: candidate.id,
              name: candidate.properties?.Name || candidate.properties?.name || candidate.id,
              length: 0,
              properties: candidate.properties || {},
              pts: candidate.pts
            });
          }
          activeRoundabout = {
            name: edge.name || road?.name || "Roundabout",
            metres: prefixMetres,
            length: 0,
            entryPoints,
            entryName: entryEdge?.name || road?.name || "Unknown approach link",
            entryLength: entryEdge?.length || 0,
            ringLinks: [],
            networkRingLinks,
            networkArms,
            exitPoints: [],
            exitName: "",
            exitLength: 0,
            points: []
          };
          routeRoundabouts.push(activeRoundabout);
        }
        if (!edge.topologyConnection && edge.pts?.length >= 2) {
          activeRoundabout.length += edge.length || 0;
          activeRoundabout.ringLinks.push({
            name: edge.name || road?.name || "Unnamed roundabout link",
            roadId: edge.roadId,
            length: edge.length || 0,
            pointCount: edge.pts.length,
            pts: edge.pts
          });
          for (const point of edge.pts) {
            const last = activeRoundabout.points[activeRoundabout.points.length - 1];
            if (!last || dist(last, point) > 0.000001) activeRoundabout.points.push(point);
          }
        }
      } else if (activeRoundabout && !edge.topologyConnection) {
        // Keep topology connectors inside the current roundabout traversal.
        // A real non-roundabout road edge marks the exact exit boundary.
        activeRoundabout.endMetres = prefixMetres;
        if (edge.pts?.length >= 2) {
          activeRoundabout.exitPoints = edge.pts;
          activeRoundabout.exitName = edge.name || road?.name || "Unknown exit link";
          activeRoundabout.exitLength = edge.length || 0;
        }
        activeRoundabout = null;
      }
      prefixMetres += edge.length || 0;
    }
    // A route may terminate while still on a roundabout.
    if (activeRoundabout && !Number.isFinite(activeRoundabout.endMetres)) {
      activeRoundabout.endMetres = prefixMetres;
    }

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      for (const point of edge.pts || []) {
        if (!routeGuidancePoints.length ||
            dist(routeGuidancePoints[routeGuidancePoints.length - 1], point) > 0.000001) {
          routeGuidancePoints.push(point);
        }
      }

      if (i < edges.length - 1) {
        const nodeId = edge.to;
        const neighbours = new Set();
        for (const [from, connected] of adjacency) {
          for (const candidate of connected) {
            const connectedRoad = roadById.get(candidate.roadId);
            if (isCarParkName(connectedRoad?.name || candidate.name) &&
                !routeCarParkRoadIds.has(candidate.roadId)) continue;
            if (from === nodeId) neighbours.add(candidate.to);
            if (candidate.to === nodeId) neighbours.add(from);
          }
        }

        const outgoingEdge = edges[i + 1];
        turnDiagnosticCounts.transitionsChecked++;
        const incomingRoundabout = isRoundaboutRouteEdge(edge);
        const outgoingRoundabout = isRoundaboutRouteEdge(outgoingEdge);
        const isRoadLinkTransition =
          !edge.topologyConnection &&
          !outgoingEdge.topologyConnection &&
          edge.roadId !== outgoingEdge.roadId &&
          !incomingRoundabout && !outgoingRoundabout;
        const hasJunctionDegree = neighbours.size >= 3;
        if (hasJunctionDegree) turnDiagnosticCounts.degreeJunctions++;
        if (isRoadLinkTransition) turnDiagnosticCounts.roadLinkTransitions++;

        let skipReason = "";
        if (edge.topologyConnection || outgoingEdge.topologyConnection) {
          turnDiagnosticCounts.skippedTopology++;
          skipReason = "topology-connection";
        } else if (incomingRoundabout || outgoingRoundabout) {
          turnDiagnosticCounts.skippedRoundabout++;
          skipReason = "roundabout-transition";
        }

        // Count all route transitions, including those excluded from ordinary
        // turn guidance, so a missing turn can be traced to a concrete reason.
        const incomingEdgePoints = edge.pts || [];
        const outgoingEdgePoints = outgoingEdge.pts || [];
        const incomingPoints = collectRouteSide(i, -1, ROUTE_IMAGE_EXTENT_METRES);
        const outgoingPoints = collectRouteSide(i + 1, 1, ROUTE_IMAGE_EXTENT_METRES);
        const event = {
          metres: Number(routeDistanceMetres + (edge.length || 0)),
          node: String(edge.to),
          incomingRoad: String(edge.name || roadById.get(edge.roadId)?.name || "unnamed"),
          outgoingRoad: String(outgoingEdge.name || roadById.get(outgoingEdge.roadId)?.name || "unnamed"),
          incomingRoadId: edge.roadId,
          outgoingRoadId: outgoingEdge.roadId,
          neighbourCount: neighbours.size,
          incomingPointCount: incomingEdgePoints.length,
          outgoingPointCount: outgoingEdgePoints.length,
          topology: Boolean(edge.topologyConnection || outgoingEdge.topologyConnection),
          roundabout: incomingRoundabout || outgoingRoundabout,
          result: "skipped",
          reason: skipReason || "not-a-road-link-transition"
        };
        const incomingRoad = roadById.get(edge.roadId);
        const outgoingRoad = roadById.get(outgoingEdge.roadId);
        const incomingRoadName = String(incomingRoad?.name || edge.name || "").trim();
        const outgoingRoadName = String(outgoingRoad?.name || outgoingEdge.name || "").trim();
        const incomingIsOnRamp = /^on[\s-]*ramp$/i.test(incomingRoadName);
        const outgoingIsOffRamp = /^off[\s-]*ramp$/i.test(outgoingRoadName);
        const incomingIsMajorRoad = incomingRoad?.type === "major" && !/ramp/i.test(incomingRoadName);
        const outgoingIsMajorRoad = outgoingRoad?.type === "major" && !/ramp/i.test(outgoingRoadName);
        const isExitRampTransition = incomingIsMajorRoad && outgoingIsOffRamp;
        const isMergeRampTransition = incomingIsOnRamp && outgoingIsMajorRoad;

        if (!skipReason && (hasJunctionDegree || isExitRampTransition || isMergeRampTransition)) {
          if (incomingEdgePoints.length >= 2 && outgoingEdgePoints.length >= 2 &&
              incomingPoints.length >= 2 && outgoingPoints.length >= 2) {
            // Use a 25 m tangent on each side so gradual bends spanning
            // several GIS segments are classified over roughly 50 m.
            const JUNCTION_TANGENT_METRES = 25;
            const incomingTangent = pointAlongEdge(
              incomingEdgePoints, edge.length, JUNCTION_TANGENT_METRES, true
            );
            const outgoingTangent = pointAlongEdge(
              outgoingEdgePoints, outgoingEdge.length, JUNCTION_TANGENT_METRES, false
            );
            const incomingBearing = projectedBearing(
              incomingTangent || incomingEdgePoints[incomingEdgePoints.length - 2],
              incomingEdgePoints[incomingEdgePoints.length - 1]
            );
            const outgoingBearing = projectedBearing(
              outgoingEdgePoints[0],
              outgoingTangent || outgoingEdgePoints[1]
            );
            const delta = turnDifference(outgoingBearing - incomingBearing);
            const magnitude = Math.abs(delta);
            let instruction = magnitude >= 150
              ? "uturn"
              : magnitude <= 35
                ? "straight"
                : delta < 0 ? "left" : "right";

            // Use ramp wording only for the exact incoming-to-outgoing transition.
            if (isExitRampTransition) {
              instruction = "exit-right";
            } else if (isMergeRampTransition) {
              instruction = "merge-left";
            }
            const junctionPoint = nodes.get(edge.to) || incomingPoints[incomingPoints.length - 1];
            const junctionRoads = allRoadCandidates
              .filter(candidate => Array.isArray(candidate.pts) && candidate.pts.length >= 2)
              .filter(candidate =>
                !isCarParkName(candidate.properties?.Name || candidate.properties?.name) ||
                routeCarParkRoadIds.has(candidate.id)
              )
              .filter(candidate => {
                const nearby = nearest(junctionPoint, candidate.pts);
                return Number.isFinite(nearby.offset) && nearby.offset <= 40 * Math.SQRT2;
              })
              .map(candidate => {
                const measures = [0];
                for (let pointIndex = 1; pointIndex < candidate.pts.length; pointIndex++) {
                  measures.push(measures[measures.length - 1] +
                    dist(candidate.pts[pointIndex - 1], candidate.pts[pointIndex]));
                }
                const geometryRoad = {pts: candidate.pts, ms: measures};
                const closest = nearest(junctionPoint, candidate.pts);
                const start = Math.max(0, closest.m - 40 * Math.SQRT2);
                const end = Math.min(measures[measures.length - 1], closest.m + 40 * Math.SQRT2);
                return {
                  roadId: candidate.id,
                  name: candidate.properties?.Name || candidate.properties?.name || candidate.id,
                  properties: candidate.properties || {},
                  pts: section(geometryRoad, start, end)
                };
              })
              .filter(road => road.pts.length >= 2);
            routeGuidanceJunctions.push({
              metres: event.metres, instruction,
              incomingRoadId: edge.roadId,
              outgoingRoadId: outgoingEdge.roadId,
              incomingPoints,
              outgoingPoints,
              roads: junctionRoads,
              turnDegrees: Math.round(delta),
              incomingBearing: Math.round(incomingBearing),
              outgoingBearing: Math.round(outgoingBearing)
            });
            turnDiagnosticCounts.added++;
            event.result = "added";
            event.reason = instruction;
            event.turnDegrees = Math.round(delta);
            event.incomingBearing = Math.round(incomingBearing);
            event.outgoingBearing = Math.round(outgoingBearing);
          } else {
            turnDiagnosticCounts.missingGeometry++;
            event.reason = "insufficient-edge-geometry";
          }
        }
        turnDiagnosticEvents.push(event);
      }
      routeDistanceMetres += edge.length || 0;
    }

    // Build continuous directed route LineStrings between roundabouts.
    // Road-link boundaries are not guidance events: bends are measured across
    // them so a curve spanning N13 -> N14 is detected as one manoeuvre.
    const bendCandidates = [];
    let bendChunk = [];
    let bendChunkRouteMeasures = [];
    let bendChunkOffset = 0;
    const flushBendChunk = () => {
      if (bendChunk.length < 3) {
        bendChunk = [];
        bendChunkRouteMeasures = [];
        return;
      }
      const measures = [0];
      for (let i = 1; i < bendChunk.length; i++) {
        measures.push(measures[i - 1] + dist(bendChunk[i - 1], bendChunk[i]));
      }
      const geometryLength = measures[measures.length - 1];
      if (geometryLength >= 30) {
        const geometry = {pts: bendChunk, ms: measures};
        const routeMetresAt = position => {
          let index = 1;
          while (index < measures.length && measures[index] < position) index++;
          if (index >= measures.length) return bendChunkRouteMeasures.at(-1);
          const span = measures[index] - measures[index - 1];
          const fraction = span ? (position - measures[index - 1]) / span : 0;
          return bendChunkRouteMeasures[index - 1] +
            fraction * (bendChunkRouteMeasures[index] - bendChunkRouteMeasures[index - 1]);
        };
        // Measure cumulative heading change across a 50 m rolling window.
        // Sampling every 5 m keeps the analysis independent of the spacing of
        // source shape points; interpolation follows the actual source segments.
        const BEND_WINDOW_METRES = 50;
        const BEND_SAMPLE_METRES = 5;
        const BEND_MIN_HEADING_CHANGE = 20;
        const BEND_MAX_GAP_METRES = 10;
        const halfWindow = BEND_WINDOW_METRES / 2;
        const bendSamples = [];
        for (let position = halfWindow; position <= geometryLength - halfWindow;
             position += BEND_SAMPLE_METRES) {
          const before = at(geometry, position - halfWindow);
          const after = at(geometry, position + halfWindow);
          const incomingBearing = projectedBearing(before, at(geometry, position));
          const outgoingBearing = projectedBearing(at(geometry, position), after);
          const delta = turnDifference(outgoingBearing - incomingBearing);
          const magnitude = Math.abs(delta);
          if (magnitude < BEND_MIN_HEADING_CHANGE) continue;
          bendSamples.push({
            position, magnitude, delta,
            direction: delta < 0 ? "left" : "right",
            instruction: magnitude >= 150 ? "uturn" : delta < 0 ? "left" : "right",
            incomingBearing, outgoingBearing
          });
        }

        // Group adjacent samples only when they describe the same direction.
        // A left-to-right (or right-to-left) change always starts a new bend.
        const localDetections = [];
        let bendRun = [];
        const flushBendRun = () => {
          if (!bendRun.length) return;
          const strongest = bendRun.reduce((best, sample) =>
            sample.magnitude > best.magnitude ? sample : best
          );
          localDetections.push(strongest);
          bendRun = [];
        };
        for (const sample of bendSamples) {
          const previous = bendRun[bendRun.length - 1];
          if (previous && (
            sample.direction !== previous.direction ||
            sample.position - previous.position > BEND_MAX_GAP_METRES
          )) flushBendRun();
          bendRun.push(sample);
        }
        flushBendRun();
        for (const detection of localDetections) {
          const metres = routeMetresAt(detection.position);
          // A genuine left/right junction instruction takes precedence over
          // a nearby bend sample. A straight junction must not suppress a
          // detected curve: the longer bend window may reveal curvature that
          // the junction's local geometry classification did not capture.
          if (routeGuidanceJunctions.some(junction =>
            junction.instruction !== "straight" &&
            Math.abs(junction.metres - metres) < 20
          )) continue;
          // The bend detector already has the complete, continuous directed
          // route chunk on both sides of this exact interpolated event point.
          // Use those arrays directly: remapping a chunk measure back to graph
          // edge lengths can shift the split when edge and geometry lengths
          // differ, truncating one side of the blue route overlay.
          const routeIncomingPoints = section(geometry, 0, detection.position);
          const routeOutgoingPoints = section(geometry, detection.position, geometryLength);
          if (routeIncomingPoints.length < 2 || routeOutgoingPoints.length < 2) continue;
          const bendPoint = routeIncomingPoints[routeIncomingPoints.length - 1];
          const bendRoads = allRoadCandidates
            .filter(candidate => Array.isArray(candidate.pts) && candidate.pts.length >= 2)
            .filter(candidate => {
              const nearby = nearest(bendPoint, candidate.pts);
              return Number.isFinite(nearby.offset) && nearby.offset <= 40 * Math.SQRT2;
            })
            .map(candidate => ({
              roadId: candidate.id,
              name: candidate.properties?.Name || candidate.properties?.name || candidate.id,
              properties: candidate.properties || {},
              pts: candidate.pts
            }));
          if (bendRoads.length) bendCandidates.push({
            metres,
            instruction: detection.instruction,
            incomingRoadId: null,
            outgoingRoadId: null,
            incomingPoints: routeIncomingPoints,
            outgoingPoints: routeOutgoingPoints,
            roads: bendRoads,
            turnDegrees: Math.round(detection.delta),
            incomingBearing: Math.round(detection.incomingBearing),
            outgoingBearing: Math.round(detection.outgoingBearing),
            bend: true
          });
        }
      }
      bendChunk = [];
      bendChunkRouteMeasures = [];
    };

    let routeOffsetForBends = 0;
    for (const edge of edges) {
      if (isRoundaboutRouteEdge(edge)) {
        flushBendChunk();
        routeOffsetForBends += edge.length || 0;
        continue;
      }
      if (edge.topologyConnection || !Array.isArray(edge.pts) || edge.pts.length < 2) {
        routeOffsetForBends += edge.length || 0;
        continue;
      }
      const edgeMeasures = [0];
      for (let i = 1; i < edge.pts.length; i++) {
        edgeMeasures.push(edgeMeasures[i - 1] + dist(edge.pts[i - 1], edge.pts[i]));
      }
      const edgeGeometryLength = edgeMeasures.at(-1);
      for (let i = 0; i < edge.pts.length; i++) {
        const point = edge.pts[i];
        const previous = bendChunk[bendChunk.length - 1];
        if (previous && dist(previous, point) <= 0.000001) continue;
        bendChunk.push(point);
        bendChunkRouteMeasures.push(routeOffsetForBends +
          (edge.length || edgeGeometryLength) * edgeMeasures[i] / edgeGeometryLength);
      }
      routeOffsetForBends += edge.length || 0;
    }
    flushBendChunk();

    // The rolling-window detector has already grouped samples into bend
    // runs. Do not merge nearby runs here: opposite-direction bends can form
    // an S-curve and must remain separate guidance events.
    const consolidatedBends = bendCandidates
      .slice()
      .sort((a, b) => a.metres - b.metres);

    // When a straight junction event coincides with a detected bend, retain
    // the bend instruction rather than presenting a misleading Straight
    // immediately before the correct curve guidance.
    for (let index = routeGuidanceJunctions.length - 1; index >= 0; index--) {
      const junction = routeGuidanceJunctions[index];
      if (junction.instruction === "straight" &&
          consolidatedBends.some(bend => Math.abs(bend.metres - junction.metres) < 20)) {
        routeGuidanceJunctions.splice(index, 1);
      }
    }
    routeGuidanceJunctions.push(...consolidatedBends);
    routeGuidanceJunctions.sort((a, b) => a.metres - b.metres);

    // Build endpoint guidance from Roads-layer geometry for the final link.
    let terminalGuidance = null;
    const finalEdge = edges[edges.length - 1];
    if (finalEdge && Array.isArray(finalEdge.pts) && finalEdge.pts.length >= 2) {
      const terminalNode = String(finalEdge.to);
      const terminalRoads = [];
      for (const candidate of allRoadCandidates) {
        const topologyLink = prebuiltRoutingLinks.get(
          candidate.sourceFeatureIndex + ":" + candidate.sourcePartIndex
        );
        if (!topologyLink || !Array.isArray(topologyLink.cuts) ||
            !Array.isArray(candidate.pts) || candidate.pts.length < 2) continue;
        const cuts = topologyLink.cuts.filter(cut => cut?.node != null)
          .slice().sort((a, b) => a.m - b.m);
        for (let cutIndex = 0; cutIndex < cuts.length; cutIndex++) {
          if (String(cuts[cutIndex].node) !== terminalNode) continue;
          const measures = [0];
          for (let pointIndex = 1; pointIndex < candidate.pts.length; pointIndex++) {
            const a = candidate.pts[pointIndex - 1];
            const b = candidate.pts[pointIndex];
            measures.push(measures[measures.length - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
          }
          const geometryRoad = {pts: candidate.pts, ms: measures};
          const startM = cutIndex > 0 ? cuts[cutIndex - 1].m : 0;
          const endM = cutIndex < cuts.length - 1 ? cuts[cutIndex + 1].m : measures[measures.length - 1];
          const startClamped = Math.max(0, Math.min(startM, measures[measures.length - 1]));
          const endClamped = Math.max(startClamped, Math.min(endM, measures[measures.length - 1]));
          const points = section(geometryRoad, startClamped, endClamped);
          if (points.length >= 2) terminalRoads.push({
            roadId: candidate.id,
            name: candidate.properties?.Name || candidate.properties?.name || candidate.id,
            properties: candidate.properties || {},
            pts: points
          });
        }
      }
      terminalGuidance = {
        metres: routeDistanceMetres,
        instruction: "finish",
        incomingPoints: finalEdge.pts,
        outgoingPoints: [],
        roads: terminalRoads
      };
    }

    if (routeGuidancePoints.length >= 2) {
      window.routeGuidancePlan = {
        points: routeGuidancePoints,
        junctions: routeGuidanceJunctions,
        terminal: terminalGuidance,
        roundabouts: routeRoundabouts,
        routeEdgeCount: edges.length,
        roundaboutLinkCount: edges.filter(isRoundaboutRouteEdge).length,
        segments: edges
          .filter(edge => !edge.topologyConnection && Array.isArray(edge.pts) && edge.pts.length >= 2 && edge.length > 0)
          .map(edge => ({
            pts: edge.pts,
            length: edge.length,
            seconds: edge.seconds,
            geometryLength: edge.pts.slice(1).reduce((sum, point, index) => sum + dist(edge.pts[index], point), 0)
          })),
        diagnostics: {
          builtAt: new Date().toISOString(),
          routeDistanceMetres,
          routePointCount: routeGuidancePoints.length,
          routeEdgeCount: edges.length,
          junctionCount: routeGuidanceJunctions.length,
          roundaboutCount: routeRoundabouts.length,
          roundaboutLinkCount: edges.filter(isRoundaboutRouteEdge).length,
          turnCounts: turnDiagnosticCounts,
          transitions: turnDiagnosticEvents
        }
      };
    }

    const networkMetres = edges.reduce(
      (sum, edge) => sum + edge.length, 0
    );
    const originOffset = Number(start.location.offset) || 0;
    const metres = networkMetres + originOffset;
    const seconds = edges.reduce(
      (sum, edge) => sum + edge.seconds, 0
    ) + originOffset / (routeEstimateSpeedKmh / 3.6);

    if (edges.length) {
      const points = [];

      // The solid route starts at the road attachment point. The off-road
      // gap from the selected origin is shown separately as a light dashed line.
      if (start.location.snapPoint) points.push(start.location.snapPoint);
      for (const edge of edges) {
        for (const point of edge.pts) {
          if (
            !points.length ||
            dist(points[points.length - 1], point) > 0.000001
          ) {
            points.push(point);
          }
        }
      }

      if (start.location.point && start.location.snapPoint &&
          dist(start.location.point, start.location.snapPoint) > 0.000001) {
        startConnectorLayer = L.polyline([
          ll(start.location.point),
          ll(start.location.snapPoint)
        ], {
          color: themeColor("--map-origin-connector"),
          weight: 3,
          opacity: 0.95,
          dashArray: "5 7",
          lineCap: "round",
          pane: "routePane"
        }).addTo(map);
      }
      if (points.length >= 2) {
        // Draw a slim white casing first so the blue route remains distinct
        // where it overlaps or runs close to other mapped lines.
        routeOutlineLayer = L.polyline(points.map(ll), {
          color: themeColor("--map-location-outline"),
          weight: 10,
          opacity: 1,
          lineCap: "round",
          lineJoin: "round",
          pane: "routePane",
          interactive: false
        }).addTo(map);
        routeLayer = L.polyline(points.map(ll), {
          color: themeColor("--map-route"),
          weight: themeNumber("--map-route-width"),
          opacity: 1,
          lineCap: "round",
          lineJoin: "round",
          pane: "routePane"
        }).addTo(map);
        window.laarRouteAvailable = true;
        document.dispatchEvent(new CustomEvent("laar-route-state-change"));
        if (typeof completePendingLiveJourneyStart === "function") {
          completePendingLiveJourneyStart();
        }
      }
    }

    // Showing a live route is a preview only. Activate camera-following only
    // after the user presses Start route; keep it active during a real reroute.
    liveNavigationActive = liveMode && journeyStartConfirmed;

    status("");

    if (!liveNavigationActive && fitMapToNewRoute) fitSelectedResult();
    if (collapseMobilePanelOnSuccess) {
      document.dispatchEvent(new CustomEvent("laar-route-ready"));
    }

  } catch (error) {
    console.error(error);
    const routeFailure = Boolean(selectedDestination());
    if (routeFailure) {
      showRouteFailureBanner("No route found");
      status("No route found for the selected destination and vehicle.");
    } else {
      status("Routing error: " + error.message);
    }
    liveNavigationActive = false;

  } finally {
    adjacency = baseGraph;
  }
}


/* INITIALISE */

async function init() {
  window.laarInitialMapViewPending = true;
  setMapLoading(true);
  setRoutesLoading(false);

  try {
    const required = [
      "vehicleType", "map", "end",
      "startMode", "destinationSearch", "searchStatus"
    ];

    for (const id of required) {
      if (!$(id)) {
        throw new Error("index.html is missing id='" + id + "'.");
      }
    }

    // Emergency mode displays only its dedicated vehicle icon. Keep the
    // existing truck access profile internally for ordinary-road permissions;
    // emergency-only roads are admitted separately by roadAccess().
    const vehicleOptions = document.querySelector(".vehicle-options");
    const emergencyVehicleIcon = document.querySelector(".emergency-response-vehicle");
    if (vehicleOptions) vehicleOptions.classList.toggle("emergency-mode", emergencyMode);
    if (emergencyVehicleIcon) emergencyVehicleIcon.hidden = !emergencyMode;

    // Apply a vehicle supplied in the launch URL before building the routing
    // graph, so the initial network and the visible vehicle choice agree.
    const requestedVehicle = new URLSearchParams(window.location.search)
      .get("vehicle");
    const supportedVehicles = new Set([
      "truck", "concrete", "tanker", "pickup", "bus", "minibus", "suv", "car",
      ...(emergencyMode ? ["emergency"] : [])
    ]);
    if (requestedVehicle !== null) {
      const normalizedVehicle = requestedVehicle.trim().toLowerCase();
      if (supportedVehicles.has(normalizedVehicle)) {
        $("vehicleType").value = normalizedVehicle;
        document.querySelectorAll('input[name="vehicleTypeChoice"]').forEach(radio => {
          radio.checked = radio.value === normalizedVehicle;
        });
      } else {
        console.warn("Ignoring unsupported vehicle URL parameter:", requestedVehicle);
      }
    }

    if (emergencyMode) {
      $("vehicleType").value = "emergency";
      vehicleMode = "emergency";
    } else {
      vehicleMode = $("vehicleType").value || "truck";
    }

    const controlIds = [
      "vehicleType", "end", "startMode",
      "destinationSearch"
    ];

    controlIds.forEach(id => $(id).disabled = true);

    if (typeof L === "undefined" || typeof proj4 === "undefined") {
      throw new Error("Leaflet or Proj4 did not load.");
    }

    map = L.map("map", {
      zoomControl: false,
      attributionControl: false,
      minZoom: -Infinity,
      maxZoom: Infinity,
      zoomSnap: 0.1,
      scrollWheelZoom: true,
      preferCanvas: true,
      renderer: L.canvas({ padding: 0.5 })
    });

    map.on("mousemove", event => setMapClickHoverCursor(event.latlng));
    map.on("mouseout", () => setMapClickHoverCursor(null));
    map.on("click", event => {
      // Destination selection is handled independently from origin selection.
      // Hit-test the displayed destination polygons explicitly so selection
      // works consistently with both SVG and Canvas Leaflet renderers.
      if (destinationSelectionMode) {
        const point = map.latLngToLayerPoint(event.latlng);
        let selectedName = null;
        const inspectLayer = layer => {
          if (selectedName) return;
          if (typeof layer.eachLayer === "function" && !layer.getLatLngs) {
            layer.eachLayer(inspectLayer);
            return;
          }
          const hit = typeof layer._containsPoint === "function"
            ? layer._containsPoint(point)
            : layer.getBounds?.().contains(event.latlng);
          if (hit && layer.feature?.properties) {
            selectedName = nameOf(layer.feature.properties, "Destination area");
          }
        };
        destinationSelectionLayer?.eachLayer(inspectLayer);
        if (selectedName) {
          selectDestinationFromMap(selectedName);
          return;
        }
        return;
      }
      if ($("startMode")?.value !== "map") return;
      if (typeof setMapClickOrigin !== "function") {
        const message = "Map click received, but origin-selection code is unavailable.";
        if (typeof locationStatus === "function") locationStatus(message);
        status(message);
        console.error(message);
        return;
      }

      try {
        status("Map click received. Finding the nearest permitted road…");
        setMapClickOrigin(event.latlng);
      } catch (error) {
        const message = "Map click failed: " + (error?.message || String(error));
        if (typeof locationStatus === "function") locationStatus(message);
        status(message);
        console.error(error);
      }
    });

    document.addEventListener("laar-mobile-layout-settled", () => {
      if (!window.matchMedia("(max-width: 760px)").matches) return;
      // Recalculate the viewport only; never move or zoom the camera here.
      map.invalidateSize({ pan: false, animate: false });
    });

    map.createPane("roadCasingPane");


    map.createPane("siteReferenceRoads");


    map.createPane("destinationSelectionPane");

    map.createPane("gateMarkerPane");


    map.createPane("selectedLaarPane");


    map.createPane("routePane");



    map.createPane("liveLocationPane");


    L.control.scale({ imperial: false }).addTo(map);

    const pending = new Set([
      ROADS_FILE, "data/boundary.geojson", "data/gates.geojson", "data/destination_points.geojson",
      "data/meta.json", "data/destination_areas.geojson", "data/routing-network.json", "data/banned_turns.geojson"
    ]);

    let failed = false;

    async function load(filename, optional = false) {
      const loadStartedAt = performance.now();
      try {
        const data = await read(filename, optional);
        window.recordMapLoadTiming?.("Load and parse " + filename, loadStartedAt);
        pending.delete(filename);

        if (!failed) {

        }

        return data;

      } catch (error) {
        window.recordMapLoadTiming?.("Failed loading " + filename, loadStartedAt);
        failed = true;
        if (filename === "data/routing-network.json") {
          throw new Error(
            "Required prebuilt routing network data/routing-network.json is unavailable. " +
            "Generate it with npm run build:routing-network, commit it, and deploy it with the application. " +
            "Load error: " + (error?.message || String(error))
          );
        }
        throw error;
      }
    }


    // Load and render the visible map geometry first. Routing inputs are fetched
    // afterwards so graph construction cannot delay the first useful map frame.
    const [r, boundary, areas, gates] = await Promise.all([
      load(ROADS_FILE),
      load("data/boundary.geojson"),
      load("data/destination_areas.geojson"),
      load("data/gates.geojson", true)
    ]);

    window.siteBoundaryData = boundary;
    const visibleGeometryStartedAt = performance.now();
    loadDestinationAreas(areas);

    const roadTypeOrder = { local: 0, minor: 1, major: 2, main: 2, public: 3, haul: 4, community: 5, emergency: 6 };
    const orderedRoadData = {
      ...r,
      features: [...(r.features || [])]
        .filter(feature => emergencyMode || String(feature.properties?.type || "").trim().toLowerCase() !== "emergency")
        .sort((a, b) => {
        const typeA = String(a.properties?.type || "").trim().toLowerCase();
        const typeB = String(b.properties?.type || "").trim().toLowerCase();
        return (roadTypeOrder[typeA] ?? -1) - (roadTypeOrder[typeB] ?? -1);
      })
    };

    const roadCasingLayer = L.geoJSON(orderedRoadData, {
      pane: "roadCasingPane",
      smoothFactor: 1.5,
      interactive: false,
      style: roadCasingStyle
    });

    let roadLayer = L.geoJSON(orderedRoadData, {
      pane: "siteReferenceRoads",
      smoothFactor: 1.5,
      style: roadStyle,
      onEachFeature: bindRoadPopup
    });
    displayedRoadLayer = roadLayer;
    displayedRoadLayerGroup = L.layerGroup([roadCasingLayer, roadLayer]).addTo(map);

    // Gate symbols are map references only; they are not selectable origins.
    renderGateMarkers(gates);

    // The first view is defined by boundary.geojson, not by the road network
    // or destination extents. This guarantees the complete site boundary is
    // visible and centred on both desktop and mobile.
    const boundaryBounds = L.geoJSON(boundary).getBounds();
    if (!boundaryBounds.isValid()) {
      throw new Error("Invalid or empty data/boundary.geojson map extent.");
    }
    siteBounds = boundaryBounds;

    map.invalidateSize({ pan: false, animate: false });
    map.invalidateSize({ pan: false, animate: false });
    map.fitBounds(boundaryBounds, {
      padding: [20, 20],
      animate: false
    });

    // On mobile, start about 50% closer than the full-boundary overview.
    // A 0.6 Leaflet zoom-level increase is approximately a 1.5x scale change.
    if (window.matchMedia("(max-width: 760px)").matches) {
      map.setZoom(map.getZoom() + 0.26, { animate: false });
    }

    window.recordMapLoadTiming?.("Prepare and render initial boundary and road geometry", visibleGeometryStartedAt);
    window.initialMapGeometryReady = true;
    document.dispatchEvent(new Event("laar-initial-map-rendered"));

    // Wait for Leaflet to paint the final centred map before showing route loading.
    const paintWaitStartedAt = performance.now();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    window.recordMapLoadTiming?.("Wait for initial centred map paint", paintWaitStartedAt);
    setMapLoading(false);
    setRoutesLoading(true);
    await new Promise(resolve => requestAnimationFrame(() => resolve()));

    const routingDataStartedAt = performance.now();
    const [d, metadata, topology, bannedTurns] = await Promise.all([
      load("data/destination_points.geojson"),
      load("data/meta.json", true),
      load("data/routing-network.json"),
      load("data/banned_turns.geojson")
    ]);

    if (
      typeof prepareRoutingStart !== "function" ||
      typeof initialiseLocationControls !== "function"
    ) {
      throw new Error(
        "live-location.js did not load. Check script order."
      );
    }

    await new Promise(resolve => setTimeout(resolve, 0));

    window.recordMapLoadTiming?.("Load routing data set", routingDataStartedAt);
    if (!topology || topology.schemaVersion !== 1 || !Array.isArray(topology.nodes) ||
        !Array.isArray(topology.links) || topology.nodes.length === 0 || topology.links.length === 0) {
      throw new Error("Required prebuilt routing network data/routing-network.json is missing or invalid. Run npm run build:routing-network and deploy the generated file.");
    }
    prebuiltRoutingNetwork = topology;
    bannedTurnsData = bannedTurns;
    networkInputs = { r, d, metadata };
    vehicleMode = $("vehicleType").value;
    const networkBuildStartedAt = performance.now();
    const invalidAccessCount = reportAccessData(r);
    console.info("Using required prebuilt routing network", prebuiltRoutingNetwork.statistics);
    await build(r, d, metadata);
    window.recordMapLoadTiming?.("Build selected vehicle routing network (" + vehicleMode + ")", networkBuildStartedAt);

    // Reapply the selected vehicle's road styling after its graph is ready.
    // Keep Routes Loading visible until the mobile viewport and rendered map
    // layers have settled and passed through browser paint frames.
    refreshVehicleRoads();

    const reviewed =
      metadata?.network_reviewed_at ??
      metadata?.routing?.network_reviewed_at;

    // Initial map centring is complete before the routing data is loaded.

    destinationOptions = [];

    const missingPolygons = [];

    locations.forEach(location => {
      if (!destinationAreas.has(location.name)) missingPolygons.push(location.name);
    });

    buildDestinationOptions();

    if (!destinationOptions.length) {
      throw new Error("No destination areas.");
    }

    $("startMode").value = "live";

    $("vehicleType").disabled = false;
    $("vehicleType").onchange = changeVehicle;
    document.querySelectorAll('input[name="vehicleTypeChoice"]').forEach(radio => {
      radio.checked = radio.value === $("vehicleType").value;
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        $("vehicleType").value = radio.value;
        $("vehicleType").dispatchEvent(new Event("change", { bubbles: true }));
      });
    });
    document.querySelectorAll('input[name="startModeChoice"]').forEach(radio => {
      radio.checked = radio.value === $("startMode").value;
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        $("startMode").value = radio.value;
        $("startMode").dispatchEvent(new Event("change", { bubbles: true }));
      });
    });

    document.querySelectorAll('input[name="destinationModeChoice"]').forEach(radio => {
      radio.checked = radio.value === "list";
      radio.addEventListener("change", () => {
        if (!radio.checked) return;
        setDestinationSelectionMode(radio.value === "map");
      });
    });

    $("destinationSearch").disabled = false;
    $("end").disabled = false;
    const contractorToggle = $("contractorFilterToggle");
    const contractorDialog = $("contractorFilterDialog");
    const filterGroups = [
      {id: "contractorFilterOptions", field: "contractor", selected: selectedContractors},
      {id: "destinationTypeFilterOptions", field: "type", selected: selectedDestinationTypes, values: ["LAAR", "WAN", "ASSET", "CARPARK"]}
    ];
    const closeContractorDialog = () => {
      if (contractorDialog) contractorDialog.hidden = true;
      if (contractorToggle) contractorToggle.checked = false;
    };
    const scrollMobilePlannerToBottom = () => {
      if (!window.matchMedia("(max-width: 760px)").matches) return;
      requestAnimationFrame(() => {
        const panel = $("navigationPanel");
        if (panel) panel.scrollTo({ top: panel.scrollHeight, behavior: "smooth" });
      });
    };
    const renderDestinationFilterOptions = () => {
      for (const group of filterGroups) {
        const container = $(group.id);
        if (!container) continue;
        container.replaceChildren();
        const values = group.values || [...new Set(destinationOptions.map(item => String(item[group.field] || "").trim()).filter(Boolean))]
          .sort((a, b) => a.localeCompare(b, undefined, {numeric: true}));
        for (const value of values) {
          const label = document.createElement("label");
          label.className = "contractor-filter-option";
          const input = document.createElement("input");
          input.type = "checkbox";
          input.value = value;
          input.checked = group.selected.has(value) || (group.field === "type" && group.selected.has(value.toUpperCase()));
          input.addEventListener("change", () => {
            if (input.checked) group.selected.add(value);
            else group.selected.delete(value);
            renderDestinationOptions();
          });
          const text = document.createElement("span");
          text.textContent = value;
          label.append(input, text);
          container.appendChild(label);
        }
      }
    };
    if (contractorToggle && contractorDialog) {
      contractorToggle.disabled = false;
      renderDestinationFilterOptions();
      contractorToggle.addEventListener("change", () => {
        contractorDialog.hidden = !contractorToggle.checked;
        if (contractorToggle.checked) scrollMobilePlannerToBottom();
      });
      $("contractorFilterApply")?.addEventListener("click", closeContractorDialog);
      $("contractorFilterClear")?.addEventListener("click", () => {
        selectedContractors.clear();
        selectedDestinationTypes.clear();
        renderDestinationFilterOptions();
        renderDestinationOptions();
      });
      document.addEventListener("click", event => {
        if (event.target.closest(".contractor-filter-wrap, .destination-filter-bar")) return;
        if (!contractorDialog.hidden) closeContractorDialog();
      });
      document.addEventListener("keydown", event => {
        if (event.key === "Escape" && !contractorDialog.hidden) closeContractorDialog();
      });
    }
    const pickerToggle = $("destinationPickerToggle");
    const pickerList = $("destinationPickerList");
    if (pickerToggle && pickerList) {
      pickerToggle.disabled = false;
      pickerToggle.addEventListener("click", () => {
        const opening = pickerList.hidden;
        pickerList.hidden = !opening;
        pickerToggle.setAttribute("aria-expanded", String(opening));
        if (opening) scrollMobilePlannerToBottom();
      });
      document.addEventListener("click", event => {
        if (event.target.closest("#destinationPickerToggle, #destinationPickerList")) return;
        pickerList.hidden = true;
        pickerToggle.setAttribute("aria-expanded", "false");
      });
      pickerToggle.addEventListener("keydown", event => {
        if (event.key === "Escape") {
          pickerList.hidden = true;
          pickerToggle.setAttribute("aria-expanded", "false");
        }
      });
    }
    $("destinationSearch").oninput = renderDestinationOptions;

    // Enter in the search box only filters the list; it must not silently
    // select a destination or start routing.
    $("destinationSearch").onkeydown = event => {
      if (event.key === "Enter") event.preventDefault();
    };

    renderDestinationOptions();

    $("end").onchange = () => {
      if ($("end").value === "") {
        clearRoute();
        updateDestinationUrl();
        status("Select a destination.");
      } else {
        calculate(false, true);
      }
    };

    initialiseLocationControls();
    addMapLegend();

    const health = {
      roads: features(r, ROADS_FILE).length,
      permittedRoads: roads.length,
      invalidAccessRoads: invalidAccessCount,
      unavailableDestinations: locations.filter(item => !item.valid).length,
      missingDestinationPolygons: missingPolygons.length,
      duplicateDestinations: ignoredDestinationNames.length
    };
    console.info("LAAR network health", health);

    status(
      "Vehicle: " + vehicleMode + ". " + roads.length + " eligible roads, " +
      destinationOptions.length + " unique destinations.\n" +
      "Snap limit: " + MAX_SNAP + " m.\n" +
      "Blocked roads with invalid access fields: " + invalidAccessCount + ".\n" +
      "Skipped duplicate centroids: " +
      ignoredDestinationNames.length + "." +
      (missingPolygons.length
        ? "\nMissing polygon matches: " + missingPolygons.join(", ")
        : "")
    );

    // Default to current-location origin. GPS starts automatically; compass
    // permission and sensor listening begin only when Start live route is tapped.
    // Shared-link destinations are not restored automatically on refresh.
    $("startMode").value = "live";
    document.querySelectorAll('input[name="startModeChoice"]').forEach(radio => {
      radio.checked = radio.value === $("startMode").value;
    });
    $("destinationSearch").value = "";
    $("searchStatus").textContent = "";
    clearRoute();

    // Apply a shared destination after all startup defaults have been set.
    // The previous startup reset cleared the selection and removed the query
    // parameter immediately after the URL loader had selected it.
    const hasSharedDestination = new URLSearchParams(window.location.search)
      .has("destination");
    if (hasSharedDestination) {
      loadDestinationFromUrl();
    } else {
      $("end").value = "";
      updateDestinationUrl();
    }

    locationStatus("Requesting your current location…");
    status(
      "Vehicle: " + vehicleMode + ". " + roads.length + " eligible roads. " +
      "Waiting for your current location."
    );
    startLiveLocation(false);
    window.laarNetworkBuildReady = true;

    await waitForInitialMapPresentation();
    window.laarInitialMapViewPending = false;

    setRoutesLoading(false);
    setMapLoading(false);
    window.recordMapLoadTiming?.("Application initialisation total", window.mapLoadTimingState?.startedAt ?? performance.now());
    window.updateMapLoadTimingSummary?.();

  } catch (error) {
    window.laarInitialMapViewPending = false;
    setMapLoading(false);
    setRoutesLoading(false);
    for (const id of [
      "vehicleType", "end", "startMode",
      "destinationSearch"
    ]) {
      if ($(id)) $(id).disabled = true;
    }

    status("Setup error: " + error.message);
    console.error(error);
  }
}


/* Initialisation is started by main.js after all modules load. */
