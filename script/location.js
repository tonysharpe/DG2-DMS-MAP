"use strict";

let locationWatchId = null;
let livePosition = null;
let previousHeadingPosition = null;
let liveHeadingDegrees = null;
let deviceHeadingDegrees = null;
let deviceOrientationListening = false;
let nextRouteBearing = null;
let journeyStartConfirmed = false;
let liveLocationMarker = null;
// GPS accuracy buffer intentionally removed; the live marker is the sole location cue.
let liveAccuracyCircle = null;
let liveNavigationActive = false;
let liveCameraFollowEnabled = false;
let screenWakeLock = null;
let screenWakeLockRequestPending = false;
let lastLiveRouteAttemptAt = 0;
let lastLiveRerouteAt = 0;
const LIVE_ROUTE_DEVIATION_METRES = 75;
const LIVE_ROUTE_MIN_ACCURACY_METRES = 50;
const LIVE_REROUTE_COOLDOWN_MS = 15000;
const LIVE_ROUTE_ATTEMPT_COOLDOWN_MS = 15000;
const LIVE_FOLLOW_ZOOM = 19; // Baseline navigation zoom before widening the initial view.
const LIVE_START_VIEW_AREA_FACTOR = 3;
const LIVE_START_ZOOM = LIVE_FOLLOW_ZOOM - Math.log2(LIVE_START_VIEW_AREA_FACTOR);
let mapClickOrigin = null;
let mapClickOriginMarker = null;
const MAP_CLICK_BUFFER_METRES = 15000;
const MAIN_ROAD_40_PERCENT_BUFFER_METRES = 50;
let locationWatchGeneration = 0;
const LIVE_LOCATION_MAX_AGE = 60000;

let liveJourneyStartPending = false;

/*
 * ROUTE DEMONSTRATION
 * Moves a separate simulated marker along the calculated route. It temporarily
 * supplies synthetic coordinates to the existing guidance renderer, while
 * ignoring incoming GPS fixes. It never changes the route or requests location.
 */
let demoAnimationFrame = null;
let demoRunning = false;
let demoPaused = false;
let demoPreviousLivePosition = null;
let demoPreviousNavigationState = null;
let demoMarker = null;
let demoRouteSegments = [];
let demoRouteLength = 0;
let demoLastFrameTime = 0;
const DEMO_SPEED_METRES_PER_SECOND = 40;

function setDemoMarker(point, heading) {
  const latlng = ll(point);
  if (!demoMarker) {
    demoMarker = L.marker(latlng, {
      icon: L.divIcon({
        className: "laar-live-heading-marker",
        html: '<span class="laar-live-heading-rotator"><span class="laar-live-heading-arrow" aria-hidden="true"></span><span class="laar-live-heading-core" aria-hidden="true"></span></span>',
        iconSize: [32, 42],
        iconAnchor: [16, 22]
      }),
      zIndexOffset: 1100,
      pane: "liveLocationPane",
      keyboard: false
    }).addTo(map);
  } else {
    demoMarker.setLatLng(latlng);
  }
  const element = demoMarker.getElement();
  if (element && Number.isFinite(heading)) {
    element.style.setProperty("--laar-live-heading", heading + "deg");
  }
}

function clearDemoMarker() {
  if (demoMarker && map) map.removeLayer(demoMarker);
  demoMarker = null;
}

function demoPointAt(distanceAlongRoute) {
  for (const segment of demoRouteSegments) {
    if (distanceAlongRoute <= segment.end || segment === demoRouteSegments[demoRouteSegments.length - 1]) {
      const fraction = segment.length > 0
        ? Math.max(0, Math.min(1, (distanceAlongRoute - segment.start) / segment.length))
        : 0;
      return {
        point: [
          segment.a[0] + (segment.b[0] - segment.a[0]) * fraction,
          segment.a[1] + (segment.b[1] - segment.a[1]) * fraction
        ],
        heading: bearingDegrees(
          ll(segment.a)[0], ll(segment.a)[1],
          ll(segment.b)[0], ll(segment.b)[1]
        )
      };
    }
  }
  const last = demoRouteSegments[demoRouteSegments.length - 1];
  return {point: last.b, heading: 0};
}

function stopDemoJourney(completed = false) {
  if (!demoRunning) return;
  demoRunning = false;
  demoPaused = false;
  if (demoAnimationFrame !== null) cancelAnimationFrame(demoAnimationFrame);
  demoAnimationFrame = null;
  clearDemoMarker();
  livePosition = demoPreviousLivePosition;
  if (demoPreviousNavigationState) {
    journeyStartConfirmed = demoPreviousNavigationState.journeyStartConfirmed;
    liveNavigationActive = demoPreviousNavigationState.liveNavigationActive;
    liveCameraFollowEnabled = demoPreviousNavigationState.liveCameraFollowEnabled;
  }
  demoPreviousLivePosition = null;
  demoPreviousNavigationState = null;
  if ($("startDemoJourney")) $("startDemoJourney").hidden = false;
  if ($("stopDemoJourney")) $("stopDemoJourney").hidden = true;
  if ($("pauseDemoJourney")) { $("pauseDemoJourney").hidden = true; $("pauseDemoJourney").textContent = "Pause"; }
  if ($("startLiveRoute")) $("startLiveRoute").disabled = false;
  if ($("journeyStage")) $("journeyStage").textContent = completed ? "Demo complete" : "Live Routing";
  if (!journeyStartConfirmed && $("journeyGuidance")) $("journeyGuidance").hidden = true;
  if (livePosition && liveLocationMarker) {
    liveLocationMarker.setLatLng([livePosition.latitude, livePosition.longitude]);
  }
  updateJourneyGuidance();
}

function animateDemoJourney(timestamp) {
  if (!demoRunning || demoPaused) return;
  if (!demoLastFrameTime) demoLastFrameTime = timestamp;
  const elapsedSeconds = Math.min(0.1, Math.max(0, (timestamp - demoLastFrameTime) / 1000));
  demoLastFrameTime = timestamp;
  demoDistanceTravelled = Math.min(
    demoRouteLength,
    demoDistanceTravelled + elapsedSeconds * DEMO_SPEED_METRES_PER_SECOND
  );
  const current = demoPointAt(demoDistanceTravelled);
  const latlng = ll(current.point);
  livePosition = {
    latitude: latlng[0],
    longitude: latlng[1],
    accuracy: 0,
    timestamp: Date.now(),
    point: current.point
  };
  setDemoMarker(current.point, current.heading);
  if (liveCameraFollowEnabled) {
    map.setView(latlng, map.getZoom(), {animate: false});
  }
  updateJourneyGuidance();

  if (demoDistanceTravelled >= demoRouteLength) {
    stopDemoJourney(true);
    return;
  }
  demoAnimationFrame = requestAnimationFrame(animateDemoJourney);
}

let demoDistanceTravelled = 0;

function startDemoJourney() {
  if (demoRunning) return;
  const points = window.routeGuidancePlan?.points;
  if (!routeLayer || !Array.isArray(points) || points.length < 2) {
    locationStatus("Calculate a route with at least two route points before starting the demo.");
    return;
  }

  demoRouteSegments = [];
  demoRouteLength = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const length = dist(a, b);
    if (!Number.isFinite(length) || length <= 0) continue;
    demoRouteSegments.push({
      a, b, length,
      start: demoRouteLength,
      end: demoRouteLength + length
    });
    demoRouteLength += length;
  }
  if (!demoRouteSegments.length || demoRouteLength <= 0) {
    locationStatus("The selected route does not contain a usable path to simulate.");
    return;
  }

  demoPreviousLivePosition = livePosition;
  demoPreviousNavigationState = {
    journeyStartConfirmed,
    liveNavigationActive,
    liveCameraFollowEnabled
  };
  demoRunning = true;
  demoPaused = false;
  demoDistanceTravelled = 0;
  demoLastFrameTime = 0;
  journeyStartConfirmed = true;
  liveNavigationActive = true;
  liveCameraFollowEnabled = true;
  if ($("startDemoJourney")) $("startDemoJourney").hidden = true;
  if ($("stopDemoJourney")) $("stopDemoJourney").hidden = false;
  if ($("pauseDemoJourney")) { $("pauseDemoJourney").hidden = false; $("pauseDemoJourney").textContent = "Pause"; }
  if ($("startLiveRoute")) $("startLiveRoute").disabled = true;
  if ($("journeyStage")) {
    $("journeyStage").textContent = "SIMULATION · " + DEMO_SPEED_METRES_PER_SECOND + " m/s";
  }
  const first = demoPointAt(0);
  const firstLatLng = ll(first.point);
  livePosition = {
    latitude: firstLatLng[0],
    longitude: firstLatLng[1],
    accuracy: 0,
    timestamp: Date.now(),
    point: first.point
  };
  setDemoMarker(first.point, first.heading);
  map.setView(firstLatLng, LIVE_START_ZOOM, {animate: false});
  updateJourneyGuidance();
  demoAnimationFrame = requestAnimationFrame(animateDemoJourney);
}



