"use strict";

/* NAVIGATION HUD PRESENTATION AND RENDERING */

function updateNavigationDiagnosticsReport() {
  // The standalone diagnostics report has been removed from the navigation UI.
}

/*
 * HUD availability follows the Roads-layer hud attribute, not the project
 * boundary or vehicle-access filter. A GPS position must match a road closely
 * and that road's hud value must explicitly be "yes".
 */
function isHudAvailableOnCurrentRoad() {
  if (!livePosition || !Array.isArray(livePosition.point) ||
      !Array.isArray(allRoadCandidates) || !allRoadCandidates.length) return false;

  let nearestRoad = null;
  let nearestOffset = Infinity;
  for (const road of allRoadCandidates) {
    if (!Array.isArray(road.pts) || road.pts.length < 2) continue;
    const projection = nearest(livePosition.point, road.pts);
    if (Number.isFinite(projection.offset) && projection.offset < nearestOffset) {
      nearestOffset = projection.offset;
      nearestRoad = road;
    }
  }

  const accuracy = Number(livePosition.accuracy);
  const maximumSnapDistance = Number.isFinite(accuracy) && accuracy > 0
    ? Math.max(8, Math.min(accuracy, 20))
    : 8;
  const hudValue = String(nearestRoad?.properties?.hud ?? "")
    .trim().toLowerCase();

  return Boolean(nearestRoad && nearestOffset <= maximumSnapDistance && hudValue === "yes");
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
    if (!journeyStartConfirmed || !hud || !isHudAvailableOnCurrentRoad()) {
      if (hud) hud.hidden = true;
      return;
    }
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

function updateEmergencyCountdown() {
  const panel = $("emergencyCountdown");
  if (!panel) return;
  if (!emergencyMode || !journeyStartConfirmed || !routeLayer || !livePosition?.point) {
    panel.hidden = true;
    return;
  }
  const segments = window.routeGuidancePlan?.segments || [];
  if (!segments.length) {
    panel.hidden = true;
    return;
  }

  let closest = null;
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    const projection = nearest(livePosition.point, segment.pts);
    if (Number.isFinite(projection.offset) && (!closest || projection.offset < closest.offset)) {
      closest = { index, offset: projection.offset, measure: projection.m, segment };
    }
  }
  if (!closest) {
    panel.hidden = true;
    return;
  }

  const geometryLength = Number(closest.segment.geometryLength) || 0;
  const fraction = geometryLength > 0
    ? Math.max(0, Math.min(1, closest.measure / geometryLength))
    : 0;
  let remainingMetres = (Number(closest.segment.length) || 0) * (1 - fraction);
  let remainingSeconds = (Number(closest.segment.seconds) || 0) * (1 - fraction);
  for (let index = closest.index + 1; index < segments.length; index++) {
    remainingMetres += Number(segments[index].length) || 0;
    remainingSeconds += Number(segments[index].seconds) || 0;
  }

  const distanceText = remainingMetres >= 1000
    ? (remainingMetres / 1000).toFixed(1) + " km"
    : Math.max(0, Math.round(remainingMetres / 10) * 10) + " m";
  const totalMinutes = Math.max(0, Math.round(remainingSeconds / 60));
  const timeText = String(Math.floor(totalMinutes / 60)).padStart(2, "0") + ":" +
    String(totalMinutes % 60).padStart(2, "0");
  $("emergencyDistanceRemaining").textContent = distanceText;
  $("emergencyTimeRemaining").textContent = timeText;
  panel.hidden = false;
}

function updateJourneyGuidanceCore() {
  updateEmergencyCountdown();
  updateLiveMarkerHeading();
  updateNavigationDiagnosticsReport();
  const hud = $("journeyGuidance");
  if (!hud) return;

  const arrow = $("journeyDirectionArrow");
  const instruction = $("journeyDirectionText");
  const distanceLabel = $("journeyDirectionDistance");
  const diagnostics = $("journeyGuidanceDiagnostics");
  const roundaboutGraphic = $("journeyRoundaboutGraphic");

  if (!journeyStartConfirmed || !isHudAvailableOnCurrentRoad()) {
    hud.hidden = true;
    hud.setAttribute("hidden", "");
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
  // Keep the HUD hidden until GPS identifies a qualifying road.
  if (!livePosition) {
    hud.hidden = true;
    return;
  }
  if (!routeLayer || !window.routeGuidancePlan?.points?.length) {
    showWaitingState("Waiting for route", "Navigation is active; route guidance points are not available.");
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