function toggleDemoPause() {
  if (!demoRunning) return;
  const button = $("pauseDemoJourney");
  if (!demoPaused) {
    demoPaused = true;
    if (demoAnimationFrame !== null) cancelAnimationFrame(demoAnimationFrame);
    demoAnimationFrame = null;
    if (button) button.textContent = "Resume";
    if ($("journeyStage")) $("journeyStage").textContent = "SIMULATION PAUSED · " + DEMO_SPEED_METRES_PER_SECOND + " m/s";
  } else {
    demoPaused = false;
    demoLastFrameTime = 0;
    if (button) button.textContent = "Pause";
    if ($("journeyStage")) $("journeyStage").textContent = "SIMULATION · " + DEMO_SPEED_METRES_PER_SECOND + " m/s";
    demoAnimationFrame = requestAnimationFrame(animateDemoJourney);
  }
}

function locationStatus(_text) {
  // Location feedback is intentionally not rendered in the side menu.
}

function removeMapClickOrigin() {
  mapClickOrigin = null;
  if (mapClickOriginMarker) {
    map.removeLayer(mapClickOriginMarker);
    mapClickOriginMarker = null;
  }
}

/*
 * MAP-CLICK ORIGIN SELECTION
 *
 * The vehicle-specific network is built in app.js. Therefore `roads`
 * already contains only links permitted for the active vehicle.
 * Initially select the geographically nearest permitted link within 15 km.
 * If it cannot route to the selected destination, prepareRoutingStart()
 * searches permitted links within 15 km for the closest routeable alternative.
 */
function chooseMapClickRoad(clickedPoint) {
  let best = null;

  for (const road of roads) {
    const projection = nearest(clickedPoint, road.pts);
    if (!Number.isFinite(projection.offset) || projection.offset > MAP_CLICK_BUFFER_METRES) continue;

    if (!best || projection.offset < best.projection.offset) {
      best = { road, projection };
    }
  }

  return best;
}

/*
 * Return the shortest directed network distance from a projection on a road
 * to a destination node. This is used only to evaluate the optional map-click
 * main-road override; failures simply make that candidate ineligible.
 */
function routeDistanceFromRoadProjection(road, projection, destinationNode) {
  if (!road || !Number.isFinite(projection?.m) ||
      destinationNode === null || destinationNode === undefined) return Infinity;

  // Match the final route graph: the global adjacency can contain links
  // excluded from the active vehicle network. Testing against those links can
  // falsely mark a click candidate as routeable, only for calculate() to fail.
  const allowedRoadIds = new Set(roads.map(candidate => candidate.id));
  let graph = new Map([...adjacency].map(([id, edges]) => [
    id, edges.filter(edge => allowedRoadIds.has(edge.roadId))
  ]));
  let startNode;
  const existingCut = road.cuts.find(cut =>
    Math.abs(cut.m - projection.m) <= ROAD_CUT_TOLERANCE);

  if (existingCut) {
    startNode = existingCut.node;
  } else {
    const cuts = [...road.cuts].sort((a, b) => a.m - b.m);
    let before = null;
    let after = null;
    for (let i = 0; i < cuts.length - 1; i++) {
      if (cuts[i].m < projection.m && projection.m < cuts[i + 1].m) {
        before = cuts[i];
        after = cuts[i + 1];
        break;
      }
    }
    if (!before || !after || !adjacency.has(before.node) || !adjacency.has(after.node)) {
      return Infinity;
    }

    graph = new Map([...adjacency].map(([id, edges]) => [
      id, edges.filter(edge => allowedRoadIds.has(edge.roadId))
    ]));
    startNode = "__main_road_test";
    while (graph.has(startNode)) startNode += "_";
    graph.set(startNode, []);
    graph.set(before.node, graph.get(before.node).filter(edge =>
      !(edge.roadId === road.id && edge.to === after.node)));
    graph.set(after.node, graph.get(after.node).filter(edge =>
      !(edge.roadId === road.id && edge.to === before.node)));

    const temporaryCut = {m: projection.m, node: startNode};
    const addSegment = (a, b) => {
      const length = road.length * (b.m - a.m) /
        road.ms[road.ms.length - 1];
      const seconds = length / (road.speedKmh / 3.6);
      const points = section(road, a.m, b.m);
      if (road.direction !== "reverse") {
        graph.get(a.node).push({
          to: b.node, length, seconds, weight: length, pts: points,
          name: road.name, roadId: road.id
        });
      }
      if (road.direction !== "forward") {
        graph.get(b.node).push({
          to: a.node, length, seconds, weight: length, pts: [...points].reverse(),
          name: road.name, roadId: road.id
        });
      }
    };
    addSegment(before, temporaryCut);
    addSegment(temporaryCut, after);
  }

  const distances = new Map([[startNode, 0]]);
  const visited = new Set();
  while (true) {
    let current = null;
    let currentDistance = Infinity;
    for (const [node, value] of distances) {
      if (!visited.has(node) && value < currentDistance) {
        current = node;
        currentDistance = value;
      }
    }
    if (current === null) return Infinity;
    if (current === destinationNode) return currentDistance;
    visited.add(current);
    for (const edge of graph.get(current) || []) {
      if (visited.has(edge.to)) continue;
      const nextDistance = currentDistance + edge.seconds;
      if (nextDistance < (distances.get(edge.to) ?? Infinity)) {
        distances.set(edge.to, nextDistance);
      }
    }
  }
}

function setMapClickOrigin(latlng) {
  if ($("startMode")?.value !== "map") return;
  // Keep map-click mode active after selection so the origin can be moved.
  if (typeof setMapClickHitAreaEnabled === "function") setMapClickHitAreaEnabled(true);

  const clickedPoint = xy([latlng.lng, latlng.lat]);
  const choice = chooseMapClickRoad(clickedPoint);
  if (!choice) {
    const message = "No road permitted for " + vehicleMode +
      " was found within 15 km of this point.";
    locationStatus("Map origin rejected: " + message);
    status("Origin not changed. Click elsewhere on the map.");
    return;
  }

  const { road: selectedRoad, projection } = choice;
  mapClickOrigin = {
    point: clickedPoint,
    snapPoint: [...projection.q],
    offset: projection.offset,
    measure: projection.m,
    attachedRoadId: selectedRoad.id,
    originalAttachedRoadId: selectedRoad.id,
    originalSnapPoint: [...projection.q],
    roadName: selectedRoad.name
  };

  if (mapClickOriginMarker) map.removeLayer(mapClickOriginMarker);
  mapClickOriginMarker = L.circleMarker(latlng, {
    radius: 8,
    color: themeColor("--map-location-outline"),
    weight: 3,
    fillColor: themeColor("--map-location"),
    fillOpacity: 1,
    pane: "liveLocationPane"
  }).addTo(map);
  mapClickOriginMarker.bindTooltip("Map origin — snapped to " + selectedRoad.name, { direction: "top" });

  locationStatus(
    "Map origin selected. Snapped " + projection.offset.toFixed(1) +
    " m to " + selectedRoad.name + "."
  );
  if (typeof renderDestinationOptions === "function") renderDestinationOptions();
  if ($("end")?.value) {
    status("Origin set. Updating the selected LAAR route…");
    calculate(true);
  } else {
    const prompt = "Origin set. Next, select your LAAR destination.";
    status(prompt);
    if ($("searchStatus")) $("searchStatus").textContent = prompt;
    $("destinationSearch")?.focus();
  }
}

function removeLiveLocationLayers() {
  if (liveLocationMarker) {
    map.removeLayer(liveLocationMarker);
    liveLocationMarker = null;
  }
  if (liveAccuracyCircle) {
    map.removeLayer(liveAccuracyCircle);
    liveAccuracyCircle = null;
  }
}

function stopLiveLocation(showMessage = true) {
  stopDemoJourney(false);
  locationWatchGeneration += 1;
  if (locationWatchId !== null) {
    navigator.geolocation.clearWatch(locationWatchId);
    locationWatchId = null;
  }
  livePosition = null;
  liveNavigationActive = false;
  liveCameraFollowEnabled = false;
  journeyStartConfirmed = false;
  releaseScreenWakeLock();
  previousHeadingPosition = null;
  liveHeadingDegrees = null;
  stopDeviceHeading();
  if ($("journeyGuidance")) $("journeyGuidance").hidden = true;
  if ($("startLiveRoute")) $("startLiveRoute").hidden = false;
  if ($("stopLiveRoute")) $("stopLiveRoute").hidden = true;
  syncHeaderLiveRouteButton();
  lastLiveRouteAttemptAt = 0;
  lastLiveRerouteAt = 0;
  removeLiveLocationLayers();
  syncHeaderLiveRouteButton();
  if ($("startMode")?.value === "live") {
    clearRoute();
    status("Live location stopped. Start it again to refresh your position.");
  }
  if (showMessage) locationStatus("");
}

function bearingDegrees(lat1, lon1, lat2, lon2) {
  const rad = Math.PI / 180;
  const p1 = lat1 * rad, p2 = lat2 * rad, dLon = (lon2 - lon1) * rad;
  const y = Math.sin(dLon) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) -
    Math.sin(p1) * Math.cos(p2) * Math.cos(dLon);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function isMobileOrientationDevice() {
  return Boolean(window.matchMedia?.("(pointer: coarse)").matches || navigator.maxTouchPoints > 0);
}

function applyDeviceOrientationHeading(event) {
  let heading = null;
  if (Number.isFinite(event.webkitCompassHeading)) {
    // iOS exposes a compass heading in degrees clockwise from magnetic north.
    heading = event.webkitCompassHeading;
  } else if (
    (event.absolute === true || event.type === "deviceorientationabsolute") &&
    Number.isFinite(event.alpha)
  ) {
    // Chrome Android provides the Earth-referenced reading through
    // deviceorientationabsolute; alpha is converted to clockwise heading.
    const screenAngle = Number.isFinite(screen.orientation?.angle)
      ? screen.orientation.angle
      : (Number.isFinite(window.orientation) ? window.orientation : 0);
    heading = 360 - event.alpha + screenAngle;
  }
  if (!Number.isFinite(heading)) {
    return;
  }
  deviceHeadingDegrees = (heading + 360) % 360;
  liveHeadingDegrees = deviceHeadingDegrees;
  updateLiveMarkerHeading();
}

function attachDeviceOrientationListeners() {
  if (deviceOrientationListening) return;
  window.addEventListener("deviceorientation", applyDeviceOrientationHeading, true);
  window.addEventListener("deviceorientationabsolute", applyDeviceOrientationHeading, true);
  deviceOrientationListening = true;
}

function startDeviceHeading(requestPermission = false) {
  if (!isMobileOrientationDevice() || !("DeviceOrientationEvent" in window)) return;
  const OrientationEvent = window.DeviceOrientationEvent;
  if (typeof OrientationEvent.requestPermission === "function") {
    // iOS requires this call to originate directly from a user gesture.
    if (!requestPermission) return;
    try {
      OrientationEvent.requestPermission().then(permission => {
        if (permission === "granted") attachDeviceOrientationListeners();
      }).catch(error => console.warn("Compass permission was not granted:", error));
    } catch (error) {
      console.warn("Compass permission could not be requested:", error);
    }
    return;
  }
  attachDeviceOrientationListeners();
}

function stopDeviceHeading() {
  if (deviceOrientationListening) {
    window.removeEventListener("deviceorientation", applyDeviceOrientationHeading, true);
    window.removeEventListener("deviceorientationabsolute", applyDeviceOrientationHeading, true);
    deviceOrientationListening = false;
  }
  deviceHeadingDegrees = null;
}

function updateLiveMarkerHeading() {
  if (!liveLocationMarker || liveHeadingDegrees === null) return;
  const element = liveLocationMarker.getElement();
  if (!element) return;
  element.classList.add("laar-live-heading-marker");
  element.style.setProperty("--laar-live-heading", liveHeadingDegrees + "deg");
  element.setAttribute("aria-label", "Live location, facing direction");
}

function isInsideProjectBoundary(latitude, longitude) {
  const data = window.siteBoundaryData;
  if (!data) return Boolean(siteBounds?.contains?.([latitude, longitude]));

  const pointInRing = ring => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      const crosses = ((yi > latitude) !== (yj > latitude)) &&
        (longitude < (xj - xi) * (latitude - yi) / (yj - yi) + xi);
      if (crosses) inside = !inside;
    }
    return inside;
  };
  const pointInPolygon = polygon => {
    if (!polygon?.length || !pointInRing(polygon[0])) return false;
    return !polygon.slice(1).some(hole => pointInRing(hole));
  };
  const inspectGeometry = geometry => {
    if (geometry?.type === "Polygon") return pointInPolygon(geometry.coordinates);
    if (geometry?.type === "MultiPolygon") return geometry.coordinates.some(pointInPolygon);
    if (geometry?.type === "GeometryCollection") return geometry.geometries.some(inspectGeometry);
    return false;
  };

  if (data.type === "FeatureCollection") {
    return data.features.some(feature => inspectGeometry(feature.geometry));
  }
  if (data.type === "Feature") return inspectGeometry(data.geometry);
  return inspectGeometry(data);
}

function updateNavigationDiagnosticsReport() {
  // The standalone diagnostics report has been removed from the navigation UI.
}

function updateJourneyGuidance() {
  try {
    updateJourneyGuidanceCore();
  } catch (error) {
    const hud = $("journeyGuidance");
    const arrow = $("journeyDirectionArrow");
    const graphic = $("journeyRoundaboutGraphic");
    const instruction = $("journeyDirectionText");
    const distance = $("journeyDirectionDistance");
    const diagnostics = $("journeyGuidanceDiagnostics");
    if (!journeyStartConfirmed || !hud) return;
    hud.hidden = false;
    if (graphic) graphic.hidden = true;
    if (arrow) {
      arrow.hidden = false;
      arrow.textContent = "↑";
    }
    if (instruction) instruction.textContent = "Navigation guidance unavailable";
    if (distance) distance.textContent = "";
    if (diagnostics) diagnostics.textContent =
      "Guidance rendering error: " + String(error?.message || error);
    updateNavigationDiagnosticsReport({error: String(error?.message || error)});
    console.error("Navigation guidance rendering failed:", error);
  }
}

function updateJourneyGuidanceCore() {
  updateLiveMarkerHeading();
  updateNavigationDiagnosticsReport();
  const hud = $("journeyGuidance");
  if (!hud) return;

  const arrow = $("journeyDirectionArrow");
  const instruction = $("journeyDirectionText");
  const distanceLabel = $("journeyDirectionDistance");
  const diagnostics = $("journeyGuidanceDiagnostics");
  const roundaboutGraphic = $("journeyRoundaboutGraphic");
  // Simulations follow the complete route, which may begin outside the
  // project polygon. Keep the boundary restriction for real GPS guidance.
  const insideProject = demoRunning || Boolean(
    livePosition && isInsideProjectBoundary(
      livePosition.latitude,
      livePosition.longitude
    )
  );

  if (!journeyStartConfirmed) {
    hud.hidden = true;
    return;
  }
  const showWaitingState = (label, detail) => {
    hud.hidden = false;
      if (arrow) {
      arrow.hidden = false;
      arrow.textContent = "↑";
    }
    if (roundaboutGraphic) {
      roundaboutGraphic.hidden = true;
      roundaboutGraphic.style.removeProperty("display");
      roundaboutGraphic.style.removeProperty("visibility");
      roundaboutGraphic.style.removeProperty("opacity");
    }
    if (instruction) instruction.textContent = label;
    if (distanceLabel) distanceLabel.textContent = "";
    if (diagnostics) diagnostics.textContent = detail;
  };
  if (!livePosition) {
    showWaitingState("Waiting for position", "Navigation is active; waiting for a location fix.");
    return;
  }
  if (!routeLayer || !window.routeGuidancePlan?.points?.length) {
    showWaitingState("Waiting for route", "Navigation is active; route guidance points are not available.");
    return;
  }
  if (!insideProject) {
    showWaitingState("Outside mapped area", "Position is outside the project boundary; turn guidance is paused.");
    return;
  }

  const progress = nearest(livePosition.point, window.routeGuidancePlan.points);
  // Keep the HUD visible once a valid route position exists. A drawing error
  // must never suppress ordinary turn guidance.
  if (Number.isFinite(progress.m)) hud.hidden = false;
  if (arrow) arrow.hidden = false;
  if (roundaboutGraphic) {
    roundaboutGraphic.hidden = true;
    roundaboutGraphic.setAttribute("hidden", "");
    roundaboutGraphic.style.setProperty("display", "none", "important");
    roundaboutGraphic.style.setProperty("visibility", "hidden", "important");
    roundaboutGraphic.style.setProperty("opacity", "0", "important");
  }
  const roundabouts = window.routeGuidancePlan.roundabouts || [];
  // Once progress passes the recorded end of a roundabout traversal,
  // stop considering that traversal current. This lets the next junction take over.
  const nextRoundabout = roundabouts.find(item => {
    const end = Number.isFinite(Number(item.endMetres))
      ? Number(item.endMetres)
      : item.metres + Math.max(0, Number(item.length) || 0);
    return progress.m <= end;
  });
  // Show the roundabout diagram as soon as this is the next guided
  // roundabout and its countdown is active. Keep it visible before the
  // entry link as well as on the ring, but hide it after the recorded exit.
  const roundaboutEnd = nextRoundabout
    ? (Number.isFinite(Number(nextRoundabout.endMetres))
        ? Number(nextRoundabout.endMetres)
        : nextRoundabout.metres + Math.max(0, Number(nextRoundabout.length) || 0))
    : -Infinity;
  const onRoundaboutApproachOrRing = Boolean(
    nextRoundabout && progress.m <= roundaboutEnd
  );
  if (diagnostics) {
    const detected = window.routeGuidancePlan.roundaboutLinkCount || 0;
    const routeEdges = window.routeGuidancePlan.routeEdgeCount || 0;
    const nextText = nextRoundabout
      ? "Next: " + nextRoundabout.name + " (" + Math.max(0, Math.round(nextRoundabout.metres - progress.m)) + " m)"
      : "Next: none";
    const plan = window.routeGuidancePlan;
    const linkLines = nextRoundabout ? [
      "APPROACH | " + (nextRoundabout.entryName || "Unknown") + " | " + Number(nextRoundabout.entryLength || 0).toFixed(1) + " m | " + (nextRoundabout.entryPoints?.length || 0) + " pts",
      ...(nextRoundabout.ringLinks || []).map((link,index) => "ROUNDABOUT " + (index+1) + " | " + link.name + " | " + Number(link.length || 0).toFixed(1) + " m | " + (link.pointCount || 0) + " pts"),
      "EXIT | " + (nextRoundabout.exitName || "Unknown") + " | " + Number(nextRoundabout.exitLength || 0).toFixed(1) + " m | " + (nextRoundabout.exitPoints?.length || 0) + " pts"
    ] : ["No upcoming roundabout traversal"];
    diagnostics.textContent = [
      "Progress: " + (Number.isFinite(progress.m) ? progress.m.toFixed(1) : "invalid") + " m | route " + (plan.points?.length || 0) + " pts | " + (plan.routeEdgeCount || 0) + " edges | " + (plan.junctions?.length || 0) + " junctions",
      "Roundabouts: " + (plan.roundaboutLinkCount || 0) + " links | " + (plan.roundabouts?.length || 0) + " traversals | " + nextText,
      ...linkLines,
      "Simulation: " + (demoRunning ? (demoPaused ? "paused" : "running") : "off") + " at " + DEMO_SPEED_METRES_PER_SECOND + " m/s"
    ].join("\\n");
  }
  if (!Number.isFinite(progress.m)) {
    showWaitingState("Position not matched to route", "The current position could not be matched to the calculated route.");
    return;
  }

  const nextJunction = (window.routeGuidancePlan.junctions || []).find(item =>
    item.metres >= progress.m - 2
  ) || window.routeGuidancePlan.terminal || null;

  // Compare the next roundabout entry with the next ordinary junction.
  // The two slots remain separate: a roundabout never replaces the arrow slot.
  const roundaboutIsNext = Boolean(
    nextRoundabout && (!nextJunction || nextRoundabout.metres <= nextJunction.metres)
  );
  if (onRoundaboutApproachOrRing && roundaboutIsNext) {
    const approachDistance = Math.max(0, nextRoundabout.metres - progress.m);
    // Keep the road-turn slot as a simple roundabout indicator; the full
    // network diagram belongs in the separate roundabout slot.
    if (arrow) {
      arrow.hidden = false;
      arrow.textContent = "—";
    }
    if (roundaboutGraphic) {
      roundaboutGraphic.hidden = false;
      roundaboutGraphic.removeAttribute("hidden");
      roundaboutGraphic.style.removeProperty("display");
      roundaboutGraphic.style.removeProperty("visibility");
      roundaboutGraphic.style.removeProperty("opacity");
    }
    instruction.textContent = "Roundabout";
    distanceLabel.textContent = Math.ceil(approachDistance / 10) * 10 + " m";
    hud.hidden = false;
    if (arrow) arrow.hidden = true;

    if (roundaboutGraphic) {
      try {
      const valid = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
      const ringLinks = (nextRoundabout.networkRingLinks?.length
        ? nextRoundabout.networkRingLinks
        : nextRoundabout.ringLinks || []
      ).filter(link => Array.isArray(link.pts) && link.pts.filter(valid).length >= 2);
      const armLinks = (nextRoundabout.networkArms || [])
        .filter(link => Array.isArray(link.pts) && link.pts.filter(valid).length >= 2);
      const routeEntry = (nextRoundabout.entryPoints || []).filter(valid);
      const routeRing = (nextRoundabout.points || []).filter(valid);
      const routeExit = (nextRoundabout.exitPoints || []).filter(valid);
      const allLines = [
        ...ringLinks.map(link => link.pts.filter(valid)),
        ...armLinks.map(link => link.pts.filter(valid)),
        routeEntry, routeRing, routeExit
      ].filter(points => points.length >= 2);
      const allPoints = allLines.flat();
      // Use the Roads-layer roundabout ring itself as the scale reference.
      // In the 100 px square window, its largest plan-view dimension is 50 px.
      const ringPoints = ringLinks.flatMap(link => link.pts.filter(valid));
      const svgNS = "http://www.w3.org/2000/svg";
      const oldGroup = roundaboutGraphic.querySelector("#journeyRoundaboutRenderedGeometry");
      if (oldGroup) oldGroup.remove();
      const group = document.createElementNS(svgNS, "g");
      group.setAttribute("id", "journeyRoundaboutRenderedGeometry");
      group.setAttribute("fill", "none");
      group.setAttribute("stroke-linecap", "round");
      group.setAttribute("stroke-linejoin", "round");
      if (allPoints.length >= 2 && ringPoints.length >= 2) {
        const minX = Math.min(...ringPoints.map(p => p[0]));
        const maxX = Math.max(...ringPoints.map(p => p[0]));
        const minY = Math.min(...ringPoints.map(p => p[1]));
        const maxY = Math.max(...ringPoints.map(p => p[1]));
        const spanX = Math.max(maxX-minX, 1e-9);
        const spanY = Math.max(maxY-minY, 1e-9);
        const ringDiameter = Math.max(spanX, spanY);
        const scale = 50 / ringDiameter;
        const cx = (minX+maxX)/2, cy = (minY+maxY)/2;
        const projectUnrotated = p => [50+(p[0]-cx)*scale,50-(p[1]-cy)*scale];
        // Use the final coordinate and the last preceding distinct
        // coordinate of the entry link. The assembled route geometry can
        // repeat the endpoint where the approach joins the roundabout.
        // Rotate the complete diagram so the incoming bearing points up.
        let approachRotation = 0;
        if (routeEntry.length >= 2) {
          const latestPoint = routeEntry[routeEntry.length-1];
          let previousPoint = null;
          for (let i = routeEntry.length-2; i >= 0; i--) {
            if (Math.hypot(
              latestPoint[0] - routeEntry[i][0],
              latestPoint[1] - routeEntry[i][1]
            ) > 1e-9) {
              previousPoint = routeEntry[i];
              break;
            }
          }
          if (previousPoint) {
            const previous = projectUnrotated(previousPoint);
            const latest = projectUnrotated(latestPoint);
            const dx = latest[0] - previous[0];
            const dy = latest[1] - previous[1];
            const approachAngle = Math.atan2(dy,dx);
            approachRotation = -Math.PI/2 - approachAngle;
          }
        }
        const cosRotation = Math.cos(approachRotation);
        const sinRotation = Math.sin(approachRotation);
        const project = p => {
          const q = projectUnrotated(p);
          const x = q[0]-50, y = q[1]-50;
          return [
            50 + x*cosRotation - y*sinRotation,
            50 + x*sinRotation + y*cosRotation
          ];
        };
        const addLine = (points, stroke, width) => {
          if (points.length < 2) return;
          const polyline = document.createElementNS(svgNS, "polyline");
          polyline.setAttribute("points", points.map(p => {
            const q=project(p); return q[0].toFixed(2)+","+q[1].toFixed(2);
          }).join(" "));
          polyline.setAttribute("fill","none");
          polyline.setAttribute("stroke",stroke);
          polyline.setAttribute("stroke-width",String(width));
          polyline.setAttribute("stroke-linecap","round");
          polyline.setAttribute("stroke-linejoin","round");
          polyline.setAttribute("vector-effect","non-scaling-stroke");
          group.appendChild(polyline);
        };
        // Roundabout ring links and connecting arms all use minor-road styling,
        // regardless of their source road classification.
        const roadColor = variable => {
          const value = getComputedStyle(document.documentElement)
            .getPropertyValue(variable).trim();
          return value || "#89929b";
        };
        const styledRoads = [...ringLinks, ...armLinks]
          .map(link => link.pts.filter(valid))
          .filter(points => points.length >= 2);
        // Match the main map's two-layer rendering: draw every casing first,
        // then every road surface so junctions read as one connected network.
        for (const points of styledRoads) {
          addLine(points, roadColor("--map-road-outline"), 16.5);
        }
        for (const points of styledRoads) {
          addLine(points, roadColor("--map-public-road"), 11.25);
        }
        // Draw the complete route casing first, then its blue centreline.
        // This keeps the entry, ring and exit visually joined at transitions.
        const roundaboutRouteParts = [routeEntry, routeRing, routeExit]
          .filter(points => points.length >= 2);
        for (const routePoints of roundaboutRouteParts) {
          addLine(routePoints, "#ffffff", 19.5);
        }
        for (const routePoints of roundaboutRouteParts) {
          addLine(routePoints, "#0878d1", 13.5);
        }
        roundaboutGraphic.setAttribute("viewBox","0 0 100 100");
        roundaboutGraphic.setAttribute("preserveAspectRatio","xMidYMid meet");
        roundaboutGraphic.setAttribute("width","100");
        roundaboutGraphic.setAttribute("height","100");
        roundaboutGraphic.appendChild(group);
        roundaboutGraphic.hidden = false;
        if (diagnostics) diagnostics.textContent =
          "SVG geometry rendered: " + allPoints.length + " points across " +
          ringLinks.length + " ring links and " + armLinks.length + " connecting arms.";
      } else {
        roundaboutGraphic.hidden = false;
        if (diagnostics) diagnostics.textContent =
          "Roundabout detected, but Roads-layer link coordinates are empty or invalid.";
      }
      } catch (renderError) {
        // On rendering errors, clear the actual SVG group; never substitute geometry.
        roundaboutGraphic.hidden = false;
        roundaboutGraphic.querySelector("#journeyRoundaboutRenderedGeometry")?.remove();
        if (diagnostics) diagnostics.textContent =
          "Roundabout geometry rendering error: " + String(renderError?.message || renderError);
        console.error("Roundabout HUD geometry rendering failed", renderError);
      }
    }
    return;
  }

  // A single HUD switches its image between the roundabout and turn arrow.
  // Before a roundabout approach, show its description and distance only.
  hud.hidden = false;
  if (roundaboutIsNext) {
    if (arrow) arrow.hidden = true;
    if (roundaboutGraphic) {
    roundaboutGraphic.hidden = true;
    roundaboutGraphic.setAttribute("hidden", "");
    roundaboutGraphic.style.setProperty("display", "none", "important");
    roundaboutGraphic.style.setProperty("visibility", "hidden", "important");
    roundaboutGraphic.style.setProperty("opacity", "0", "important");
  }
    instruction.textContent = "Roundabout";
    distanceLabel.textContent = Math.ceil(Math.max(0, nextRoundabout.metres - progress.m) / 10) * 10 + " m";
    return;
  }
  if (arrow) arrow.hidden = false;
  if (roundaboutGraphic) roundaboutGraphic.hidden = true;
  if (!nextJunction) {
    arrow.textContent = "↑";
    instruction.textContent = "Straight";
    distanceLabel.textContent = "";
    hud.hidden = false;
    return;
  }

  const remaining = Math.max(0, nextJunction.metres - progress.m);

  // Render the next ordinary junction from the actual Roads-layer geometry
  // collected for this route node. Keep the same SVG image slot used by the
  // roundabout diagram so the HUD displays only one junction image at a time.
  if (roundaboutGraphic && Array.isArray(nextJunction.roads) &&
      nextJunction.roads.length) {
    try {
      roundaboutGraphic.querySelector("#journeyRoundaboutRenderedGeometry")?.remove();
      const svgNS = "http://www.w3.org/2000/svg";
      const group = document.createElementNS(svgNS, "g");
      group.setAttribute("id", "journeyRoundaboutRenderedGeometry");
      group.setAttribute("fill", "none");
      group.setAttribute("stroke-linecap", "round");
      group.setAttribute("stroke-linejoin", "round");

      const validPoint = point => Array.isArray(point) &&
        Number.isFinite(point[0]) && Number.isFinite(point[1]);
      const junctionRoads = nextJunction.roads.filter(road =>
        Array.isArray(road.pts) && road.pts.filter(validPoint).length >= 2
      );
      const incomingPoints = (nextJunction.incomingPoints || []).filter(validPoint);
      const outgoingPoints = (nextJunction.outgoingPoints || []).filter(validPoint);
      const junctionPoint = incomingPoints.length
        ? incomingPoints[incomingPoints.length - 1]
        : outgoingPoints[0];
      // Build a larger 113 m square source area, rotate it into the
      // approach orientation, then let the 100x100 SVG viewport crop it.
      // The original 80 m square remains the visible window.
      const VISIBLE_RADIUS_METRES = 40;
      const SOURCE_RADIUS_METRES = VISIBLE_RADIUS_METRES * Math.SQRT2;
      const scale = 50 / VISIBLE_RADIUS_METRES;
      const distanceBetween = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

      // Orient the real map network with the route approach pointing up.
      // For bends, use a 10 m approach tangent rather than the final digitised
      // segment, which may be short or irregular on a curved road.
      let direction = null;
      if (nextJunction.bend && incomingPoints.length >= 2) {
        let remaining = 10;
        const pivot = incomingPoints[incomingPoints.length - 1];
        let approach = null;
        for (let i = incomingPoints.length - 1; i > 0; i--) {
          const a = incomingPoints[i - 1];
          const b = incomingPoints[i];
          const length = distanceBetween(a, b);
          if (length <= 1e-6) continue;
          if (length >= remaining) {
            const fraction = remaining / length;
            approach = [
              b[0] + (a[0] - b[0]) * fraction,
              b[1] + (a[1] - b[1]) * fraction
            ];
            break;
          }
          remaining -= length;
        }
        if (approach) {
          const dx = pivot[0] - approach[0];
          const dy = pivot[1] - approach[1];
          const length = Math.hypot(dx, dy);
          if (length > 1e-6) direction = [dx / length, dy / length];
        }
      }
      if (!direction) {
        for (let i = incomingPoints.length - 1; i > 0; i--) {
          const dx = incomingPoints[i][0] - incomingPoints[i - 1][0];
          const dy = incomingPoints[i][1] - incomingPoints[i - 1][1];
          const length = Math.hypot(dx, dy);
          if (length > 1e-6) {
            direction = [dx / length, dy / length];
            break;
          }
        }
      }
      if (junctionPoint && direction) {
        const [ux, uy] = direction;
        const project = point => {
          const rx = point[0] - junctionPoint[0];
          const ry = point[1] - junctionPoint[1];
          // Rotate the real map coordinates so incoming travel points up.
          const right = rx * uy - ry * ux;
          const forward = rx * ux + ry * uy;
          return [50 + right * scale, 50 - forward * scale];
        };

        // Clip each source segment against a 40 m circle around the junction.
        // Intersections are interpolated, preserving bends and connected links.
        const clipLineToJunction = line => {
          const fragments = [];
          let current = [];
          const addPoint = (target, point) => {
            const last = target[target.length - 1];
            if (!last || distanceBetween(last, point) > 1e-6) target.push(point);
          };
          for (let i = 1; i < line.length; i++) {
            const p0 = line[i - 1], p1 = line[i];
            const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
            const fx = p0[0] - junctionPoint[0];
            const fy = p0[1] - junctionPoint[1];
            const A = dx * dx + dy * dy;
            if (A < 1e-12) continue;
            const B = 2 * (fx * dx + fy * dy);
            const C = fx * fx + fy * fy - SOURCE_RADIUS_METRES * SOURCE_RADIUS_METRES;
            const discriminant = B * B - 4 * A * C;
            let t0 = 0, t1 = 1;
            if (discriminant < 0) {
              if (C > 0 || (fx + dx) ** 2 + (fy + dy) ** 2 >
                  SOURCE_RADIUS_METRES * SOURCE_RADIUS_METRES) {
                if (current.length >= 2) fragments.push(current);
                current = [];
                continue;
              }
            } else {
              const root = Math.sqrt(discriminant);
              const enter = (-B - root) / (2 * A);
              const leave = (-B + root) / (2 * A);
              t0 = Math.max(0, enter);
              t1 = Math.min(1, leave);
              if (t0 > t1) {
                if (current.length >= 2) fragments.push(current);
                current = [];
                continue;
              }
            }
            const start = [p0[0] + dx * t0, p0[1] + dy * t0];
            const end = [p0[0] + dx * t1, p0[1] + dy * t1];
            if (current.length && distanceBetween(current[current.length - 1], start) > 1e-5) {
              if (current.length >= 2) fragments.push(current);
              current = [];
            }
            addPoint(current, start);
            addPoint(current, end);
            if (t1 < 1 - 1e-9) {
              if (current.length >= 2) fragments.push(current);
              current = [];
            }
          }
          if (current.length >= 2) fragments.push(current);
          return fragments;
        };

        const cssColor = variable => {
          const value = getComputedStyle(document.documentElement)
            .getPropertyValue(variable).trim();
          return value || "#89929b";
        };
        const addLine = (linePoints, color, width) => {
          for (const fragment of clipLineToJunction(linePoints)) {
            const polyline = document.createElementNS(svgNS, "polyline");
            polyline.setAttribute("points", fragment.map(point => {
              const p = project(point);
              return p[0].toFixed(2) + "," + p[1].toFixed(2);
            }).join(" "));
            polyline.setAttribute("fill", "none");
            polyline.setAttribute("stroke", color);
            polyline.setAttribute("stroke-width", String(width));
            polyline.setAttribute("stroke-linecap", "round");
            polyline.setAttribute("stroke-linejoin", "round");
            polyline.setAttribute("vector-effect", "non-scaling-stroke");
            group.appendChild(polyline);
          }
        };

        // Draw all clipped Roads-layer casings before surfaces so the
        // junction remains a continuous topographic network.
        for (const road of junctionRoads) {
          addLine(road.pts.filter(validPoint), cssColor("--map-road-outline"), 16.5);
        }
        for (const road of junctionRoads) {
          addLine(road.pts.filter(validPoint), cssColor("--map-public-road"), 11.25);
        }
        // Overlay the selected route on the same clipped and rotated map.
        addLine(incomingPoints, "#ffffff", 19.5);
        addLine(outgoingPoints, "#ffffff", 19.5);
        addLine(incomingPoints, "#0878d1", 13.5);
        addLine(outgoingPoints, "#0878d1", 13.5);
        roundaboutGraphic.setAttribute("viewBox", "0 0 100 100");
        roundaboutGraphic.setAttribute("preserveAspectRatio", "xMidYMid meet");
        roundaboutGraphic.setAttribute("width", "100");
        roundaboutGraphic.setAttribute("height", "100");
        roundaboutGraphic.appendChild(group);
        roundaboutGraphic.hidden = false;
        roundaboutGraphic.removeAttribute("hidden");
        roundaboutGraphic.style.removeProperty("display");
        roundaboutGraphic.style.removeProperty("visibility");
        roundaboutGraphic.style.removeProperty("opacity");
        if (diagnostics) diagnostics.textContent =
          "Roads-layer junction topography clipped to 40 m and rotated to the approach.";
      } else {
        roundaboutGraphic.hidden = true;
        if (diagnostics) diagnostics.textContent =
          "Turn junction detected, but incoming approach geometry is unavailable.";
      }
    } catch (renderError) {
      roundaboutGraphic.querySelector("#journeyRoundaboutRenderedGeometry")?.remove();
      console.error("Turn junction HUD geometry rendering failed:", renderError);
      if (diagnostics) diagnostics.textContent =
        "Turn junction geometry rendering error: " + String(renderError?.message || renderError);
    }
  } else if (roundaboutGraphic) {
    roundaboutGraphic.hidden = true;
  }

  const manoeuvres = {
    straight: "Straight",
    left: "Turn Left",
    right: "Turn Right",
    uturn: "Turn Right",
    "exit-right": "Exit Right",
    "merge-left": "Merge Left",
    finish: "Straight"
  };
  const display = manoeuvres[nextJunction.instruction];
  if (!display || !instruction || !roundaboutGraphic) {
    hud.hidden = true;
    return;
  }

  roundaboutGraphic.hidden = false;
  instruction.textContent = display;
  distanceLabel.textContent = Math.ceil(remaining / 10) * 10 + " m";
  hud.hidden = false;
  updateNavigationDiagnosticsReport();
}

async function requestScreenWakeLock() {
  if (!liveNavigationActive || !("wakeLock" in navigator) ||
      document.visibilityState !== "visible" || screenWakeLock || screenWakeLockRequestPending) return;
  screenWakeLockRequestPending = true;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!liveNavigationActive || document.visibilityState !== "visible") {
      await lock.release();
      return;
    }
    screenWakeLock = lock;
    lock.addEventListener("release", () => {
      if (screenWakeLock === lock) screenWakeLock = null;
      // Android may release the lock when the document is backgrounded.
      // visibilitychange below requests it again when the app returns.
    }, {once: true});
  } catch (error) {
    console.warn("Screen wake lock could not be acquired:", error);
  } finally {
    screenWakeLockRequestPending = false;
  }
}

async function releaseScreenWakeLock() {
  const lock = screenWakeLock;
  screenWakeLock = null;
  if (!lock) return;
  try {
    await lock.release();
  } catch (error) {
    console.warn("Screen wake lock could not be released:", error);
  }
}

document.addEventListener("visibilitychange", () => {
  if (liveNavigationActive && document.visibilityState === "visible") {
    requestScreenWakeLock();
  }
});

function startLiveRoute() {
  // GPS is already running independently. The Start gesture is used only
  // to request compass permission and activate live route guidance.
  startDeviceHeading(true);
  if (!livePosition) {
    liveJourneyStartPending = true;
    locationStatus("Waiting for your current GPS location to start live guidance.");
    return;
  }
  if (!routeLayer) {
    liveJourneyStartPending = true;
    locationStatus("Waiting for the route to be calculated from your location.");
    calculate();
    return;
  }
  liveJourneyStartPending = false;
  confirmBeginJourney();
}

function completePendingLiveJourneyStart() {
  if (!liveJourneyStartPending || !livePosition || !routeLayer) return;
  liveJourneyStartPending = false;
  confirmBeginJourney();
}

function stopLiveRoute() {
  stopDemoJourney(false);
  liveJourneyStartPending = false;
  liveNavigationActive = false;
  liveCameraFollowEnabled = false;
  journeyStartConfirmed = false;
  releaseScreenWakeLock();
  syncHeaderLiveRouteButton();
  if ($("journeyGuidance")) $("journeyGuidance").hidden = true;
  if ($("startLiveRoute")) $("startLiveRoute").hidden = false;
  if ($("stopLiveRoute")) $("stopLiveRoute").hidden = true;
  syncHeaderLiveRouteButton();

  // Preserve the user's current map view when live navigation stops.

  stopDeviceHeading();
  locationStatus("");
}

function confirmBeginJourney() {
  if (!livePosition || !routeLayer) {
    locationStatus("Wait for GPS and a calculated route before beginning.");
    return;
  }
  journeyStartConfirmed = true;
  liveNavigationActive = true;
  liveCameraFollowEnabled = true;
  requestScreenWakeLock();
  syncHeaderLiveRouteButton();
  if ($("journeyGuidance")) $("journeyGuidance").hidden = false;
  if ($("startLiveRoute")) $("startLiveRoute").hidden = true;
  if ($("stopLiveRoute")) $("stopLiveRoute").hidden = false;
  syncHeaderLiveRouteButton();
  updateJourneyGuidance();
  // Centre when navigation starts, with the visible map area widened by a
  // factor of three. GPS updates keep following until the user pans the map.
  map.setView(
    [livePosition.latitude, livePosition.longitude],
    LIVE_START_ZOOM,
    {animate: false}
  );
}

function followLiveLocation() {
  if (!livePosition || $("startMode")?.value !== "live") return;

  // Follow the live position while enabled. A user drag disables this until
  // the recenter control is pressed; retain the current zoom throughout.
  if (liveNavigationActive && liveCameraFollowEnabled) {
    map.setView(
      [livePosition.latitude, livePosition.longitude],
      map.getZoom(),
      {animate: false}
    );
  }

  if (!$("end")?.value) return;

  // If the destination was selected before the first GPS fix, build the
  // initial route once a usable position becomes available.
  if (!routeLayer) {
    if (Date.now() - lastLiveRouteAttemptAt < LIVE_ROUTE_ATTEMPT_COOLDOWN_MS) return;
    lastLiveRouteAttemptAt = Date.now();
    calculate();
    return;
  }

  // After routing is stopped, retain the GPS marker but do not auto-follow
  // the camera or recalculate the route for off-route movement.
  if (!liveNavigationActive) return;

  // Ignore noisy fixes; only reroute when the GPS fix is sufficiently
  // accurate and materially off the currently displayed route.
  if (livePosition.accuracy > LIVE_ROUTE_MIN_ACCURACY_METRES) return;
  const latlngs = routeLayer.getLatLngs();
  if (!Array.isArray(latlngs) || latlngs.length < 2 || !latlngs[0]?.lat) return;

  const routePoints = latlngs.map(point => xy([point.lng, point.lat]));
  const projection = nearest(livePosition.point, routePoints);
  if (!Number.isFinite(projection.offset) ||
      projection.offset <= LIVE_ROUTE_DEVIATION_METRES) return;

  const now = Date.now();
  if (now - lastLiveRerouteAt < LIVE_REROUTE_COOLDOWN_MS) return;
  lastLiveRerouteAt = now;
  locationStatus(
    "You appear to be off the planned route (" +
    Math.round(projection.offset) + " m). Recalculating…"
  );
  calculate();
}

function startLiveLocation(requestOrientationPermission = false) {
  if ($("startMode").value !== "live") $("startMode").value = "live";
  removeMapClickOrigin();
  stopLiveLocation(false);
  clearRoute();
  if (!window.isSecureContext) {
    locationStatus("Location requires HTTPS or a trusted localhost page.");
    return;
  }
  if (!navigator.geolocation) {
    locationStatus("This browser does not support location access.");
    return;
  }
  locationStatus("Requesting your location. Allow access when prompted.");
  status("Waiting for your location. Once available, select a LAAR or click the route button.");
  const generation = locationWatchGeneration;
  try {
    locationWatchId = navigator.geolocation.watchPosition(
      position => {
        if (generation !== locationWatchGeneration || $("startMode").value !== "live" || demoRunning) return;
        const {latitude, longitude, accuracy} = position.coords;
        if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
            !Number.isFinite(accuracy) || accuracy < 0) {
          locationStatus("The browser returned an invalid location.");
          return;
        }
        if (deviceHeadingDegrees === null && Number.isFinite(position.coords.heading) && position.coords.speed > 0.5) {
          liveHeadingDegrees = (position.coords.heading + 360) % 360;
        } else if (deviceHeadingDegrees === null && previousHeadingPosition) {
          const moved = dist(
            xy([previousHeadingPosition.longitude, previousHeadingPosition.latitude]),
            xy([longitude, latitude])
          );
          if (moved >= 3) {
            liveHeadingDegrees = bearingDegrees(
              previousHeadingPosition.latitude, previousHeadingPosition.longitude,
              latitude, longitude
            );
          }
        }
        previousHeadingPosition = {latitude, longitude};
        livePosition = {
          latitude, longitude, accuracy,
          timestamp: position.timestamp,
          point: xy([longitude, latitude])
        };
        // Re-evaluate LAAR options once GPS is available; startMode changes
        // initially run before the asynchronous geolocation callback arrives.
        if (typeof renderDestinationOptions === "function") {
          renderDestinationOptions();
        }
        const latlng = [latitude, longitude];
        if (!liveLocationMarker) {
          liveLocationMarker = L.marker(latlng, {
            icon: L.divIcon({
              className: "laar-live-heading-marker",
              html: '<span class="laar-live-heading-rotator"><span class="laar-live-heading-arrow" aria-hidden="true"></span><span class="laar-live-heading-core" aria-hidden="true"></span></span>',
              iconSize: [32, 42],
              iconAnchor: [16, 22]
            }),
            zIndexOffset: 1000,
            pane: "liveLocationPane",
            keyboard: false
          }).addTo(map);
        } else {
          liveLocationMarker.setLatLng(latlng);
        }
        // No accuracy circle: keep the map clean and make the 2D position marker prominent.
        updateJourneyGuidance();
        followLiveLocation();
        locationStatus(journeyStartConfirmed ? "Journey started" : "");
      },
      error => {
        if (generation !== locationWatchGeneration || $("startMode").value !== "live") return;
        const messages = {
          1: "Location permission was denied. Allow location in your browser's site settings, then retry.",
          2: "Your location is currently unavailable. Check device location services and retry.",
          3: "The location request timed out. Wait for another update or retry."
        };
        locationStatus(messages[error.code] || "Location error: " + error.message);
        if (error.code === 1) stopLiveLocation(false);
      },
      {enableHighAccuracy: true, timeout: 20000, maximumAge: 0}
    );
  } catch (error) {
    stopLiveLocation(false);
    locationStatus("Cannot start live location: " + error.message);
  }
}

function recenterMapOnStart() {
  if (!map) return;

  if ($("startMode")?.value === "live") {
    if (!livePosition) {
      locationStatus("Waiting for a live GPS fix before centring the map.");
      return;
    }
    if (liveNavigationActive) liveCameraFollowEnabled = true;
    map.setView([livePosition.latitude, livePosition.longitude], map.getZoom(), {animate: true});
    return;
  }

  if ($("startMode")?.value === "map" && mapClickOrigin?.point) {
    map.setView(L.latLng(ll(mapClickOrigin.point)), map.getZoom(), {animate: true});
    return;
  }

  if (routeLayer && typeof routeLayer.getBounds === "function" && routeLayer.getLayers().length) {
    const bounds = routeLayer.getBounds();
    if (bounds.isValid()) {
      const first = bounds.getCenter();
      map.setView(first, Math.max(map.getZoom(), 15), {animate: true});
      return;
    }
  }

  locationStatus("Waiting for your current location.");
}

function addRecenterControl() {
  if (!map || map._laarRecenterControl) return;
  const control = L.control({position: "topleft"});
  control.onAdd = function () {
    const button = L.DomUtil.create("button", "laar-recenter-control");
    button.type = "button";
    button.title = "Return to start point or live location";
    button.setAttribute("aria-label", "Return to start point or live location");
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
    L.DomEvent.disableClickPropagation(button);
    L.DomEvent.on(button, "click", recenterMapOnStart);
    return button;
  };
  control.addTo(map);
  map._laarRecenterControl = control;
}

// A live route is initially an overview. Camera-following starts only
// after the user explicitly confirms Begin journey.
const calculateRouteForJourney = calculate;
function syncHeaderLiveRouteButton() {
  // The route preview itself is the source of truth. Live guidance stopping
  // must not disable Start while that preview still exists.
  window.laarRouteAvailable = Boolean(routeLayer);
  document.dispatchEvent(new CustomEvent("laar-route-state-change"));
}
calculate = function () {
  const result = calculateRouteForJourney.apply(this, arguments);
  syncHeaderLiveRouteButton();
  return result;
};

function initialiseLocationControls() {
  $("startLiveRoute")?.addEventListener("click", startLiveRoute);
  $("stopLiveRoute")?.addEventListener("click", stopLiveRoute);
  for (const id of ["startMode"]) {
    if (!$(id)) throw new Error("index.html is missing element id='" + id + "'.");
  }
  addRecenterControl();
  map.on("dragstart", () => {
    if (liveNavigationActive) liveCameraFollowEnabled = false;
  });
  $("startMode").disabled = false;
  $("startMode").onchange = () => {
    clearRoute();
    if ($("startMode").value === "live") {
      if (typeof setMapClickHitAreaEnabled === "function") setMapClickHitAreaEnabled(false);
      removeMapClickOrigin();
      startLiveLocation(false);
    } else if ($("startMode").value === "map") {
      liveJourneyStartPending = false;
      stopLiveLocation(false);
      if (typeof setMapClickHitAreaEnabled === "function") setMapClickHitAreaEnabled(true);
      removeMapClickOrigin();
      map.closePopup();
      locationStatus("Click anywhere on the map. The origin snaps to the nearest road permitted for the selected vehicle within 15 km. The route follows mapped connections and road directions.");
      status("Step 1 of 2: click anywhere on the map to set the origin.");
    }
  };
  window.addEventListener("pagehide", () => stopLiveLocation(false));
}

function prepareRoutingStart() {
  const startMode = $("startMode").value;
  if (startMode === "map" && !mapClickOrigin) {
    throw new Error("Click anywhere on the map to set an origin.");
  }
  if (startMode !== "live" && startMode !== "map") {
    throw new Error("Unsupported start mode. Choose Current Location or Set on Map.");
  }
  if (startMode === "live" && !livePosition) {
    throw new Error("Your location is not available. Start live location and allow access.");
  }
  if (startMode === "live" &&
      !window.matchMedia("(min-width: 761px)").matches &&
      Date.now() - livePosition.timestamp > LIVE_LOCATION_MAX_AGE) {
    throw new Error("Your location reading is older than 60 seconds. Wait for a new reading or retry live location.");
  }
  const snapshot = startMode === "map"
    ? { point: [...mapClickOrigin.point], accuracy: 0, timestamp: Date.now() }
    : {...livePosition, point: [...livePosition.point]};
  let nearestMappedRoad = null;
  if (startMode === "map") {
    // Re-evaluate against the active vehicle network when routing starts.
    const choice = chooseMapClickRoad(snapshot.point);
    if (!choice) {
      throw new Error("No road permitted for " + vehicleMode + " was found within 15 km of the selected map point.");
    }
    nearestMappedRoad = { candidate: choice.road, ...choice.projection };
    mapClickOrigin = {
      ...mapClickOrigin,
      snapPoint: [...choice.projection.q],
      offset: choice.projection.offset,
      measure: choice.projection.m,
      attachedRoadId: choice.road.id,
      originalAttachedRoadId: choice.road.id,
      originalSnapPoint: [...choice.projection.q],
      roadName: choice.road.name
    };
  } else {
    for (const candidate of allRoadCandidates) {
      const projection = nearest(snapshot.point, candidate.pts);
      if (Number.isFinite(projection.offset) &&
          (!nearestMappedRoad || projection.offset < nearestMappedRoad.offset)) {
        nearestMappedRoad = { candidate, ...projection };
      }
    }
  }
  let selectedRoad = startMode === "map"
    ? roads.find(road => road.id === (mapClickOrigin.originalAttachedRoadId || mapClickOrigin.attachedRoadId))
    : nearestMappedRoad
      ? roads.find(road => road.id === nearestMappedRoad.candidate.id)
      : null;
  if (!nearestMappedRoad || !selectedRoad || !Number.isFinite(nearestMappedRoad.offset)) {
    throw new Error(
      "Cannot attach the selected origin to a road permitted for " +
      vehicleMode + ". No route was created."
    );
  }

  // Preserve the true nearest road and projection as the reference for the
  // 40% comparison, even if the separate routeability fallback is needed.
  const originalNearestRoad = selectedRoad;
  const originalNearestProjection = nearest(snapshot.point, originalNearestRoad.pts);
  const originalRoadLocal = String(
    roadField(originalNearestRoad.properties || {}, "local") ?? ""
  ).trim().toLowerCase();

  /*
   * If the closest road is explicitly local: "no", evaluate the original
   * attachment and every eligible major/local:no road within 50 m of its
   * projection. routeDistanceFromRoadProjection returns travel time in seconds,
   * so choose the fastest connected option. The clicked point itself may be
   * much farther from the road; it is not used for the 50 m candidate buffer.
   */
  if (startMode === "map" && originalRoadLocal === "no") {
    const destination = typeof selectedDestination === "function"
      ? selectedDestination()
      : null;
    const originalRoadSnapPoint = originalNearestProjection.q;
    let fastest = null;

    if (destination) {
      const originalTravelSeconds = routeDistanceFromRoadProjection(
        originalNearestRoad, originalNearestProjection, destination.node
      );
      if (Number.isFinite(originalTravelSeconds)) {
        fastest = {
          road: originalNearestRoad,
          projection: originalNearestProjection,
          travelSeconds: originalTravelSeconds,
          isOriginal: true
        };
      }

      const searchNearbyRoads = (majorOnly, requireNonLocal) => {
        for (const candidateRoad of roads) {
          if (candidateRoad.id === originalNearestRoad.id) continue;
          if (majorOnly && candidateRoad.type !== "major") continue;
          if (requireNonLocal) {
            const candidateLocal = String(
              roadField(candidateRoad.properties || {}, "local") ?? ""
            ).trim().toLowerCase();
            if (candidateLocal !== "no") continue;
          }

          const candidateProjection = nearest(originalRoadSnapPoint, candidateRoad.pts);
          if (!Number.isFinite(candidateProjection.offset) ||
              candidateProjection.offset > MAIN_ROAD_40_PERCENT_BUFFER_METRES) continue;

          const candidateTravelSeconds = routeDistanceFromRoadProjection(
            candidateRoad, candidateProjection, destination.node
          );
          if (!Number.isFinite(candidateTravelSeconds)) continue;

          if (!fastest || candidateTravelSeconds < fastest.travelSeconds) {
            fastest = {
              road: candidateRoad,
              projection: candidateProjection,
              travelSeconds: candidateTravelSeconds,
              isOriginal: false
            };
          }
        }
      };

      // Prefer the major-road alternatives first. If neither the original
      // link nor any major-road alternative reaches the LAAR, retry with all
      // road types within the same 50 m buffer.
      searchNearbyRoads(true, true);
      if (!fastest) searchNearbyRoads(false, false);
    }

    if (fastest && !fastest.isOriginal) {
      selectedRoad = fastest.road;
      nearestMappedRoad = {
        candidate: selectedRoad,
        ...fastest.projection,
        offset: dist(snapshot.point, fastest.projection.q)
      };
      mapClickOrigin = {
        ...mapClickOrigin,
        snapPoint: [...fastest.projection.q],
        offset: nearestMappedRoad.offset,
        measure: fastest.projection.m,
        attachedRoadId: selectedRoad.id,
        roadName: selectedRoad.name
      };
      if (mapClickOriginMarker) {
        mapClickOriginMarker.bindTooltip(
          "Map origin — fastest valid route via " + selectedRoad.name,
          { direction: "top" }
        );
      }
      locationStatus(
        "Selected fastest valid route via " + selectedRoad.name +
        " (" + Math.round(fastest.travelSeconds) + " s)."
      );
    }
  }

  // The graph starts at the road projection. Live GPS displays that snapped
  // point; map-click mode preserves the exact clicked coordinate as origin.
  const best = startMode === "map"
    ? nearest(mapClickOrigin.snapPoint, selectedRoad.pts)
    : nearest(snapshot.point, selectedRoad.pts);
  const originPoint = startMode === "map" ? [...snapshot.point] : [...best.q];
  const originOffset = startMode === "map" ? nearestMappedRoad.offset : best.offset;
  snapshot.point = [...best.q];
  const existingCut = selectedRoad.cuts.find(cut =>
    Math.abs(cut.m - best.m) <= ROAD_CUT_TOLERANCE);
  let graph = adjacency;
  let startNode;
  if (existingCut) {
    startNode = existingCut.node;
  } else {
    const cuts = [...selectedRoad.cuts].sort((a, b) => a.m - b.m);
    let before = null;
    let after = null;
    for (let i = 0; i < cuts.length - 1; i++) {
      if (cuts[i].m < best.m && best.m < cuts[i + 1].m) {
        before = cuts[i];
        after = cuts[i + 1];
        break;
      }
    }
    if (!before || !after) {
      throw new Error("Cannot identify the road segment at your location.");
    }
    graph = new Map([...adjacency].map(([id, edges]) => [id, [...edges]]));
    startNode = "__live_start";
    while (graph.has(startNode)) startNode += "_";
    graph.set(startNode, []);
    graph.set(before.node, graph.get(before.node).filter(edge =>
      !(edge.roadId === selectedRoad.id && edge.to === after.node)));
    graph.set(after.node, graph.get(after.node).filter(edge =>
      !(edge.roadId === selectedRoad.id && edge.to === before.node)));
    const temporaryCut = {m: best.m, node: startNode};
    function addSegment(a, b) {
      const length = selectedRoad.length * (b.m - a.m) /
        selectedRoad.ms[selectedRoad.ms.length - 1];
      const seconds = length / (selectedRoad.speedKmh / 3.6);
      const points = section(selectedRoad, a.m, b.m);
      if (selectedRoad.direction !== "reverse") {
        graph.get(a.node).push({
          to: b.node, length, seconds, weight: length, pts: points,
          name: selectedRoad.name, roadId: selectedRoad.id
        });
      }
      if (selectedRoad.direction !== "forward") {
        graph.get(b.node).push({
          to: a.node, length, seconds, weight: length, pts: [...points].reverse(),
          name: selectedRoad.name, roadId: selectedRoad.id
        });
      }
    }
    addSegment(before, temporaryCut);
    addSegment(temporaryCut, after);
  }
  return {
    graph,
    sources: [{
      index: null,
      location: {
        name: startMode === "map" ? "Map click origin" : "My live location (accuracy " + snapshot.accuracy.toFixed(0) + " m)",
        kind: startMode === "map" ? "map" : "live", node: startNode, point: originPoint,
        snapPoint: startMode === "map" ? [...mapClickOrigin.snapPoint] : [...best.q],
        offset: originOffset, attachedRoadId: selectedRoad.id, valid: true
      }
    }]
  };
}


// Keep the route card available for either real guidance or a route simulation.
document.addEventListener("laar-route-state-change", () => {
  const controls = $("journeyControls");
  if (controls) controls.hidden = !window.laarRouteAvailable;
  if (!window.laarRouteAvailable) stopDemoJourney(false);
});
document.addEventListener("DOMContentLoaded", () => {
  $("startDemoJourney")?.addEventListener("click", startDemoJourney);
  $("stopDemoJourney")?.addEventListener("click", () => stopDemoJourney(false));
  $("pauseDemoJourney")?.addEventListener("click", toggleDemoPause);
});
