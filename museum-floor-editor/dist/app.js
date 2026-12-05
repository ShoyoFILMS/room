(() => {
  "use strict";

  const WORLD_SIZE = 20;
  const CELL_SIZE = 0.25;
  const GRID_SIZE = Math.round(WORLD_SIZE / CELL_SIZE);
  const DEFAULT_WALL_HEIGHT = 3;
  const DEFAULT_WALL_THICKNESS = 0.15;
  const WALL_HEIGHT_MIN = 1;
  const WALL_HEIGHT_MAX = 10;
  const WALL_THICKNESS_MIN = 0.05;
  const WALL_THICKNESS_MAX = 1;
  // Half of the visitor's collision width (camera ellipsoid radius 0.35) minus a little slack.
  const PLAYER_RADIUS = 0.345;
  const DEFAULT_WALK_SPEED = 1.3;
  const WALK_SPEED_MIN = 0.5;
  const WALK_SPEED_MAX = 5;
  // Exhibits placed as a rectangle on the floor (the rest hang on walls).
  const FLOOR_TYPES = ["model", "link", "interaction"];
  const EXHIBIT_TYPES = ["model", "image", "video", "link", "interaction"];
  const EXHIBIT_NAMES = { model: "3Dオブジェクト", image: "画像", video: "動画", link: "リンク", interaction: "インタラクション" };
  const EXHIBIT_BADGES = { model: "MODEL", image: "IMAGE", video: "VIDEO", link: "LINK", interaction: "SCRIPT" };
  const EXHIBIT_COLORS = { model: "#6f58a8", image: "#347e91", video: "#a94f58", link: "#2f7fbf", interaction: "#b9831c" };
  const DEFAULT_FLOOR_ITEM_HEIGHT = { model: 1.5, link: 2, interaction: 1 };
  const FLOOR_THICKNESS = 0.08;
  const HISTORY_LIMIT = 80;
  const MEDIA_MARK_DEPTH = 0.3;
  const DEFAULT_VIDEO_VOLUME = 1;
  const DEFAULT_HEARING_DISTANCE = 6;
  const HEARING_DISTANCE_MIN = 1;
  const HEARING_DISTANCE_MAX = 20;

  const planCanvas = document.getElementById("planCanvas");
  const previewCanvas = document.getElementById("previewCanvas");
  const planContext = planCanvas.getContext("2d");
  const toastElement = document.getElementById("toast");
  const emptyPreview = document.getElementById("emptyPreview");
  const previewOverlay = document.querySelector(".preview-overlay");
  const interactionPrompt = document.getElementById("interactionPrompt");
  const interactionExit = document.getElementById("interactionExit");

  const state = {
    tool: "select",
    wallKind: "solid",
    boundaries: [],
    floorMask: new Uint8Array(GRID_SIZE * GRID_SIZE),
    playerStart: null,
    exhibits: [],
    // Space settings: every solid wall uses these unless it has its own height / thickness.
    wallHeight: DEFAULT_WALL_HEIGHT,
    wallThickness: DEFAULT_WALL_THICKNESS,
    walkSpeed: DEFAULT_WALK_SPEED,
    selectedId: null,
    selectedExhibitId: null,
    drawing: null,
    dragging: null,
    panning: null,
    spaceHeld: false,
    history: [],
    future: [],
    view: {
      initialized: false,
      scale: 32,
      baseScale: 32,
      offsetX: 0,
      offsetY: 0,
      width: 0,
      height: 0,
    },
  };

  let toastTimer = 0;
  let previewEngine = null;
  let previewScene = null;
  let previewInteractions = [];
  let activeInteraction = null;
  let previewStartPlayback = null;
  let previewPlaybackStarted = false;
  let previewInteractionDistance = null;
  const previewStartScreen = document.getElementById("previewStart");
  let idCounter = 1;

  const toolNames = {
    select: "選択ツール",
    "wall-h": "横壁ツール",
    "wall-v": "縦壁ツール",
    freehand: "フリーハンド壁ツール",
    fill: "床塗りつぶしツール",
    erase: "消去ツール",
    start: "開始位置ツール",
    model: "3Dオブジェクトツール",
    image: "画像ツール",
    video: "動画ツール",
    link: "リンクツール",
    interaction: "インタラクションツール",
  };

  function isFloorItem(item) {
    return FLOOR_TYPES.includes(item.type);
  }

  // Link targets: http(s) URLs or relative paths only (no javascript:, data:, ...).
  function safeLinkUrl(url) {
    const value = String(url || "").trim();
    const scheme = value.match(/^([a-z][a-z0-9+.-]*):/i);
    if (scheme && !/^https?$/i.test(scheme[1])) return "";
    return value;
  }

  function createId() {
    return `boundary-${Date.now().toString(36)}-${idCounter++}`;
  }

  function cloneBoundaries(boundaries = state.boundaries) {
    return boundaries.map((boundary) => ({
      ...boundary,
      points: boundary.points.map((point) => ({ ...point })),
    }));
  }

  function cloneExhibits(exhibits = state.exhibits) {
    return exhibits.map((exhibit) => ({ ...exhibit }));
  }

  function snapshot() {
    return {
      boundaries: cloneBoundaries(),
      floorMask: Array.from(state.floorMask),
      playerStart: state.playerStart ? { ...state.playerStart } : null,
      exhibits: cloneExhibits(),
      wallHeight: state.wallHeight,
      wallThickness: state.wallThickness,
      walkSpeed: state.walkSpeed,
    };
  }

  function restore(data) {
    state.boundaries = cloneBoundaries(data.boundaries || []);
    state.floorMask = Uint8Array.from(data.floorMask || []);
    if (state.floorMask.length !== GRID_SIZE * GRID_SIZE) {
      state.floorMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
    }
    state.playerStart = data.playerStart ? { ...data.playerStart } : null;
    state.exhibits = cloneExhibits(data.exhibits || []);
    state.wallHeight = data.wallHeight || DEFAULT_WALL_HEIGHT;
    state.wallThickness = data.wallThickness || DEFAULT_WALL_THICKNESS;
    state.walkSpeed = data.walkSpeed || DEFAULT_WALK_SPEED;
    state.selectedId = null;
    state.selectedExhibitId = null;
    renderPlan();
    updateStatus();
  }

  // Effective size of a wall: its own value when set, otherwise the space setting.
  function wallHeightOf(boundary) {
    return boundary && Number.isFinite(boundary.height) ? boundary.height : state.wallHeight;
  }

  function wallThicknessOf(boundary) {
    return boundary && Number.isFinite(boundary.thickness) ? boundary.thickness : state.wallThickness;
  }

  function maxSolidWallThickness() {
    return state.boundaries.reduce((maximum, boundary) => (boundary.kind === "solid" ? Math.max(maximum, wallThicknessOf(boundary)) : maximum), state.wallThickness);
  }

  function remember() {
    state.history.push(snapshot());
    if (state.history.length > HISTORY_LIMIT) state.history.shift();
    state.future.length = 0;
    updateHistoryButtons();
  }

  function undo() {
    if (!state.history.length) return;
    state.future.push(snapshot());
    restore(state.history.pop());
    updateHistoryButtons();
    showToast("元に戻しました");
  }

  function redo() {
    if (!state.future.length) return;
    state.history.push(snapshot());
    restore(state.future.pop());
    updateHistoryButtons();
    showToast("やり直しました");
  }

  function updateHistoryButtons() {
    document.getElementById("undoButton").disabled = state.history.length === 0;
    document.getElementById("redoButton").disabled = state.future.length === 0;
  }

  function showToast(message, isError = false) {
    window.clearTimeout(toastTimer);
    toastElement.textContent = message;
    toastElement.classList.toggle("is-error", isError);
    toastElement.classList.add("is-visible");
    toastTimer = window.setTimeout(() => toastElement.classList.remove("is-visible"), 2600);
  }

  function setTool(tool) {
    state.tool = tool;
    state.drawing = null;
    state.dragging = null;
    document.querySelectorAll("[data-tool]").forEach((button) => {
      button.classList.toggle("is-active", button.dataset.tool === tool);
    });
    planCanvas.style.cursor = tool === "fill" ? "crosshair" : tool === "erase" ? "cell" : tool === "select" ? "default" : "crosshair";
    updateStatus();
    renderPlan();
  }

  function setWallKind(kind) {
    state.wallKind = kind;
    document.querySelectorAll("[data-kind]").forEach((button) => {
      const active = button.dataset.kind === kind;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-checked", String(active));
    });
  }

  function floorCellCount() {
    let count = 0;
    for (const value of state.floorMask) count += value ? 1 : 0;
    return count;
  }

  function updateStatus() {
    document.getElementById("toolStatus").textContent = toolNames[state.tool];
    const solidCount = state.boundaries.filter((item) => item.kind === "solid").length;
    const transparentCount = state.boundaries.length - solidCount;
    document.getElementById("objectStatus").textContent = `壁 ${solidCount} / 透明 ${transparentCount}`;
    const exhibitCount = state.exhibits.length;
    document.getElementById("objectStatus").textContent += ` / 展示 ${exhibitCount}`;
    document.getElementById("floorStatus").textContent = `床 ${(floorCellCount() * CELL_SIZE * CELL_SIZE).toFixed(2)} m²`;
    document.getElementById("zoomStatus").textContent = `${Math.round((state.view.scale / state.view.baseScale) * 100)}%`;
    const startStatus = document.getElementById("playerStartStatus");
    const startValid = isPlayerStartValid();
    startStatus.textContent = state.playerStart
      ? `X ${state.playerStart.x.toFixed(2)} / Y ${state.playerStart.y.toFixed(2)} m${startValid ? "" : "（床外）"}`
      : "未設定";
    startStatus.classList.toggle("is-set", Boolean(state.playerStart && startValid));
    startStatus.classList.toggle("is-invalid", Boolean(state.playerStart && !startValid));
    updateExhibitInspector();
    updateWallInspector();
    updateSpaceSettings();
  }

  function selectedBoundary() {
    return state.boundaries.find((item) => item.id === state.selectedId) || null;
  }

  function updateWallInspector() {
    const inspector = document.getElementById("wallProperties");
    const boundary = selectedBoundary();
    inspector.hidden = !boundary;
    if (!boundary) return;
    const solid = boundary.kind === "solid";
    const badge = document.getElementById("wallKindBadge");
    badge.textContent = solid ? "通常壁" : "透明壁";
    badge.style.background = solid ? "#76503b" : "#278e98";
    document.getElementById("wallHeightInput").value = wallHeightOf(boundary);
    document.getElementById("wallThicknessInput").value = wallThicknessOf(boundary);
    inspector.querySelectorAll(".solid-wall-only").forEach((element) => { element.hidden = !solid; });
    inspector.querySelectorAll(".transparent-wall-only").forEach((element) => { element.hidden = solid; });
  }

  function updateSpaceSettings() {
    const height = document.getElementById("globalWallHeight");
    const thickness = document.getElementById("globalWallThickness");
    if (document.activeElement !== height) height.value = state.wallHeight;
    if (document.activeElement !== thickness) thickness.value = state.wallThickness;
    const walkSpeed = document.getElementById("globalWalkSpeed");
    if (document.activeElement !== walkSpeed) walkSpeed.value = state.walkSpeed;
  }

  const WALL_SIZE_FIELDS = {
    height: { label: "高さ", key: "wallHeight", min: WALL_HEIGHT_MIN, max: WALL_HEIGHT_MAX },
    thickness: { label: "厚さ", key: "wallThickness", min: WALL_THICKNESS_MIN, max: WALL_THICKNESS_MAX },
  };

  // Space setting changed: walls with their own value are asked about, and on OK they
  // drop that value so they follow the new setting. Cancel leaves everything unchanged.
  function commitGlobalWallSize(field, rawValue) {
    const config = WALL_SIZE_FIELDS[field];
    const value = Math.round(clamp(Number(rawValue) || state[config.key], config.min, config.max) * 100) / 100;
    if (value === state[config.key]) {
      updateSpaceSettings();
      return;
    }
    const customized = state.boundaries.filter((boundary) => Number.isFinite(boundary[field]));
    if (customized.length && !window.confirm(`壁の${config.label}を個別に設定した壁が${customized.length}本あります。\nそれらの壁も含めて、すべての壁の${config.label}を ${value} m に変更してよいですか？`)) {
      document.getElementById(field === "height" ? "globalWallHeight" : "globalWallThickness").value = state[config.key];
      return;
    }
    remember();
    state[config.key] = value;
    customized.forEach((boundary) => { delete boundary[field]; });
    renderPlan();
    updateStatus();
    showToast(`壁の${config.label}を ${value} m にしました`);
  }

  function commitWalkSpeed(rawValue) {
    const value = Math.round(clamp(Number(rawValue) || state.walkSpeed, WALK_SPEED_MIN, WALK_SPEED_MAX) * 10) / 10;
    if (value === state.walkSpeed) {
      updateSpaceSettings();
      return;
    }
    remember();
    state.walkSpeed = value;
    updateStatus();
    showToast(`歩く速度を ${value} m/s にしました`);
  }

  function commitWallSize(field, rawValue) {
    const boundary = selectedBoundary();
    if (!boundary || boundary.kind !== "solid") return;
    const config = WALL_SIZE_FIELDS[field];
    const value = Math.round(clamp(Number(rawValue) || state[config.key], config.min, config.max) * 100) / 100;
    remember();
    boundary[field] = value;
    renderPlan();
    updateStatus();
  }

  function selectedExhibit() {
    return state.exhibits.find((item) => item.id === state.selectedExhibitId) || null;
  }

  function updateExhibitInspector() {
    const inspector = document.getElementById("exhibitProperties");
    const exhibit = selectedExhibit();
    inspector.hidden = !exhibit;
    if (!exhibit) return;
    const badge = document.getElementById("exhibitTypeBadge");
    badge.textContent = EXHIBIT_BADGES[exhibit.type];
    badge.style.background = EXHIBIT_COLORS[exhibit.type];
    document.getElementById("exhibitName").value = exhibit.name || "";
    document.getElementById("exhibitUrl").value = exhibit.url || "";
    document.getElementById("exhibitUrlLabel").textContent = exhibit.type === "link" ? "リンク先 (URL)" : "URL";
    document.getElementById("exhibitNewTab").checked = Boolean(exhibit.newTab);
    document.getElementById("exhibitAutoJump").checked = exhibit.autoJump !== false;
    document.getElementById("exhibitShowArea").checked = exhibit.showArea !== false;
    document.getElementById("exhibitScript").value = exhibit.script || "";
    document.getElementById("exhibitWidth").value = exhibit.width;
    document.getElementById("exhibitHeight").value = exhibit.height;
    document.getElementById("exhibitDepth").value = exhibit.depth || 0.25;
    document.getElementById("exhibitRotation").value = exhibit.rotation || 0;
    document.getElementById("exhibitMountingHeight").value = exhibit.mountingHeight || 1.5;
    if (exhibit.type === "image") {
      document.getElementById("exhibitAngle").value = imageAngle(exhibit);
      updateRangeOutputs();
    }
    document.getElementById("exhibitCollision").checked = Boolean(exhibit.collision);
    document.getElementById("exhibitTransparent").checked = Boolean(exhibit.transparent);
    document.getElementById("exhibitFlat").checked = Boolean(exhibit.flat);
    document.getElementById("exhibitAutoplay").checked = Boolean(exhibit.autoplay);
    if (exhibit.type === "video") {
      const playback = videoPlaybackFields(exhibit);
      document.getElementById("exhibitLoop").checked = playback.loop;
      document.getElementById("exhibitVolume").value = Math.round(playback.volume * 100);
      document.getElementById("exhibitHearingDistance").value = playback.hearingDistance;
      updateRangeOutputs();
    }
    inspector.querySelectorAll(".model-only").forEach((element) => { element.hidden = exhibit.type !== "model"; });
    inspector.querySelectorAll(".floor-only").forEach((element) => { element.hidden = !isFloorItem(exhibit); });
    inspector.querySelectorAll(".wall-media-only").forEach((element) => { element.hidden = isFloorItem(exhibit); });
    inspector.querySelectorAll(".url-field").forEach((element) => { element.hidden = exhibit.type === "interaction"; });
    inspector.querySelectorAll(".link-only").forEach((element) => { element.hidden = exhibit.type !== "link"; });
    inspector.querySelectorAll(".interaction-only").forEach((element) => { element.hidden = exhibit.type !== "interaction"; });
    inspector.querySelectorAll(".trigger-only").forEach((element) => { element.hidden = !["link", "interaction"].includes(exhibit.type); });
    inspector.querySelectorAll(".video-only").forEach((element) => { element.hidden = exhibit.type !== "video"; });
    inspector.querySelectorAll(".image-only").forEach((element) => { element.hidden = exhibit.type !== "image"; });
  }

  function updateRangeOutputs() {
    document.getElementById("exhibitVolumeValue").textContent = `${document.getElementById("exhibitVolume").value}%`;
    document.getElementById("exhibitHearingDistanceValue").textContent = `${Number(document.getElementById("exhibitHearingDistance").value).toFixed(1)} m`;
    document.getElementById("exhibitAngleValue").textContent = `${Number(document.getElementById("exhibitAngle").value).toFixed(1)}°`;
  }

  function resizePlanCanvas() {
    const rect = planCanvas.getBoundingClientRect();
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    const oldWidth = state.view.width;
    const oldHeight = state.view.height;
    const oldCenter = state.view.initialized ? screenToWorld(oldWidth / 2, oldHeight / 2) : null;

    planCanvas.width = Math.max(1, Math.round(rect.width * ratio));
    planCanvas.height = Math.max(1, Math.round(rect.height * ratio));
    state.view.width = rect.width;
    state.view.height = rect.height;

    if (!state.view.initialized) {
      const fitted = Math.min(rect.width, rect.height) / (WORLD_SIZE + 2);
      state.view.scale = fitted;
      state.view.baseScale = fitted;
      state.view.offsetX = (rect.width - WORLD_SIZE * fitted) / 2;
      state.view.offsetY = (rect.height - WORLD_SIZE * fitted) / 2;
      state.view.initialized = true;
    } else if (oldCenter) {
      state.view.offsetX = rect.width / 2 - oldCenter.x * state.view.scale;
      state.view.offsetY = rect.height / 2 - oldCenter.y * state.view.scale;
    }

    renderPlan();
  }

  function worldToScreen(point) {
    return {
      x: state.view.offsetX + point.x * state.view.scale,
      y: state.view.offsetY + point.y * state.view.scale,
    };
  }

  function screenToWorld(x, y) {
    return {
      x: (x - state.view.offsetX) / state.view.scale,
      y: (y - state.view.offsetY) / state.view.scale,
    };
  }

  function eventPosition(event) {
    const rect = planCanvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
  }

  function snapToCellCenter(point) {
    return {
      x: clamp(Math.floor(point.x / CELL_SIZE) * CELL_SIZE + CELL_SIZE / 2, CELL_SIZE / 2, WORLD_SIZE - CELL_SIZE / 2),
      y: clamp(Math.floor(point.y / CELL_SIZE) * CELL_SIZE + CELL_SIZE / 2, CELL_SIZE / 2, WORLD_SIZE - CELL_SIZE / 2),
    };
  }

  function allEndpoints() {
    return state.boundaries.flatMap((boundary) => [boundary.points[0], boundary.points[boundary.points.length - 1]]);
  }

  function snapPoint(point, extraPoints = []) {
    const gridPoint = snapToCellCenter(point);
    let closest = gridPoint;
    let closestDistance = CELL_SIZE * 1.1;
    for (const candidate of [...allEndpoints(), ...extraPoints]) {
      const distance = Math.hypot(candidate.x - gridPoint.x, candidate.y - gridPoint.y);
      if (distance <= closestDistance) {
        closest = { x: candidate.x, y: candidate.y };
        closestDistance = distance;
      }
    }
    return closest;
  }

  function isInsideWorld(point) {
    return point.x >= 0 && point.y >= 0 && point.x < WORLD_SIZE && point.y < WORLD_SIZE;
  }

  function drawGrid(context) {
    const { scale, offsetX, offsetY, width, height } = state.view;
    context.fillStyle = "#f2efe8";
    context.fillRect(0, 0, width, height);

    const topLeft = worldToScreen({ x: 0, y: 0 });
    const bottomRight = worldToScreen({ x: WORLD_SIZE, y: WORLD_SIZE });
    context.save();
    context.fillStyle = "#f9f7f2";
    context.shadowColor = "rgba(57, 48, 38, .12)";
    context.shadowBlur = 20;
    context.shadowOffsetY = 7;
    context.fillRect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
    context.restore();

    context.save();
    context.beginPath();
    context.rect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
    context.clip();

    if (scale * CELL_SIZE >= 4) {
      context.strokeStyle = "rgba(99, 91, 81, .085)";
      context.lineWidth = 1;
      context.beginPath();
      for (let i = 0; i <= GRID_SIZE; i++) {
        const value = i * CELL_SIZE;
        if (i % 4 === 0) continue;
        const x = offsetX + value * scale;
        const y = offsetY + value * scale;
        context.moveTo(x, topLeft.y);
        context.lineTo(x, bottomRight.y);
        context.moveTo(topLeft.x, y);
        context.lineTo(bottomRight.x, y);
      }
      context.stroke();
    }

    context.strokeStyle = "rgba(80, 71, 61, .20)";
    context.lineWidth = 1;
    context.beginPath();
    for (let value = 0; value <= WORLD_SIZE; value += 1) {
      const x = offsetX + value * scale;
      const y = offsetY + value * scale;
      context.moveTo(x, topLeft.y);
      context.lineTo(x, bottomRight.y);
      context.moveTo(topLeft.x, y);
      context.lineTo(bottomRight.x, y);
    }
    context.stroke();
    context.restore();

    context.strokeStyle = "#9f978b";
    context.lineWidth = 1;
    context.strokeRect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
  }

  function drawFloor(context) {
    context.save();
    const cellPixels = CELL_SIZE * state.view.scale;
    context.fillStyle = "rgba(137, 144, 147, .58)";
    for (let y = 0; y < GRID_SIZE; y++) {
      for (let x = 0; x < GRID_SIZE; x++) {
        if (!state.floorMask[y * GRID_SIZE + x]) continue;
        const screen = worldToScreen({ x: x * CELL_SIZE, y: y * CELL_SIZE });
        context.fillRect(screen.x, screen.y, cellPixels + 0.5, cellPixels + 0.5);
      }
    }
    context.restore();
  }

  function drawBoundary(context, boundary, isPreview = false) {
    const points = boundary.points.map(worldToScreen);
    if (points.length < 2) return;
    const selected = !isPreview && boundary.id === state.selectedId;

    context.save();
    context.lineCap = "square";
    context.lineJoin = "round";
    if (selected) {
      context.strokeStyle = "#e3a526";
      context.lineWidth = Math.max(7, wallThicknessOf(boundary) * state.view.scale + 6);
      context.setLineDash([]);
      context.beginPath();
      context.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) context.lineTo(points[i].x, points[i].y);
      context.stroke();
    }

    context.strokeStyle = boundary.kind === "transparent" ? "#278e98" : "#76503b";
    context.lineWidth = Math.max(3, wallThicknessOf(boundary) * state.view.scale);
    context.setLineDash(boundary.kind === "transparent" ? [8, 6] : []);
    context.beginPath();
    context.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) context.lineTo(points[i].x, points[i].y);
    context.stroke();

    if (selected) {
      context.setLineDash([]);
      context.fillStyle = "#fff8df";
      context.strokeStyle = "#bc7f0a";
      context.lineWidth = 1.5;
      for (const point of [points[0], points[points.length - 1]]) {
        context.beginPath();
        context.arc(point.x, point.y, 4.5, 0, Math.PI * 2);
        context.fill();
        context.stroke();
      }
    }
    context.restore();
  }

  function drawPlayerStart(context) {
    if (!state.playerStart) return;
    const point = worldToScreen(state.playerStart);
    const valid = isPlayerStartValid();
    context.save();
    context.translate(point.x, point.y);
    context.shadowColor = "rgba(42, 35, 29, .24)";
    context.shadowBlur = 7;
    context.shadowOffsetY = 2;
    context.fillStyle = valid ? "#bf5b36" : "#a74035";
    context.strokeStyle = "#fffaf3";
    context.lineWidth = 2.5;
    context.beginPath();
    context.arc(0, 0, 10, 0, Math.PI * 2);
    context.fill();
    context.stroke();
    context.shadowColor = "transparent";
    context.fillStyle = "white";
    context.beginPath();
    context.arc(0, -3, 2.5, 0, Math.PI * 2);
    context.fill();
    context.fillRect(-2.5, 0, 5, 5.5);
    context.font = "700 8px Inter, sans-serif";
    context.textAlign = "center";
    context.textBaseline = "top";
    context.fillStyle = valid ? "#944129" : "#a74035";
    context.fillText("START", 0, 14);
    context.restore();
  }

  function projectToSegment(point, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared ? clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared, 0, 1) : 0;
    const projected = { x: start.x + dx * t, y: start.y + dy * t };
    const cross = dx * (point.y - projected.y) - dy * (point.x - projected.x);
    return { t, point: projected, distance: Math.hypot(point.x - projected.x, point.y - projected.y), side: cross >= 0 ? 1 : -1 };
  }

  function nearestSolidWall(point, maximumDistance = 0.8, includeTransparent = false) {
    let best = null;
    for (const boundary of state.boundaries) {
      if (boundary.kind !== "solid" && !(includeTransparent && boundary.kind === "transparent")) continue;
      for (let segmentIndex = 1; segmentIndex < boundary.points.length; segmentIndex++) {
        const start = boundary.points[segmentIndex - 1];
        const end = boundary.points[segmentIndex];
        const projection = projectToSegment(point, start, end);
        if (projection.distance <= maximumDistance && (!best || projection.distance < best.distance)) {
          best = { ...projection, wallId: boundary.id, segmentIndex: segmentIndex - 1, start, end };
        }
      }
    }
    return best;
  }

  function mediaPlacement(exhibit) {
    const boundary = state.boundaries.find((item) => item.id === exhibit.wallId);
    if (!boundary) return null;
    // Images may hang on a transparent wall too; videos stay on solid walls only.
    if (boundary.kind !== "solid" && !(exhibit.type === "image" && boundary.kind === "transparent")) return null;
    const start = boundary.points[exhibit.segmentIndex];
    const end = boundary.points[exhibit.segmentIndex + 1];
    if (!start || !end) return null;
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.hypot(dx, dy);
    if (!length) return null;
    const t = clamp(exhibit.wallT, 0, 1);
    const halfSpan = Math.min(exhibit.width || 0, length) / length / 2;
    // Hang on the side that has floor. Only when floor is on both sides (a partition) or
    // on neither does the side chosen at placement time (wallSide) decide.
    const thickness = boundary.kind === "solid" ? wallThicknessOf(boundary) : 0;
    const side = floorFacingSide(start, end, t, halfSpan, thickness) || (exhibit.wallSide < 0 ? -1 : 1);
    return {
      center: { x: start.x + dx * t, y: start.y + dy * t },
      direction: { x: dx / length, y: dy / length },
      normal: { x: -dy / length * side, y: dx / length * side },
      side,
      thickness,
      wallHeight: wallHeightOf(boundary),
      length,
      start,
      end,
    };
  }

  // Normalized loop / volume / hearing-distance settings of a video exhibit. Missing values
  // (data saved before these settings existed) fall back to the defaults.
  function videoPlaybackFields(item) {
    const volume = Number(item.volume);
    const hearingDistance = Number(item.hearingDistance);
    return {
      loop: Boolean(item.loop),
      volume: Number.isFinite(volume) ? clamp(volume, 0, 1) : DEFAULT_VIDEO_VOLUME,
      hearingDistance: Number.isFinite(hearingDistance) ? clamp(hearingDistance, HEARING_DISTANCE_MIN, HEARING_DISTANCE_MAX) : DEFAULT_HEARING_DISTANCE,
    };
  }

  // Rotation of a wall image in degrees (0 = upright, + = clockwise), rounded to 0.1.
  function imageAngle(item) {
    const angle = Number(item.angle);
    return Number.isFinite(angle) ? Math.round(clamp(angle, -180, 180) * 10) / 10 : 0;
  }

  function hasFloorAt(point) {
    if (!isInsideWorld(point)) return false;
    const cell = pointToCell(point);
    return Boolean(state.floorMask[cell.y * GRID_SIZE + cell.x]);
  }

  // Returns 1 or -1 for the side of the wall segment (same sign convention as wallSide)
  // that has more floor cells right next to it, or 0 when it is a tie.
  function floorFacingSide(start, end, t, halfSpan, thickness) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const length = Math.hypot(dx, dy);
    if (!length) return 0;
    const normal = { x: -dy / length, y: dx / length };
    let score = 0;
    for (const along of [-1, -0.5, 0, 0.5, 1]) {
      const u = clamp(t + along * halfSpan, 0, 1);
      const base = { x: start.x + dx * u, y: start.y + dy * u };
      for (const distance of [thickness / 2 + CELL_SIZE / 2, thickness / 2 + CELL_SIZE * 1.5]) {
        if (hasFloorAt({ x: base.x + normal.x * distance, y: base.y + normal.y * distance })) score++;
        if (hasFloorAt({ x: base.x - normal.x * distance, y: base.y - normal.y * distance })) score--;
      }
    }
    return Math.sign(score);
  }

  function modelCorners(exhibit) {
    const angle = (exhibit.rotation || 0) * Math.PI / 180;
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const halfWidth = exhibit.width / 2;
    const halfDepth = exhibit.depth / 2;
    return [
      { x: -halfWidth, y: -halfDepth }, { x: halfWidth, y: -halfDepth },
      { x: halfWidth, y: halfDepth }, { x: -halfWidth, y: halfDepth },
    ].map((point) => ({
      x: exhibit.x + point.x * cosine - point.y * sine,
      y: exhibit.y + point.x * sine + point.y * cosine,
    }));
  }

  function mediaCorners(exhibit) {
    const placement = mediaPlacement(exhibit);
    if (!placement) return [];
    const halfWidth = Math.min(exhibit.width / 2, placement.length / 2);
    // Drawn only on the side the work hangs on (from the wall's center line outward),
    // so the plan shows which face of the wall it is on.
    const near = 0;
    const far = MEDIA_MARK_DEPTH;
    const point = (along, out) => ({
      x: placement.center.x + placement.direction.x * along + placement.normal.x * out,
      y: placement.center.y + placement.direction.y * along + placement.normal.y * out,
    });
    return [point(-halfWidth, near), point(halfWidth, near), point(halfWidth, far), point(-halfWidth, far)];
  }

  function drawExhibit(context, exhibit, isPreview = false) {
    const corners = isFloorItem(exhibit) ? modelCorners(exhibit) : mediaCorners(exhibit);
    if (corners.length < 4) return;
    const screenCorners = corners.map(worldToScreen);
    const selected = !isPreview && state.selectedExhibitId === exhibit.id;
    const colors = { model: "rgba(111, 88, 168, .62)", image: "rgba(52, 126, 145, .70)", video: "rgba(169, 79, 88, .72)", link: "rgba(47, 127, 191, .62)", interaction: "rgba(211, 155, 42, .66)" };
    const strokes = { model: "#543d88", image: "#246274", video: "#843740", link: "#1f5f94", interaction: "#9a6d12" };
    context.save();
    context.beginPath();
    context.moveTo(screenCorners[0].x, screenCorners[0].y);
    for (let index = 1; index < screenCorners.length; index++) context.lineTo(screenCorners[index].x, screenCorners[index].y);
    context.closePath();
    context.fillStyle = colors[exhibit.type];
    context.strokeStyle = selected ? "#e3a526" : strokes[exhibit.type];
    context.lineWidth = selected ? 3 : 1.5;
    if (isPreview) context.setLineDash([6, 4]);
    context.fill();
    context.stroke();
    let center;
    if (isFloorItem(exhibit)) {
      center = worldToScreen({ x: exhibit.x, y: exhibit.y });
    } else {
      const placement = mediaPlacement(exhibit);
      center = worldToScreen({
        x: placement.center.x + placement.normal.x * MEDIA_MARK_DEPTH / 2,
        y: placement.center.y + placement.normal.y * MEDIA_MARK_DEPTH / 2,
      });
    }
    context.setLineDash([]);
    context.fillStyle = "white";
    context.font = "800 9px Inter, sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    const marks = { model: "3D", image: "IMG", video: "▶", link: "LINK", interaction: "JS" };
    context.fillText(marks[exhibit.type], center.x, center.y);
    context.restore();
  }

  function pointInPolygon(point, polygon) {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[i];
      const b = polygon[j];
      const intersects = ((a.y > point.y) !== (b.y > point.y)) && (point.x < (b.x - a.x) * (point.y - a.y) / ((b.y - a.y) || 1e-9) + a.x);
      if (intersects) inside = !inside;
    }
    return inside;
  }

  function hitExhibit(point) {
    for (let index = state.exhibits.length - 1; index >= 0; index--) {
      const exhibit = state.exhibits[index];
      const polygon = isFloorItem(exhibit) ? modelCorners(exhibit) : mediaCorners(exhibit);
      if (polygon.length && pointInPolygon(point, polygon)) return exhibit;
    }
    return null;
  }

  function renderPlan() {
    const ratio = Math.max(1, window.devicePixelRatio || 1);
    planContext.setTransform(ratio, 0, 0, ratio, 0, 0);
    planContext.clearRect(0, 0, state.view.width, state.view.height);
    drawGrid(planContext);

    const topLeft = worldToScreen({ x: 0, y: 0 });
    const bottomRight = worldToScreen({ x: WORLD_SIZE, y: WORLD_SIZE });
    planContext.save();
    planContext.beginPath();
    planContext.rect(topLeft.x, topLeft.y, bottomRight.x - topLeft.x, bottomRight.y - topLeft.y);
    planContext.clip();
    drawFloor(planContext);
    state.boundaries.forEach((boundary) => drawBoundary(planContext, boundary));
    state.exhibits.forEach((exhibit) => drawExhibit(planContext, exhibit));
    if (state.drawing && state.drawing.exhibitPreview) {
      drawExhibit(planContext, state.drawing.exhibitPreview, true);
    } else if (state.drawing && state.drawing.points && state.drawing.points.length > 1) {
      drawBoundary(planContext, { id: "preview", kind: state.wallKind, points: state.drawing.points }, true);
    }
    drawPlayerStart(planContext);
    planContext.restore();
  }

  function distanceToSegment(point, start, end) {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    if (!lengthSquared) return Math.hypot(point.x - start.x, point.y - start.y);
    const t = clamp(((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared, 0, 1);
    return Math.hypot(point.x - (start.x + t * dx), point.y - (start.y + t * dy));
  }

  function hitBoundary(point) {
    const threshold = Math.max(0.16, 7 / state.view.scale);
    for (let i = state.boundaries.length - 1; i >= 0; i--) {
      const boundary = state.boundaries[i];
      for (let p = 1; p < boundary.points.length; p++) {
        if (distanceToSegment(point, boundary.points[p - 1], boundary.points[p]) <= threshold) return boundary;
      }
    }
    return null;
  }

  function isPlayerStartValid() {
    if (!state.playerStart || !isInsideWorld(state.playerStart)) return false;
    const cell = pointToCell(state.playerStart);
    if (!state.floorMask[cell.y * GRID_SIZE + cell.x]) return false;
    for (const boundary of state.boundaries) {
      if (boundary.kind !== "solid") continue;
      const minimumWallDistance = PLAYER_RADIUS + wallThicknessOf(boundary) / 2;
      for (let index = 1; index < boundary.points.length; index++) {
        if (distanceToSegment(state.playerStart, boundary.points[index - 1], boundary.points[index]) < minimumWallDistance) return false;
      }
    }
    for (const exhibit of state.exhibits) {
      if (exhibit.type === "model" && exhibit.collision && pointInPolygon(state.playerStart, modelCorners(exhibit))) return false;
    }
    return true;
  }

  function requirePlayerStart() {
    if (!state.playerStart) {
      showToast("開始位置を設定してください", true);
      return false;
    }
    if (!isPlayerStartValid()) {
      showToast("開始位置を床の上に設定してください", true);
      return false;
    }
    return true;
  }

  function validateExhibits() {
    for (const exhibit of state.exhibits) {
      if (exhibit.type === "model") {
        const cell = pointToCell({ x: exhibit.x, y: exhibit.y });
        if (!state.floorMask[cell.y * GRID_SIZE + cell.x]) {
          showToast(`${exhibit.name || "3Dオブジェクト"}を床の上に配置してください`, true);
          return false;
        }
      } else if (isFloorItem(exhibit)) {
        continue;
      } else if (!mediaPlacement(exhibit)) {
        showToast(`${exhibit.name || "壁掛け作品"}を壁に配置し直してください`, true);
        return false;
      }
    }
    return true;
  }

  function simplifyPoints(points) {
    if (points.length <= 2) return points;
    const result = [points[0]];
    for (let i = 1; i < points.length - 1; i++) {
      const previous = result[result.length - 1];
      const current = points[i];
      const next = points[i + 1];
      const cross = (current.x - previous.x) * (next.y - current.y) - (current.y - previous.y) * (next.x - current.x);
      if (Math.abs(cross) > 0.00001) result.push(current);
    }
    result.push(points[points.length - 1]);
    return result;
  }

  function pointToCell(point) {
    return {
      x: clamp(Math.floor(point.x / CELL_SIZE), 0, GRID_SIZE - 1),
      y: clamp(Math.floor(point.y / CELL_SIZE), 0, GRID_SIZE - 1),
    };
  }

  function markRasterLine(mask, startPoint, endPoint) {
    const start = pointToCell(startPoint);
    const end = pointToCell(endPoint);
    let x = start.x;
    let y = start.y;
    const dx = Math.abs(end.x - start.x);
    const sx = start.x < end.x ? 1 : -1;
    const dy = -Math.abs(end.y - start.y);
    const sy = start.y < end.y ? 1 : -1;
    let error = dx + dy;

    while (true) {
      mask[y * GRID_SIZE + x] = 1;
      if (x === end.x && y === end.y) break;
      const doubled = 2 * error;
      if (doubled >= dy) {
        error += dy;
        x += sx;
      }
      if (doubled <= dx) {
        error += dx;
        y += sy;
      }
    }
  }

  function boundaryMask() {
    const mask = new Uint8Array(GRID_SIZE * GRID_SIZE);
    for (const boundary of state.boundaries) {
      for (let i = 1; i < boundary.points.length; i++) {
        markRasterLine(mask, boundary.points[i - 1], boundary.points[i]);
      }
    }
    return mask;
  }

  function floodRegion(startCell, allowedMask, targetValue = 0) {
    const startIndex = startCell.y * GRID_SIZE + startCell.x;
    if (allowedMask[startIndex] !== targetValue) return { cells: [], touchesEdge: false };
    const visited = new Uint8Array(GRID_SIZE * GRID_SIZE);
    const queueX = new Int16Array(GRID_SIZE * GRID_SIZE);
    const queueY = new Int16Array(GRID_SIZE * GRID_SIZE);
    let read = 0;
    let write = 1;
    let touchesEdge = false;
    const cells = [];
    queueX[0] = startCell.x;
    queueY[0] = startCell.y;
    visited[startIndex] = 1;

    while (read < write) {
      const x = queueX[read];
      const y = queueY[read];
      read++;
      cells.push(y * GRID_SIZE + x);
      if (x === 0 || y === 0 || x === GRID_SIZE - 1 || y === GRID_SIZE - 1) touchesEdge = true;

      const neighbors = [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]];
      for (const [nextX, nextY] of neighbors) {
        if (nextX < 0 || nextY < 0 || nextX >= GRID_SIZE || nextY >= GRID_SIZE) continue;
        const nextIndex = nextY * GRID_SIZE + nextX;
        if (!visited[nextIndex] && allowedMask[nextIndex] === targetValue) {
          visited[nextIndex] = 1;
          queueX[write] = nextX;
          queueY[write] = nextY;
          write++;
        }
      }
    }
    return { cells, touchesEdge };
  }

  function fillFloorAt(point) {
    const cell = pointToCell(point);
    const blocked = boundaryMask();
    const index = cell.y * GRID_SIZE + cell.x;
    if (blocked[index]) {
      showToast("壁の上は塗りつぶせません", true);
      return;
    }
    const result = floodRegion(cell, blocked, 0);
    if (result.touchesEdge) {
      showToast("領域が閉じていません", true);
      return;
    }
    const hasNewCell = result.cells.some((cellIndex) => !state.floorMask[cellIndex]);
    if (!hasNewCell) {
      showToast("この領域はすでに床として定義されています");
      return;
    }
    remember();
    for (const cellIndex of result.cells) state.floorMask[cellIndex] = 1;
    renderPlan();
    updateStatus();
    showToast(`${(result.cells.length * CELL_SIZE * CELL_SIZE).toFixed(2)} m² の床を作成しました`);
  }

  function eraseFloorAt(point) {
    const cell = pointToCell(point);
    const index = cell.y * GRID_SIZE + cell.x;
    if (!state.floorMask[index]) return false;
    const inverse = Uint8Array.from(state.floorMask, (value) => value ? 0 : 1);
    const region = floodRegion(cell, inverse, 0);
    remember();
    for (const cellIndex of region.cells) state.floorMask[cellIndex] = 0;
    renderPlan();
    updateStatus();
    showToast("床領域を消去しました");
    return true;
  }

  function removeExhibit(id) {
    if (!state.exhibits.some((item) => item.id === id)) return false;
    remember();
    state.exhibits = state.exhibits.filter((item) => item.id !== id);
    if (state.selectedExhibitId === id) state.selectedExhibitId = null;
    renderPlan();
    updateStatus();
    showToast("展示物を削除しました");
    return true;
  }

  function removeBoundary(id, confirmAttached = true) {
    const attached = state.exhibits.filter((item) => item.wallId === id);
    if (attached.length && confirmAttached && !window.confirm(`この壁には展示物が ${attached.length} 件あります。壁と一緒に削除しますか？`)) return false;
    remember();
    state.boundaries = state.boundaries.filter((item) => item.id !== id);
    state.exhibits = state.exhibits.filter((item) => item.wallId !== id);
    if (state.selectedId === id) state.selectedId = null;
    if (attached.some((item) => item.id === state.selectedExhibitId)) state.selectedExhibitId = null;
    renderPlan();
    updateStatus();
    showToast(attached.length ? `壁と展示物 ${attached.length} 件を削除しました` : "壁を消去しました");
    return true;
  }

  function pointerDown(event) {
    const screen = eventPosition(event);
    const rawWorld = screenToWorld(screen.x, screen.y);

    if (event.button === 1 || (event.button === 0 && state.spaceHeld)) {
      state.panning = { x: screen.x, y: screen.y, offsetX: state.view.offsetX, offsetY: state.view.offsetY };
      planCanvas.setPointerCapture(event.pointerId);
      planCanvas.style.cursor = "grabbing";
      event.preventDefault();
      return;
    }
    if (event.button !== 0 || !isInsideWorld(rawWorld)) return;

    const point = state.tool === "start" ? snapToCellCenter(rawWorld) : snapPoint(rawWorld);
    if (state.tool === "start") {
      remember();
      state.playerStart = point;
      state.selectedId = null;
      state.selectedExhibitId = null;
      renderPlan();
      updateStatus();
      showToast(isPlayerStartValid() ? "開始位置を設定しました" : "床を作成した場所に開始位置を置いてください", !isPlayerStartValid());
      return;
    }
    if (FLOOR_TYPES.includes(state.tool)) {
      const start = snapToCellCenter(rawWorld);
      state.drawing = {
        tool: state.tool,
        start,
        exhibitPreview: { id: "preview", type: state.tool, x: start.x, y: start.y, width: CELL_SIZE, depth: CELL_SIZE, height: DEFAULT_FLOOR_ITEM_HEIGHT[state.tool], rotation: 0 },
      };
      planCanvas.setPointerCapture(event.pointerId);
      renderPlan();
      return;
    }
    if (["image", "video"].includes(state.tool)) {
      const wall = nearestSolidWall(rawWorld, 0.8, state.tool === "image");
      if (!wall) {
        showToast(state.tool === "image" ? "壁の近くからドラッグしてください" : "通常壁の近くからドラッグしてください", true);
        return;
      }
      state.drawing = {
        tool: state.tool,
        wall,
        startT: wall.t,
        exhibitPreview: {
          id: "preview", type: state.tool, wallId: wall.wallId, segmentIndex: wall.segmentIndex,
          wallT: wall.t, wallSide: wall.side, width: 0.5, height: state.tool === "video" ? 1.125 : 1.2, mountingHeight: 1.5,
        },
      };
      planCanvas.setPointerCapture(event.pointerId);
      renderPlan();
      return;
    }
    if (state.tool === "fill") {
      fillFloorAt(point);
      return;
    }
    if (state.tool === "erase") {
      const exhibit = hitExhibit(rawWorld);
      if (exhibit) {
        removeExhibit(exhibit.id);
        return;
      }
      const boundary = hitBoundary(rawWorld);
      if (boundary) {
        removeBoundary(boundary.id);
      } else {
        eraseFloorAt(point);
      }
      return;
    }
    if (state.tool === "select") {
      const exhibit = hitExhibit(rawWorld);
      if (exhibit) {
        state.selectedExhibitId = exhibit.id;
        state.selectedId = null;
        if (isFloorItem(exhibit)) {
          state.dragging = {
            kind: "exhibit", id: exhibit.id, start: snapToCellCenter(rawWorld),
            original: { x: exhibit.x, y: exhibit.y }, historySaved: false,
          };
          planCanvas.setPointerCapture(event.pointerId);
        }
        renderPlan();
        updateStatus();
        return;
      }
      const boundary = hitBoundary(rawWorld);
      state.selectedId = boundary ? boundary.id : null;
      state.selectedExhibitId = null;
      if (boundary) {
        state.dragging = {
          kind: "boundary",
          id: boundary.id,
          start: point,
          original: boundary.points.map((item) => ({ ...item })),
          historySaved: false,
        };
        planCanvas.setPointerCapture(event.pointerId);
      }
      renderPlan();
      updateStatus();
      return;
    }

    if (["wall-h", "wall-v", "freehand"].includes(state.tool)) {
      state.drawing = { tool: state.tool, points: [point, { ...point }] };
      planCanvas.setPointerCapture(event.pointerId);
      renderPlan();
    }
  }

  function pointerMove(event) {
    const screen = eventPosition(event);
    const rawWorld = screenToWorld(screen.x, screen.y);
    document.getElementById("coordinateStatus").textContent = `X ${rawWorld.x.toFixed(2)} / Y ${rawWorld.y.toFixed(2)} m`;

    if (state.panning) {
      state.view.offsetX = state.panning.offsetX + screen.x - state.panning.x;
      state.view.offsetY = state.panning.offsetY + screen.y - state.panning.y;
      renderPlan();
      return;
    }

    if (state.dragging) {
      const point = snapToCellCenter(rawWorld);
      const dx = Math.round((point.x - state.dragging.start.x) / CELL_SIZE) * CELL_SIZE;
      const dy = Math.round((point.y - state.dragging.start.y) / CELL_SIZE) * CELL_SIZE;
      if (!dx && !dy) return;
      if (!state.dragging.historySaved) {
        remember();
        state.dragging.historySaved = true;
      }
      if (state.dragging.kind === "exhibit") {
        const exhibit = state.exhibits.find((item) => item.id === state.dragging.id);
        if (!exhibit) return;
        const candidate = { x: state.dragging.original.x + dx, y: state.dragging.original.y + dy };
        if (isInsideWorld(candidate)) {
          exhibit.x = candidate.x;
          exhibit.y = candidate.y;
          renderPlan();
          updateExhibitInspector();
        }
      } else {
        const boundary = state.boundaries.find((item) => item.id === state.dragging.id);
        if (!boundary) return;
        const candidate = state.dragging.original.map((item) => ({ x: item.x + dx, y: item.y + dy }));
        if (candidate.every(isInsideWorld)) {
          boundary.points = candidate;
          renderPlan();
        }
      }
      return;
    }

    if (!state.drawing || !isInsideWorld(rawWorld)) return;
    if (FLOOR_TYPES.includes(state.drawing.tool)) {
      const point = snapToCellCenter(rawWorld);
      const start = state.drawing.start;
      const left = Math.min(start.x, point.x);
      const right = Math.max(start.x, point.x);
      const top = Math.min(start.y, point.y);
      const bottom = Math.max(start.y, point.y);
      Object.assign(state.drawing.exhibitPreview, {
        x: (left + right) / 2, y: (top + bottom) / 2,
        width: Math.max(CELL_SIZE, right - left + CELL_SIZE), depth: Math.max(CELL_SIZE, bottom - top + CELL_SIZE),
      });
    } else if (["image", "video"].includes(state.drawing.tool)) {
      const wall = state.drawing.wall;
      const projection = projectToSegment(rawWorld, wall.start, wall.end);
      const length = Math.hypot(wall.end.x - wall.start.x, wall.end.y - wall.start.y);
      const minimumWidth = 0.5;
      const width = Math.min(length, Math.max(minimumWidth, Math.abs(projection.t - state.drawing.startT) * length));
      const half = width / length / 2;
      Object.assign(state.drawing.exhibitPreview, {
        wallT: clamp((state.drawing.startT + projection.t) / 2, half, 1 - half),
        width,
      });
    } else if (state.drawing.tool === "freehand") {
      const first = state.drawing.points[0];
      const point = snapPoint(rawWorld, [first]);
      const last = state.drawing.points[state.drawing.points.length - 2];
      if (Math.hypot(point.x - last.x, point.y - last.y) >= CELL_SIZE * 0.8) {
        state.drawing.points[state.drawing.points.length - 1] = point;
        state.drawing.points.push({ ...point });
      } else {
        state.drawing.points[state.drawing.points.length - 1] = point;
      }
    } else {
      const point = snapPoint(rawWorld);
      const start = state.drawing.points[0];
      state.drawing.points[1] = state.drawing.tool === "wall-h"
        ? { x: point.x, y: start.y }
        : { x: start.x, y: point.y };
    }
    renderPlan();
  }

  function pointerUp(event) {
    if (state.panning) {
      state.panning = null;
      planCanvas.style.cursor = state.tool === "fill" ? "crosshair" : state.tool === "erase" ? "cell" : state.tool === "select" ? "default" : "crosshair";
      return;
    }
    if (state.dragging) {
      if (state.dragging.historySaved) updateStatus();
      state.dragging = null;
      return;
    }
    if (!state.drawing) return;

    if (state.drawing.exhibitPreview) {
      const exhibit = { ...state.drawing.exhibitPreview };
      exhibit.id = `exhibit-${Date.now().toString(36)}-${idCounter++}`;
      exhibit.name = EXHIBIT_NAMES[exhibit.type];
      exhibit.url = "";
      if (exhibit.type === "model") exhibit.collision = true;
      if (exhibit.type === "link") Object.assign(exhibit, { newTab: false, autoJump: true, showArea: true });
      if (exhibit.type === "interaction") Object.assign(exhibit, { script: "", showArea: true });
      if (exhibit.type === "video") Object.assign(exhibit, { autoplay: false, loop: false, volume: DEFAULT_VIDEO_VOLUME, hearingDistance: DEFAULT_HEARING_DISTANCE });
      if (exhibit.type === "image") Object.assign(exhibit, { transparent: false, flat: false });
      if (!isFloorItem(exhibit)) {
        const placement = mediaPlacement(exhibit);
        if (placement) exhibit.wallSide = placement.side;
      }
      remember();
      state.exhibits.push(exhibit);
      state.selectedExhibitId = exhibit.id;
      state.selectedId = null;
      state.drawing = null;
      renderPlan();
      updateStatus();
      showToast(exhibit.type === "interaction" ? `${exhibit.name}を配置しました。JavaScriptを設定してください` : `${exhibit.name}を配置しました。URLを設定してください`);
      return;
    }

    let points = state.drawing.points;
    if (state.drawing.tool === "freehand") {
      if (points.length > 2 && Math.hypot(points.at(-1).x - points[0].x, points.at(-1).y - points[0].y) <= CELL_SIZE * 1.1) {
        points[points.length - 1] = { ...points[0] };
      }
      points = simplifyPoints(points);
    }
    const totalLength = points.slice(1).reduce((sum, point, index) => sum + Math.hypot(point.x - points[index].x, point.y - points[index].y), 0);
    if (totalLength >= CELL_SIZE * 0.8) {
      remember();
      const boundary = {
        id: createId(),
        kind: state.wallKind,
        shape: state.drawing.tool === "freehand" ? "polyline" : "line",
        points: points.map((point) => ({ x: point.x, y: point.y })),
      };
      state.boundaries.push(boundary);
      state.selectedId = boundary.id;
      updateStatus();
    }
    state.drawing = null;
    renderPlan();
  }

  function wheelZoom(event) {
    event.preventDefault();
    const screen = eventPosition(event);
    const before = screenToWorld(screen.x, screen.y);
    const factor = Math.exp(-event.deltaY * 0.0012);
    state.view.scale = clamp(state.view.scale * factor, state.view.baseScale * 0.45, state.view.baseScale * 6);
    state.view.offsetX = screen.x - before.x * state.view.scale;
    state.view.offsetY = screen.y - before.y * state.view.scale;
    updateStatus();
    renderPlan();
  }

  function exportFloorMask() {
    const mask = Uint8Array.from(state.floorMask);
    const blocked = boundaryMask();
    for (let y = 0; y < GRID_SIZE; y++) {
      for (let x = 0; x < GRID_SIZE; x++) {
        const index = y * GRID_SIZE + x;
        if (!blocked[index]) continue;
        let adjacentFloor = false;
        for (let oy = -1; oy <= 1 && !adjacentFloor; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            const nx = x + ox;
            const ny = y + oy;
            if (nx >= 0 && ny >= 0 && nx < GRID_SIZE && ny < GRID_SIZE && state.floorMask[ny * GRID_SIZE + nx]) {
              adjacentFloor = true;
              break;
            }
          }
        }
        if (adjacentFloor) mask[index] = 1;
      }
    }
    return mask;
  }

  function greedyRectangles(mask) {
    const used = new Uint8Array(mask.length);
    const rectangles = [];
    for (let y = 0; y < GRID_SIZE; y++) {
      for (let x = 0; x < GRID_SIZE; x++) {
        const startIndex = y * GRID_SIZE + x;
        if (!mask[startIndex] || used[startIndex]) continue;
        let width = 1;
        while (x + width < GRID_SIZE && mask[y * GRID_SIZE + x + width] && !used[y * GRID_SIZE + x + width]) width++;
        let height = 1;
        outer: while (y + height < GRID_SIZE) {
          for (let scanX = 0; scanX < width; scanX++) {
            const index = (y + height) * GRID_SIZE + x + scanX;
            if (!mask[index] || used[index]) break outer;
          }
          height++;
        }
        for (let markY = 0; markY < height; markY++) {
          for (let markX = 0; markX < width; markX++) used[(y + markY) * GRID_SIZE + x + markX] = 1;
        }
        rectangles.push({
          x: x * CELL_SIZE,
          z: y * CELL_SIZE,
          width: width * CELL_SIZE,
          depth: height * CELL_SIZE,
        });
      }
    }
    return rectangles;
  }

  function solidWallSegments() {
    const segments = [];
    for (const boundary of state.boundaries) {
      if (boundary.kind !== "solid") continue;
      for (let i = 1; i < boundary.points.length; i++) {
        const start = boundary.points[i - 1];
        const end = boundary.points[i];
        if (Math.hypot(end.x - start.x, end.y - start.y) < 0.001) continue;
        segments.push({
          start: { x: start.x - WORLD_SIZE / 2, z: start.y - WORLD_SIZE / 2 },
          end: { x: end.x - WORLD_SIZE / 2, z: end.y - WORLD_SIZE / 2 },
          height: wallHeightOf(boundary),
          thickness: wallThicknessOf(boundary),
        });
      }
    }
    return segments;
  }

  function modelCollisionSegments(exhibit) {
    if (!exhibit.collision) return [];
    const corners = modelCorners(exhibit);
    const segments = [];
    for (let index = 0; index < corners.length; index++) {
      const start = corners[index];
      const end = corners[(index + 1) % corners.length];
      const midpoint = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
      const edgeLength = Math.hypot(end.x - start.x, end.y - start.y);
      const nearbyWall = nearestSolidWall(midpoint, maxSolidWallThickness() / 2 + 0.245);
      let facesWall = false;
      if (nearbyWall && edgeLength > 0.001) {
        const wallLength = Math.hypot(nearbyWall.end.x - nearbyWall.start.x, nearbyWall.end.y - nearbyWall.start.y);
        const dot = Math.abs(((end.x - start.x) * (nearbyWall.end.x - nearbyWall.start.x) + (end.y - start.y) * (nearbyWall.end.y - nearbyWall.start.y)) / (edgeLength * wallLength));
        facesWall = dot > 0.96;
      }
      if (!facesWall) {
        segments.push({
          start: { x: start.x - WORLD_SIZE / 2, z: start.y - WORLD_SIZE / 2 },
          end: { x: end.x - WORLD_SIZE / 2, z: end.y - WORLD_SIZE / 2 },
          height: exhibit.height,
        });
      }
    }
    return segments;
  }

  function exportedExhibits() {
    const output = [];
    for (const exhibit of state.exhibits) {
      if (exhibit.type === "model") {
        output.push({
          id: exhibit.id, type: exhibit.type, name: exhibit.name, url: exhibit.url,
          x: exhibit.x - WORLD_SIZE / 2, z: exhibit.y - WORLD_SIZE / 2,
          width: exhibit.width, depth: exhibit.depth, height: exhibit.height,
          rotation: exhibit.rotation || 0, collision: Boolean(exhibit.collision),
          collisionSegments: modelCollisionSegments(exhibit),
        });
        continue;
      }
      if (exhibit.type === "link" || exhibit.type === "interaction") {
        output.push({
          id: exhibit.id, type: exhibit.type, name: exhibit.name,
          x: exhibit.x - WORLD_SIZE / 2, z: exhibit.y - WORLD_SIZE / 2,
          width: exhibit.width, depth: exhibit.depth, height: exhibit.height, showArea: exhibit.showArea !== false,
          ...(exhibit.type === "link"
            ? { url: safeLinkUrl(exhibit.url), newTab: Boolean(exhibit.newTab), autoJump: exhibit.autoJump !== false }
            : { script: String(exhibit.script || "") }),
        });
        continue;
      }
      const placement = mediaPlacement(exhibit);
      if (!placement) continue;
      // Keep the work inside its wall even if the wall was made lower after placing it.
      const height = Math.min(exhibit.height, placement.wallHeight);
      output.push({
        id: exhibit.id, type: exhibit.type, name: exhibit.name, url: exhibit.url,
        x: placement.center.x - WORLD_SIZE / 2 + placement.normal.x * (placement.thickness / 2 + 0.025),
        z: placement.center.y - WORLD_SIZE / 2 + placement.normal.y * (placement.thickness / 2 + 0.025),
        directionX: placement.direction.x, directionZ: placement.direction.y,
        side: placement.side, width: Math.min(exhibit.width, placement.length), height,
        mountingHeight: clamp(exhibit.mountingHeight, height / 2, placement.wallHeight - height / 2), autoplay: Boolean(exhibit.autoplay),
        ...(exhibit.type === "video" ? videoPlaybackFields(exhibit) : {}),
        ...(exhibit.type === "image" ? { angle: imageAngle(exhibit), transparent: Boolean(exhibit.transparent), flat: Boolean(exhibit.flat) } : {}),
      });
    }
    return output;
  }

  function roomData() {
    return {
      walls: solidWallSegments(),
      floors: greedyRectangles(exportFloorMask()).map((rectangle) => ({
        x: rectangle.x - WORLD_SIZE / 2,
        z: rectangle.z - WORLD_SIZE / 2,
        width: rectangle.width,
        depth: rectangle.depth,
      })),
      wallHeight: state.wallHeight,
      wallThickness: state.wallThickness,
      walkSpeed: state.walkSpeed,
      floorThickness: FLOOR_THICKNESS,
      exhibits: exportedExhibits(),
    };
  }

  function findCameraStart() {
    if (!state.playerStart) return { x: 0, z: 0 };
    return {
      x: state.playerStart.x - WORLD_SIZE / 2,
      z: state.playerStart.y - WORLD_SIZE / 2,
    };
  }

  function buildBabylonScene(engine, canvas, data, cameraStart, hooks = {}) {
    const scene = new BABYLON.Scene(engine);
    // HtmlMesh shows iframes through transparent canvas pixels. With premultiplied alpha,
    // a non-black clear color at alpha 0 is composited additively and washes them out,
    // so clear to fully transparent black; the sky color comes from the CSS behind the canvas.
    scene.clearColor = new BABYLON.Color4(0, 0, 0, 0);
    scene.collisionsEnabled = true;
    scene.gravity = new BABYLON.Vector3(0, -0.18, 0);
    const interactions = [];

    const camera = new BABYLON.UniversalCamera("visitor", new BABYLON.Vector3(cameraStart.x, 1.7, cameraStart.z), scene);
    camera.attachControl(canvas, true);
    camera.minZ = 0.05;
    camera.inertia = 0.2;
    // Babylon adds speed * sqrt(10) / fps to the move each frame and keeps "inertia" of it
    // per frame, so the steady walking pace is speed * sqrt(10) / (1 - inertia) m/s at any
    // frame rate. Solve that for the walk speed set in the space settings (m/s).
    camera.speed = (data.walkSpeed || 1.3) * (1 - camera.inertia) / Math.sqrt(10);
    camera.angularSensibility = 3200;
    camera.checkCollisions = true;
    camera.applyGravity = true;
    camera.ellipsoid = new BABYLON.Vector3(0.35, 0.9, 0.35);
    camera.ellipsoidOffset = new BABYLON.Vector3(0, -0.8, 0);
    camera.keysUp.push(87);
    camera.keysDown.push(83);
    camera.keysLeft.push(65);
    camera.keysRight.push(68);

    const ambient = new BABYLON.HemisphericLight("ambient", new BABYLON.Vector3(0, 1, 0), scene);
    ambient.intensity = 0.75;
    ambient.groundColor = new BABYLON.Color3(0.25, 0.25, 0.25);
    const sun = new BABYLON.DirectionalLight("sun", new BABYLON.Vector3(-0.4, -1, 0.3), scene);
    sun.position = new BABYLON.Vector3(4, 10, -4);
    sun.intensity = 0.55;

    const material = (name, color) => {
      const value = new BABYLON.StandardMaterial(name, scene);
      value.diffuseColor = BABYLON.Color3.FromHexString(color);
      value.specularColor = new BABYLON.Color3(0.06, 0.06, 0.06);
      return value;
    };
    const wallMaterial = material("wallMaterial", "#76503b");
    const floorMaterial = material("floorMaterial", "#808487");
    const frameMaterial = material("frameMaterial", "#2f2924");
    const placeholderMaterial = material("placeholderMaterial", "#6f58a8");

    data.floors.forEach((floor, index) => {
      const mesh = BABYLON.MeshBuilder.CreateBox(`floor-${index}`, { width: floor.width, height: data.floorThickness, depth: floor.depth }, scene);
      mesh.position.set(floor.x + floor.width / 2, -data.floorThickness / 2, floor.z + floor.depth / 2);
      mesh.material = floorMaterial;
      mesh.checkCollisions = true;
    });

    data.walls.forEach((wall, index) => {
      const dx = wall.end.x - wall.start.x;
      const dz = wall.end.z - wall.start.z;
      const length = Math.hypot(dx, dz);
      const height = wall.height || data.wallHeight;
      const thickness = wall.thickness || data.wallThickness;
      const mesh = BABYLON.MeshBuilder.CreateBox(`wall-${index}`, { width: length + thickness, height, depth: thickness }, scene);
      mesh.position.set((wall.start.x + wall.end.x) / 2, height / 2, (wall.start.z + wall.end.z) / 2);
      mesh.rotation.y = -Math.atan2(dz, dx);
      mesh.material = wallMaterial;
      mesh.checkCollisions = true;
    });

    function videoSource(url) {
      const value = String(url || "").trim();
      let match = value.match(/(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/i);
      if (match) return { kind: "youtube", id: match[1] };
      match = value.match(/nicovideo\.jp\/watch\/([\w-]+)/i) || value.match(/embed\.nicovideo\.jp\/watch\/([\w-]+)/i);
      if (match) return { kind: "niconico", id: match[1] };
      return { kind: "direct", url: value };
    }

    function orientWallItem(node, exhibit) {
      const angle = Math.atan2(exhibit.directionZ, exhibit.directionX);
      node.position.set(exhibit.x, exhibit.mountingHeight, exhibit.z);
      node.rotation.y = -angle + (exhibit.side < 0 ? Math.PI : 0);
    }

    function createFrame(exhibit, depth = 0.045) {
      const frame = BABYLON.MeshBuilder.CreateBox(`frame-${exhibit.id}`, { width: exhibit.width + 0.09, height: exhibit.height + 0.09, depth }, scene);
      orientWallItem(frame, exhibit);
      // Push the frame toward the wall so it sits behind the media plane (with a small gap
      // to avoid z-fighting); otherwise its front face covers the image / video.
      const angle = Math.atan2(exhibit.directionZ, exhibit.directionX);
      const offset = depth / 2 + 0.005;
      frame.position.x += Math.sin(angle) * offset * exhibit.side;
      frame.position.z -= Math.cos(angle) * offset * exhibit.side;
      frame.material = frameMaterial;
      return frame;
    }

    function createPlane(exhibit, exhibitMaterial) {
      const plane = BABYLON.MeshBuilder.CreatePlane(`media-${exhibit.id}`, { width: exhibit.width, height: exhibit.height, sideOrientation: BABYLON.Mesh.DOUBLESIDE }, scene);
      orientWallItem(plane, exhibit);
      plane.material = exhibitMaterial;
      return plane;
    }

    function createFallback(exhibit, message) {
      if (exhibit.type === "model") {
        const box = BABYLON.MeshBuilder.CreateBox(`fallback-${exhibit.id}`, { width: exhibit.width, height: exhibit.height, depth: exhibit.depth }, scene);
        box.position.set(exhibit.x, exhibit.height / 2, exhibit.z);
        box.rotation.y = -(exhibit.rotation || 0) * Math.PI / 180;
        box.material = placeholderMaterial;
      } else {
        const fallbackMaterial = material(`fallback-material-${exhibit.id}`, exhibit.type === "video" ? "#6d3038" : "#275b68");
        fallbackMaterial.emissiveColor = fallbackMaterial.diffuseColor.scale(0.35);
        if (!(exhibit.type === "image" && exhibit.flat)) createFrame(exhibit);
        createPlane(exhibit, fallbackMaterial);
      }
      if (hooks.onLoadError) hooks.onLoadError(exhibit, message);
    }

    function createCollision(segment, index, exhibitId) {
      const dx = segment.end.x - segment.start.x;
      const dz = segment.end.z - segment.start.z;
      const length = Math.hypot(dx, dz);
      const height = Math.max(0.5, segment.height || 1.5);
      const collider = BABYLON.MeshBuilder.CreateBox(`collider-${exhibitId}-${index}`, { width: length, height, depth: 0.1 }, scene);
      collider.position.set((segment.start.x + segment.end.x) / 2, height / 2, (segment.start.z + segment.end.z) / 2);
      collider.rotation.y = -Math.atan2(dz, dx);
      collider.visibility = 0;
      collider.isPickable = false;
      collider.checkCollisions = true;
    }

    async function loadModel(exhibit) {
      if (!exhibit.url) {
        createFallback(exhibit, "URLが未設定です");
        return;
      }
      try {
        const slash = exhibit.url.lastIndexOf("/");
        const rootUrl = slash >= 0 ? exhibit.url.slice(0, slash + 1) : "";
        const fileName = slash >= 0 ? exhibit.url.slice(slash + 1) : exhibit.url;
        const result = await BABYLON.SceneLoader.ImportMeshAsync(null, rootUrl, fileName, scene);
        const visibleMeshes = result.meshes.filter((mesh) => mesh.getBoundingInfo && mesh.getTotalVertices && mesh.getTotalVertices() > 0);
        if (!visibleMeshes.length) throw new Error("表示可能なメッシュがありません");
        const wrapper = new BABYLON.TransformNode(`model-${exhibit.id}`, scene);
        const inner = new BABYLON.TransformNode(`model-inner-${exhibit.id}`, scene);
        inner.parent = wrapper;
        result.meshes.filter((mesh) => !mesh.parent).forEach((mesh) => { mesh.parent = inner; });
        visibleMeshes.forEach((mesh) => mesh.computeWorldMatrix(true));
        let minimum = new BABYLON.Vector3(Infinity, Infinity, Infinity);
        let maximum = new BABYLON.Vector3(-Infinity, -Infinity, -Infinity);
        for (const mesh of visibleMeshes) {
          const box = mesh.getBoundingInfo().boundingBox;
          minimum = BABYLON.Vector3.Minimize(minimum, box.minimumWorld);
          maximum = BABYLON.Vector3.Maximize(maximum, box.maximumWorld);
        }
        const size = maximum.subtract(minimum);
        const scale = Math.min(exhibit.width / Math.max(size.x, 0.001), exhibit.height / Math.max(size.y, 0.001), exhibit.depth / Math.max(size.z, 0.001));
        inner.position.set(-(minimum.x + maximum.x) / 2, -minimum.y, -(minimum.z + maximum.z) / 2);
        wrapper.scaling.setAll(scale);
        wrapper.rotation.y = -(exhibit.rotation || 0) * Math.PI / 180;
        wrapper.position.set(exhibit.x, 0, exhibit.z);
        result.animationGroups.forEach((group) => group.start(true));
      } catch (error) {
        createFallback(exhibit, error && error.message ? error.message : "モデルを読み込めません");
      }
    }

    // ---- Video playback and distance-based volume ------------------------------------
    // Nothing plays until startPlayback(soundOn) is called from the start screen, so the
    // visitor's click is the user gesture browsers require before playing with sound.
    // Every frame each video's level = its volume setting x distanceGain (0 when sound is off).
    const mediaPlayers = [];
    const audioState = { started: false, soundOn: false };
    const notice = (text) => { if (hooks.onNotice) hooks.onNotice(text); };

    // Within 80% of the hearing distance: full volume; 90%: 50%; 100%: 10%;
    // linear in between, silent beyond the hearing distance.
    function distanceGain(distance, hearingDistance) {
      const ratio = distance / Math.max(hearingDistance, 0.001);
      if (ratio <= 0.8) return 1;
      if (ratio <= 0.9) return 1 - (ratio - 0.8) / 0.1 * 0.5;
      if (ratio <= 1) return 0.5 - (ratio - 0.9) / 0.1 * 0.4;
      return 0;
    }

    function updateAudio(force) {
      if (!audioState.started) return;
      const position = camera.position;
      for (const player of mediaPlayers) {
        const gain = audioState.soundOn ? player.volume * distanceGain(Math.hypot(position.x - player.x, position.z - player.z), player.hearingDistance) : 0;
        const level = Math.round(gain * 100) / 100;
        // Players are only told about changes of 1% or more.
        if (!force && level === player.level) continue;
        player.level = level;
        player.setLevel(level);
      }
    }
    scene.onBeforeRenderObservable.add(() => updateAudio(false));

    function startPlayback(soundOn) {
      if (audioState.started) return;
      audioState.started = true;
      audioState.soundOn = Boolean(soundOn);
      updateAudio(true);
      for (const player of mediaPlayers) if (player.autoplay) player.play();
    }

    function registerPlayer(exhibit, controls) {
      const volume = Number(exhibit.volume);
      const hearingDistance = Number(exhibit.hearingDistance);
      mediaPlayers.push({
        x: exhibit.x,
        z: exhibit.z,
        autoplay: Boolean(exhibit.autoplay),
        volume: Number.isFinite(volume) ? Math.min(Math.max(volume, 0), 1) : 1,
        hearingDistance: Number.isFinite(hearingDistance) && hearingDistance > 0 ? hearingDistance : 6,
        level: -1,
        setLevel: controls.setLevel,
        play: controls.play,
      });
    }

    function listenForMessages(handler) {
      window.addEventListener("message", handler);
      scene.onDisposeObservable.add(() => window.removeEventListener("message", handler));
    }

    const soundRefused = (exhibit) => notice(`${exhibit.name || "動画"}は音ありで再生できないため、ミュートで再生します`);

    // YouTube: controlled through the embed's postMessage API (enablejsapi=1). The player
    // starts muted; levels and play requests made before it is ready are applied on ready.
    const YOUTUBE_ORIGIN = "https://www.youtube.com";
    function youtubeControls(iframe, exhibit) {
      let ready = false;
      let playRequested = false;
      let currentLevel = -1;
      let playerState = -1;
      let handshakeTimer = 0;
      const post = (message) => { if (iframe.contentWindow) iframe.contentWindow.postMessage(JSON.stringify(message), YOUTUBE_ORIGIN); };
      const command = (func, args = []) => post({ event: "command", func, args });
      const applyLevel = () => {
        if (currentLevel <= 0) {
          command("mute");
        } else {
          command("unMute");
          command("setVolume", [Math.round(currentLevel * 100)]);
        }
      };
      const play = () => {
        command("playVideo");
        // If the browser refused to start with sound, fall back to muted playback.
        setTimeout(() => {
          if (scene.isDisposed || currentLevel <= 0 || playerState === 1 || playerState === 3) return;
          command("mute");
          command("playVideo");
          soundRefused(exhibit);
        }, 3000);
      };
      listenForMessages((event) => {
        if (event.origin !== YOUTUBE_ORIGIN || event.source !== iframe.contentWindow) return;
        let message = event.data;
        if (typeof message === "string") {
          try { message = JSON.parse(message); } catch { return; }
        }
        if (!message || typeof message !== "object") return;
        if (message.info && typeof message.info.playerState === "number") playerState = message.info.playerState;
        if (message.event === "onStateChange" && typeof message.info === "number") playerState = message.info;
        if (!ready && (message.event === "onReady" || message.event === "initialDelivery")) {
          ready = true;
          clearInterval(handshakeTimer);
          if (currentLevel >= 0) applyLevel();
          if (playRequested) play();
        }
      });
      // Ask the player to report its state; repeat until it answers (it may still be loading).
      iframe.addEventListener("load", () => {
        let tries = 0;
        clearInterval(handshakeTimer);
        handshakeTimer = setInterval(() => {
          if (ready || ++tries > 60) { clearInterval(handshakeTimer); return; }
          post({ event: "listening", id: `museum-${exhibit.id}`, channel: "widget" });
        }, 250);
      });
      scene.onDisposeObservable.add(() => clearInterval(handshakeTimer));
      return {
        setLevel(level) {
          currentLevel = level;
          if (ready) applyLevel();
        },
        play() {
          playRequested = true;
          if (ready) play();
        },
      };
    }

    // niconico: the embed ignores ?autoplay=1, but with ?jsapi=1&playerId=... it accepts
    // postMessage commands once it has reported "loadComplete".
    const NICO_ORIGIN = "https://embed.nicovideo.jp";
    const NICO_PLAYER = 0;
    const NICO_CONTROLLER = 1;
    const NICO_STATUS_ENDED = 4;
    function niconicoControls(iframe, exhibit, playerId) {
      let ready = false;
      let playRequested = false;
      let currentLevel = -1;
      const send = (eventName, data) => {
        if (iframe.contentWindow) iframe.contentWindow.postMessage({ sourceConnectorType: NICO_CONTROLLER, playerId, eventName, data }, NICO_ORIGIN);
      };
      const applyLevel = () => {
        send("mute", { mute: currentLevel <= 0 });
        if (currentLevel > 0) send("volumeChange", { volume: currentLevel });
      };
      listenForMessages((event) => {
        const message = event.data;
        if (event.origin !== NICO_ORIGIN || !message || message.sourceConnectorType !== NICO_PLAYER || message.playerId !== playerId) return;
        if (message.eventName === "loadComplete" && !ready) {
          ready = true;
          if (currentLevel >= 0) applyLevel();
          if (playRequested) send("play");
        } else if (message.eventName === "playerStatusChange" && message.data && message.data.playerStatus === NICO_STATUS_ENDED && exhibit.loop) {
          // "play" while ended restarts from the beginning.
          send("play");
        } else if (message.eventName === "player-error:video:play" && currentLevel > 0) {
          // Playback with sound was refused: retry muted.
          send("mute", { mute: true });
          send("play");
          soundRefused(exhibit);
        }
      });
      return {
        setLevel(level) {
          currentLevel = level;
          if (ready) applyLevel();
        },
        play() {
          playRequested = true;
          if (ready) send("play");
        },
      };
    }

    let htmlRenderer = null;
    function createIframeVideo(exhibit, source) {
      if (typeof ADDONS === "undefined" || !ADDONS.HtmlMesh) {
        createFallback(exhibit, "HtmlMeshを読み込めません");
        return;
      }
      if (!htmlRenderer) htmlRenderer = new ADDONS.HtmlMeshRenderer(scene, hooks.htmlContainerId ? { parentContainerId: hooks.htmlContainerId } : {});
      const htmlMesh = new ADDONS.HtmlMesh(scene, `html-${exhibit.id}`, { captureOnPointerEnter: false });
      const iframe = document.createElement("iframe");
      const id = encodeURIComponent(source.id);
      let controls;
      if (source.kind === "youtube") {
        const origin = /^https?:/.test(location.origin) ? `&origin=${encodeURIComponent(location.origin)}` : "";
        const loop = exhibit.loop ? `&loop=1&playlist=${id}` : "";
        iframe.src = `https://www.youtube.com/embed/${id}?enablejsapi=1&playsinline=1&autoplay=0&mute=1&rel=0${loop}${origin}`;
        controls = youtubeControls(iframe, exhibit);
      } else {
        const playerId = `museum-${exhibit.id}`;
        iframe.src = `https://embed.nicovideo.jp/watch/${id}?jsapi=1&playerId=${encodeURIComponent(playerId)}`;
        controls = niconicoControls(iframe, exhibit, playerId);
      }
      registerPlayer(exhibit, controls);
      iframe.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";
      iframe.referrerPolicy = "strict-origin-when-cross-origin";
      iframe.setAttribute("allowfullscreen", "");
      iframe.style.background = "#111";
      htmlMesh.setContent(iframe, exhibit.width, exhibit.height);
      orientWallItem(htmlMesh, exhibit);
      // The HTML element uses backface-visibility: hidden, so it must face the room
      // (opposite of the default plane orientation used by orientWallItem).
      htmlMesh.rotation.y += Math.PI;
      createFrame(exhibit, 0.06);
      // Stop the embedded player (and its sound) when the scene is thrown away.
      scene.onDisposeObservable.add(() => {
        iframe.src = "about:blank";
        iframe.remove();
      });
      if (!exhibit.autoplay) interactions.push({ type: "iframe", mesh: htmlMesh, iframe, x: exhibit.x, z: exhibit.z, label: exhibit.name || "動画" });
    }

    function createDirectVideo(exhibit) {
      if (!exhibit.url) {
        createFallback(exhibit, "URLが未設定です");
        return;
      }
      createFrame(exhibit);
      const video = document.createElement("video");
      video.src = exhibit.url;
      video.crossOrigin = "anonymous";
      video.playsInline = true;
      video.loop = Boolean(exhibit.loop);
      video.preload = exhibit.autoplay ? "auto" : "metadata";
      video.muted = true;
      video.autoplay = false;
      const texture = new BABYLON.VideoTexture(`video-${exhibit.id}`, video, scene, true, true, BABYLON.Texture.TRILINEAR_SAMPLINGMODE, { autoPlay: false, loop: Boolean(exhibit.loop), autoUpdateTexture: true, muted: true });
      const videoMaterial = new BABYLON.StandardMaterial(`video-material-${exhibit.id}`, scene);
      videoMaterial.diffuseTexture = texture;
      videoMaterial.emissiveTexture = texture;
      videoMaterial.roughness = 1;
      createPlane(exhibit, videoMaterial);
      registerPlayer(exhibit, {
        setLevel(level) {
          video.volume = Math.min(Math.max(level, 0), 1);
          video.muted = level <= 0;
        },
        play() {
          video.play().catch(() => {
            if (video.muted) return;
            video.muted = true;
            video.play().catch(() => {});
            soundRefused(exhibit);
          });
        },
      });
      scene.onDisposeObservable.add(() => {
        video.pause();
        video.removeAttribute("src");
        video.load();
      });
      if (!exhibit.autoplay) interactions.push({ type: "direct", video, x: exhibit.x, z: exhibit.z, label: exhibit.name || "動画" });
    }

    // Guess an image MIME type from the URL so ImageDecoder can parse animated frames.
    function imageMimeFromUrl(url) {
      const clean = String(url).toLowerCase().split("?")[0].split("#")[0];
      if (clean.endsWith(".gif")) return "image/gif";
      if (clean.endsWith(".png")) return "image/png";
      if (clean.endsWith(".webp")) return "image/webp";
      if (clean.endsWith(".jpg") || clean.endsWith(".jpeg")) return "image/jpeg";
      return "";
    }

    // Still image: upload once as a normal texture (the single / first frame).
    function applyStillImageTexture(exhibit, imageMaterial) {
      const texture = new BABYLON.Texture(exhibit.url, scene, true, false, BABYLON.Texture.TRILINEAR_SAMPLINGMODE, null, () => {
        if (hooks.onLoadError) hooks.onLoadError(exhibit, "画像を読み込めません");
      });
      texture.hasAlpha = Boolean(exhibit.transparent);
      imageMaterial.diffuseTexture = texture;
      imageMaterial.emissiveTexture = texture;
    }

    // Detect an animated image (GIF / APNG / animated WebP) and, when found, play it by
    // redrawing each decoded frame into a DynamicTexture. Anything else — a still image, a
    // browser without ImageDecoder, or a fetch blocked by CORS — falls back to a still texture.
    async function applyImageTexture(exhibit, imageMaterial) {
      if (typeof ImageDecoder === "undefined") { applyStillImageTexture(exhibit, imageMaterial); return; }
      let decoder = null;
      try {
        const response = await fetch(exhibit.url);
        if (!response.ok) throw new Error("fetch failed");
        const data = await response.arrayBuffer();
        const type = response.headers.get("content-type") || imageMimeFromUrl(exhibit.url);
        decoder = new ImageDecoder({ data, type });
        await decoder.tracks.ready;
        const track = decoder.tracks.selectedTrack;
        if (!track || !track.animated || track.frameCount < 2) {
          decoder.close();
          applyStillImageTexture(exhibit, imageMaterial);
          return;
        }
        const frames = [];
        for (let index = 0; index < track.frameCount; index++) {
          const decoded = await decoder.decode({ frameIndex: index });
          const bitmap = await createImageBitmap(decoded.image);
          // GIF frame delays of 0 render too fast; browsers clamp to ~100 ms, so match that.
          frames.push({ bitmap, duration: Math.max(20, (decoded.image.duration || 100000) / 1000) });
          decoded.image.close();
        }
        decoder.close();
        decoder = null;
        if (!frames.length) { applyStillImageTexture(exhibit, imageMaterial); return; }
        const width = frames[0].bitmap.width;
        const height = frames[0].bitmap.height;
        const dynamic = new BABYLON.DynamicTexture(`image-anim-${exhibit.id}`, { width, height }, scene, true);
        dynamic.hasAlpha = Boolean(exhibit.transparent);
        const context = dynamic.getContext();
        // A DynamicTexture samples upside down compared with the still BABYLON.Texture path
        // (which both share the same 180° plane roll), so draw each frame vertically flipped
        // to keep animated images oriented exactly like still ones.
        const paint = (i) => {
          context.clearRect(0, 0, width, height);
          context.save();
          context.translate(0, height);
          context.scale(1, -1);
          context.drawImage(frames[i].bitmap, 0, 0, width, height);
          context.restore();
          dynamic.update();
        };
        let index = 0;
        let elapsed = 0;
        paint(0);
        imageMaterial.diffuseTexture = dynamic;
        imageMaterial.emissiveTexture = dynamic;
        const engine = scene.getEngine();
        const observer = scene.onBeforeRenderObservable.add(() => {
          elapsed += engine.getDeltaTime();
          let advanced = false;
          let guard = 0;
          while (elapsed >= frames[index].duration && guard++ <= frames.length) {
            elapsed -= frames[index].duration;
            index = (index + 1) % frames.length;
            advanced = true;
          }
          if (advanced) paint(index);
        });
        dynamic.onDisposeObservable.add(() => {
          scene.onBeforeRenderObservable.remove(observer);
          frames.forEach((frame) => { if (frame.bitmap.close) frame.bitmap.close(); });
        });
      } catch (error) {
        if (decoder) { try { decoder.close(); } catch (ignore) { /* already closed */ } }
        applyStillImageTexture(exhibit, imageMaterial);
      }
    }

    function createImage(exhibit) {
      if (!exhibit.url) {
        createFallback(exhibit, "URLが未設定です");
        return;
      }
      // "厚み無し" (flat): no frame box behind the plane, so the double-sided plane alone
      // is shown and stays visible from both sides (e.g. from behind a transparent wall).
      const frame = exhibit.flat ? null : createFrame(exhibit);
      const imageMaterial = new BABYLON.StandardMaterial(`image-material-${exhibit.id}`, scene);
      imageMaterial.roughness = 1;
      // "透過" (transparent): let the texture's alpha channel punch through.
      if (exhibit.transparent) {
        imageMaterial.useAlphaFromDiffuseTexture = true;
        imageMaterial.transparencyMode = BABYLON.Material.MATERIAL_ALPHABLEND;
      }
      // Still images upload once; animated GIF / APNG / WebP play via a DynamicTexture.
      applyImageTexture(exhibit, imageMaterial);
      const plane = createPlane(exhibit, imageMaterial);
      // Seen from the room, the texture comes out turned 180 degrees, so add half a turn
      // to show it upright at angle 0. The user's angle (degrees, + = clockwise as seen
      // from the room) turns the picture and its frame around the wall normal.
      const angle = Number(exhibit.angle) || 0;
      const roll = Math.PI + angle * Math.PI / 180;
      plane.rotation.z = roll;
      if (frame) frame.rotation.z = roll;
    }

    // Link / interaction objects: a see-through colored box the visitor can walk into
    // (no collision). Links with autoJump fire when the visitor steps inside; the others
    // are used with the E key like videos. What "open" / "run" does is up to the host
    // page (hooks.onLink / hooks.onScript), so the editor preview can just describe it.
    const triggerColors = { link: "#2f7fbf", interaction: "#d39b2a" };
    const autoLinks = [];
    function createTrigger(exhibit) {
      const box = BABYLON.MeshBuilder.CreateBox(`${exhibit.type}-${exhibit.id}`, { width: exhibit.width, height: exhibit.height, depth: exhibit.depth }, scene);
      box.position.set(exhibit.x, exhibit.height / 2, exhibit.z);
      const triggerMaterial = material(`${exhibit.type}-material-${exhibit.id}`, triggerColors[exhibit.type]);
      triggerMaterial.emissiveColor = triggerMaterial.diffuseColor.scale(0.45);
      triggerMaterial.alpha = 0.5;
      box.material = triggerMaterial;
      box.isPickable = false;
      // Hidden areas still work as triggers; only the box is not drawn.
      box.isVisible = exhibit.showArea !== false;
      const rect = { minX: exhibit.x - exhibit.width / 2, maxX: exhibit.x + exhibit.width / 2, minZ: exhibit.z - exhibit.depth / 2, maxZ: exhibit.z + exhibit.depth / 2 };
      const item = {
        type: exhibit.type === "link" ? "link" : "script",
        x: exhibit.x,
        z: exhibit.z,
        rect,
        label: exhibit.name || (exhibit.type === "link" ? "リンク" : "インタラクション"),
        url: exhibit.url || "",
        newTab: Boolean(exhibit.newTab),
        script: exhibit.script || "",
        object: { id: exhibit.id, name: exhibit.name, x: exhibit.x, z: exhibit.z, width: exhibit.width, depth: exhibit.depth, height: exhibit.height, mesh: box },
      };
      if (exhibit.type === "link" && exhibit.autoJump !== false) autoLinks.push({ item, armed: false });
      else interactions.push(item);
    }
    // A link fires once each time the visitor walks in; it is armed only after the visitor
    // has been outside it (so starting inside a link does not jump away immediately).
    scene.onBeforeRenderObservable.add(() => {
      if (!autoLinks.length) return;
      const { x, z } = camera.position;
      for (const link of autoLinks) {
        const { rect } = link.item;
        const inside = x >= rect.minX && x <= rect.maxX && z >= rect.minZ && z <= rect.maxZ;
        if (!inside) {
          link.armed = true;
        } else if (link.armed) {
          link.armed = false;
          if (hooks.onLink) hooks.onLink(link.item);
        }
      }
    });

    for (const exhibit of data.exhibits || []) {
      if (exhibit.type === "link" || exhibit.type === "interaction") {
        createTrigger(exhibit);
      } else if (exhibit.type === "model") {
        (exhibit.collisionSegments || []).forEach((segment, index) => createCollision(segment, index, exhibit.id));
        loadModel(exhibit);
      } else if (exhibit.type === "image") {
        createImage(exhibit);
      } else if (exhibit.type === "video") {
        const source = videoSource(exhibit.url);
        if (source.kind === "direct") createDirectVideo(exhibit);
        else createIframeVideo(exhibit, source);
      }
    }

    // Horizontal distance from the visitor to an interaction (0 inside a trigger box).
    function interactionDistance(item, position) {
      if (item.rect) {
        const dx = Math.max(item.rect.minX - position.x, 0, position.x - item.rect.maxX);
        const dz = Math.max(item.rect.minZ - position.z, 0, position.z - item.rect.maxZ);
        return Math.hypot(dx, dz);
      }
      return Math.hypot(position.x - item.x, position.z - item.z);
    }

    if (hooks.onInteractions) hooks.onInteractions(interactions, camera);
    return { scene, camera, interactions, startPlayback, interactionDistance };
  }

  function nearestPreviewInteraction(maximumDistance = 2.6) {
    if (!previewScene || !previewScene.activeCamera) return null;
    const position = previewScene.activeCamera.position;
    let nearest = null;
    for (const interaction of previewInteractions) {
      const distance = previewInteractionDistance ? previewInteractionDistance(interaction, position) : Math.hypot(position.x - interaction.x, position.z - interaction.z);
      if (distance <= maximumDistance && (!nearest || distance < nearest.distance)) nearest = { interaction, distance };
    }
    return nearest ? nearest.interaction : null;
  }

  function updateInteractionPrompt() {
    if (activeInteraction || !previewPlaybackStarted || !document.getElementById("previewView").classList.contains("is-active")) {
      interactionPrompt.hidden = true;
      return;
    }
    const nearest = nearestPreviewInteraction();
    interactionPrompt.hidden = !nearest;
    if (nearest) interactionPrompt.querySelector("span").textContent = `${nearest.label}を${interactionVerb(nearest)}`;
  }

  function interactionVerb(interaction) {
    return { direct: "再生 / 停止", link: "開く", script: "実行" }[interaction.type] || "操作";
  }

  // The preview never leaves the editor or runs the visitor-facing JavaScript: it only
  // says what the exported page would do (unsaved work would be lost / could be broken).
  function previewLink(link) {
    const target = link.url ? `${link.url}${link.newTab ? "（別タブ）" : ""}` : "未設定";
    showToast(`「${link.label}」→ ${target} へ移動します（プレビューでは移動しません）`);
  }

  function previewScript(item) {
    showToast(item.script.trim()
      ? `「${item.label}」のJavaScriptを実行します（プレビューでは実行しません）`
      : `「${item.label}」にJavaScriptが設定されていません`);
  }

  function endPreviewInteraction() {
    if (!activeInteraction) return;
    try { activeInteraction.interaction.mesh.releasePointerEvents(); } catch { /* iframe may already be disposed */ }
    activeInteraction.camera.attachControl(previewCanvas, true);
    activeInteraction = null;
    interactionExit.hidden = true;
    updateInteractionPrompt();
  }

  function activateNearestInteraction() {
    if (!previewPlaybackStarted) return;
    const interaction = nearestPreviewInteraction();
    if (!interaction) return;
    if (interaction.type === "link") {
      previewLink(interaction);
      return;
    }
    if (interaction.type === "script") {
      previewScript(interaction);
      return;
    }
    if (interaction.type === "direct") {
      // Mute / volume are driven by the sound choice and distance, not changed here.
      if (interaction.video.paused) {
        interaction.video.play().then(() => showToast("動画を再生します")).catch(() => showToast("動画を再生できません", true));
      } else {
        interaction.video.pause();
        showToast("動画を一時停止しました");
      }
      return;
    }
    if (document.pointerLockElement) document.exitPointerLock();
    const camera = previewScene.activeCamera;
    camera.detachControl();
    interaction.mesh.capturePointerEvents();
    activeInteraction = { interaction, camera };
    interactionPrompt.hidden = true;
    interactionExit.hidden = false;
    showToast("動画プレイヤーを操作できます");
  }

  function generatePreview() {
    if (!floorCellCount()) {
      switchView("preview", false);
      emptyPreview.hidden = false;
      previewOverlay.classList.remove("is-visible");
      showToast("先に閉領域を床として塗りつぶしてください", true);
      return;
    }
    if (!requirePlayerStart()) return;
    if (!validateExhibits()) return;
    switchView("preview", false);
    emptyPreview.hidden = true;
    previewOverlay.classList.add("is-visible");
    if (!previewEngine) {
      previewEngine = new BABYLON.Engine(previewCanvas, true, { stencil: true });
      previewEngine.runRenderLoop(() => {
        if (previewScene) {
          previewScene.render();
          updateInteractionPrompt();
        }
      });
    }
    endPreviewInteraction();
    disposePreviewScene();
    const built = buildBabylonScene(previewEngine, previewCanvas, roomData(), findCameraStart(), {
      htmlContainerId: "previewView",
      onInteractions: (interactions) => { previewInteractions = interactions; },
      onLoadError: (exhibit) => showToast(`${exhibit.name || "展示物"}を読み込めません`, true),
      onNotice: (text) => showToast(text, true),
      onLink: previewLink,
    });
    previewScene = built.scene;
    previewInteractions = built.interactions;
    previewStartPlayback = built.startPlayback;
    previewInteractionDistance = built.interactionDistance;
    // The scene is built behind the start screen; playback waits for the sound choice.
    previewStartScreen.hidden = false;
    previewEngine.resize();
  }

  function startPreviewPlayback(soundOn) {
    if (!previewStartPlayback) return;
    previewStartScreen.hidden = true;
    previewStartPlayback(soundOn);
    previewStartPlayback = null;
    previewPlaybackStarted = true;
    previewCanvas.focus();
  }

  // Throws the preview scene away (stopping every video and its sound).
  function disposePreviewScene() {
    if (previewScene) previewScene.dispose();
    previewScene = null;
    previewInteractions = [];
    previewStartPlayback = null;
    previewPlaybackStarted = false;
    previewStartScreen.hidden = true;
  }

  function switchView(view, generate = true) {
    const preview = view === "preview";
    document.getElementById("planView").classList.toggle("is-active", !preview);
    document.getElementById("previewView").classList.toggle("is-active", preview);
    document.getElementById("planTab").classList.toggle("is-active", !preview);
    document.getElementById("previewTab").classList.toggle("is-active", preview);
    document.getElementById("planTab").setAttribute("aria-selected", String(!preview));
    document.getElementById("previewTab").setAttribute("aria-selected", String(preview));
    if (!preview) {
      endPreviewInteraction();
      // Leaving the preview stops its videos; opening the tab again rebuilds the scene.
      disposePreviewScene();
      requestAnimationFrame(resizePlanCanvas);
    } else if (generate) {
      generatePreview();
    } else if (previewEngine) {
      requestAnimationFrame(() => previewEngine.resize());
    }
  }

  function downloadText(filename, text, mimeType) {
    const blob = new Blob([text], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function saveJson() {
    const data = {
      version: 2,
      settings: { worldSize: WORLD_SIZE, cellSize: CELL_SIZE, wallHeight: state.wallHeight, wallThickness: state.wallThickness, walkSpeed: state.walkSpeed },
      boundaries: cloneBoundaries(),
      floorCells: Array.from(state.floorMask.entries()).filter(([, value]) => value).map(([index]) => index),
      playerStart: state.playerStart ? { ...state.playerStart } : null,
      exhibits: cloneExhibits(),
    };
    downloadText("room.json", JSON.stringify(data, null, 2), "application/json");
    showToast("設計データを保存しました");
  }

  async function loadJson(file) {
    try {
      const data = JSON.parse(await file.text());
      if (![1, 2].includes(data.version) || !Array.isArray(data.boundaries) || !Array.isArray(data.floorCells)) throw new Error("format");
      const validBoundaries = data.boundaries.map((boundary) => {
        if (!["solid", "transparent"].includes(boundary.kind) || !Array.isArray(boundary.points) || boundary.points.length < 2) throw new Error("boundary");
        return {
          id: String(boundary.id || createId()),
          kind: boundary.kind,
          shape: boundary.shape === "polyline" ? "polyline" : "line",
          ...(Number.isFinite(Number(boundary.height)) && boundary.height !== null ? { height: clamp(Number(boundary.height), WALL_HEIGHT_MIN, WALL_HEIGHT_MAX) } : {}),
          ...(Number.isFinite(Number(boundary.thickness)) && boundary.thickness !== null ? { thickness: clamp(Number(boundary.thickness), WALL_THICKNESS_MIN, WALL_THICKNESS_MAX) } : {}),
          points: boundary.points.map((point) => ({ x: Number(point.x), y: Number(point.y) })).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y) && isInsideWorld(point)),
        };
      }).filter((boundary) => boundary.points.length >= 2);
      const floorMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
      for (const index of data.floorCells) if (Number.isInteger(index) && index >= 0 && index < floorMask.length) floorMask[index] = 1;
      const loadedStart = data.playerStart && Number.isFinite(Number(data.playerStart.x)) && Number.isFinite(Number(data.playerStart.y))
        ? { x: Number(data.playerStart.x), y: Number(data.playerStart.y) }
        : null;
      const validExhibits = (Array.isArray(data.exhibits) ? data.exhibits : []).map((item) => {
        if (!EXHIBIT_TYPES.includes(item.type)) return null;
        const base = {
          id: String(item.id || `exhibit-${Date.now().toString(36)}-${idCounter++}`), type: item.type,
          name: String(item.name || EXHIBIT_NAMES[item.type]),
          url: String(item.url || ""), width: clamp(Number(item.width) || 1, 0.25, 20),
          height: clamp(Number(item.height) || 1, 0.25, 10),
        };
        if (FLOOR_TYPES.includes(item.type)) {
          const floorBase = { ...base, x: clamp(Number(item.x) || 0.125, 0.125, WORLD_SIZE - 0.125), y: clamp(Number(item.y) || 0.125, 0.125, WORLD_SIZE - 0.125), depth: clamp(Number(item.depth) || 1, 0.25, 20), rotation: 0 };
          if (item.type === "link") return { ...floorBase, newTab: Boolean(item.newTab), autoJump: item.autoJump !== false, showArea: item.showArea !== false };
          if (item.type === "interaction") return { ...floorBase, url: "", script: String(item.script || ""), showArea: item.showArea !== false };
          return { ...floorBase, rotation: clamp(Number(item.rotation) || 0, -180, 180), collision: Boolean(item.collision) };
        }
        if (!validBoundaries.some((wall) => wall.id === item.wallId && (wall.kind === "solid" || (item.type === "image" && wall.kind === "transparent")))) return null;
        return { ...base, wallId: String(item.wallId), segmentIndex: Math.max(0, Math.floor(Number(item.segmentIndex) || 0)), wallT: clamp(Number(item.wallT) || 0.5, 0, 1), wallSide: Number(item.wallSide) < 0 ? -1 : 1, mountingHeight: clamp(Number(item.mountingHeight) || 1.5, 0.25, WALL_HEIGHT_MAX), autoplay: item.type === "video" ? Boolean(item.autoplay) : false, ...(item.type === "video" ? videoPlaybackFields(item) : {}), ...(item.type === "image" ? { angle: imageAngle(item), transparent: Boolean(item.transparent), flat: Boolean(item.flat) } : {}) };
      }).filter(Boolean);
      remember();
      state.boundaries = validBoundaries;
      state.floorMask = floorMask;
      state.playerStart = loadedStart && isInsideWorld(loadedStart) ? loadedStart : null;
      state.exhibits = validExhibits;
      const settings = data.settings || {};
      state.wallHeight = Number.isFinite(Number(settings.wallHeight)) ? clamp(Number(settings.wallHeight), WALL_HEIGHT_MIN, WALL_HEIGHT_MAX) : DEFAULT_WALL_HEIGHT;
      state.wallThickness = Number.isFinite(Number(settings.wallThickness)) ? clamp(Number(settings.wallThickness), WALL_THICKNESS_MIN, WALL_THICKNESS_MAX) : DEFAULT_WALL_THICKNESS;
      state.walkSpeed = Number.isFinite(Number(settings.walkSpeed)) ? clamp(Number(settings.walkSpeed), WALK_SPEED_MIN, WALK_SPEED_MAX) : DEFAULT_WALK_SPEED;
      state.selectedId = null;
      state.selectedExhibitId = null;
      renderPlan();
      updateStatus();
      showToast("設計データを読み込みました");
    } catch {
      showToast("このJSONファイルは読み込めません", true);
    }
  }

  function exportedHtml(data, cameraStart) {
    const dataJson = JSON.stringify(data).replace(/</g, "\\u003c");
    const startJson = JSON.stringify(cameraStart);
    const sceneBuilder = buildBabylonScene.toString();
    return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ROOM</title>
  <style>
    *{box-sizing:border-box}html,body,#renderCanvas{width:100%;height:100%;margin:0;overflow:hidden}body{background:#b8bfc4;font-family:system-ui,sans-serif}#renderCanvas{display:block;outline:none;touch-action:none}.guide{position:fixed;z-index:20;top:16px;left:16px;padding:10px 13px;color:#f5f2ed;background:rgba(24,22,20,.72);border:1px solid rgba(255,255,255,.16);border-radius:8px;pointer-events:none;backdrop-filter:blur(8px)}.guide strong,.guide span{display:block}.guide strong{font-size:13px}.guide span{margin-top:3px;color:#c7c1b8;font-size:10px}.crosshair{position:fixed;z-index:20;top:50%;left:50%;width:6px;height:6px;border:1px solid white;border-radius:50%;transform:translate(-50%,-50%);pointer-events:none}.prompt{position:fixed;z-index:25;left:50%;bottom:28px;display:none;align-items:center;gap:8px;padding:8px 12px;color:white;background:rgba(30,29,27,.84);border:1px solid rgba(255,255,255,.18);border-radius:7px;transform:translateX(-50%);pointer-events:none}.prompt.visible{display:flex}.prompt b{display:grid;place-items:center;width:24px;height:24px;color:#2f2c28;background:white;border-radius:4px}.exit{position:fixed;z-index:40;top:16px;right:16px;display:none;padding:10px 14px;color:white;background:#bf5b36;border:1px solid #944129;border-radius:7px;font-weight:800;cursor:pointer}.exit.visible{display:block}.message{position:fixed;z-index:30;left:50%;top:16px;display:none;padding:9px 13px;color:white;background:#a74035;border-radius:7px;transform:translateX(-50%);font-size:11px}.message.visible{display:block}.start{position:fixed;z-index:50;inset:0;display:grid;place-items:center;padding:16px;background:rgba(20,19,18,.58);backdrop-filter:blur(3px)}.start[hidden]{display:none}.start-card{width:min(340px,100%);padding:24px 22px 20px;color:#f4f1ea;text-align:center;background:rgba(28,27,25,.92);border:1px solid rgba(255,255,255,.14);border-radius:10px;box-shadow:0 18px 40px rgba(0,0,0,.3)}.start-card h1{margin:0 0 6px;font-family:Georgia,serif;font-size:22px;font-weight:500}.start-card p{margin:0 0 18px;color:#bebbb5;font-size:12px}.start-actions{display:grid;gap:8px}.start-button{padding:11px 14px;color:#f4f1ea;background:transparent;border:1px solid rgba(255,255,255,.3);border-radius:7px;font-size:13px;font-weight:800;cursor:pointer}.start-button.primary{color:white;background:#bf5b36;border-color:#944129}.filewarn{position:fixed;z-index:70;left:50%;top:14px;transform:translateX(-50%);display:none;max-width:min(560px,92vw);padding:12px 40px 12px 16px;color:#fff;background:#b23b2e;border:1px solid #8f2d22;border-radius:8px;font-size:13px;line-height:1.65;box-shadow:0 12px 32px rgba(0,0,0,.4)}.filewarn.visible{display:block}.filewarn b{display:block;margin-bottom:4px;font-size:14px}.filewarn code{background:rgba(0,0,0,.28);padding:1px 5px;border-radius:4px;font-size:12px}.filewarn .fw-close{position:absolute;top:6px;right:9px;color:#fff;background:none;border:none;font-size:18px;line-height:1;cursor:pointer}
  </style>
</head>
<body>
  <div class="guide"><strong>ROOM</strong><span>クリック：視点操作　WASD / 矢印：移動　E：操作</span></div>
  <div id="crosshair" class="crosshair"></div>
  <div id="prompt" class="prompt"><b>E</b><span>操作</span></div>
  <button id="exit" class="exit" type="button">展示に戻る</button>
  <div id="message" class="message"></div>
  <div id="startScreen" class="start"><div class="start-card"><h1>ROOM</h1><p>動画の音の有無を選んでください。</p><div class="start-actions"><button id="soundOn" class="start-button primary" type="button">音ありで入館</button><button id="soundOff" class="start-button" type="button">音なしで入館</button></div></div></div>
  <div id="fileWarning" class="filewarn"><button type="button" class="fw-close" id="fileWarnClose" aria-label="閉じる">×</button><b>このページは file:// で開かれています</b>画像・3Dモデルの読み込みと動画の自動再生が、ブラウザのセキュリティ制限でブロックされます。ローカルHTTPサーバー経由で開いてください（例：このフォルダーで <code>python -m http.server 8000</code> を実行し <code>http://localhost:8000/</code> を開く）。</div>
  <canvas id="renderCanvas"></canvas>
  <script src="https://cdn.babylonjs.com/babylon.js"><\/script>
  <script src="https://cdn.babylonjs.com/loaders/babylonjs.loaders.min.js"><\/script>
  <script src="https://cdn.jsdelivr.net/npm/babylonjs-addons@9.32.0/babylonjs.addons.min.js"><\/script>
  <script>
    const room=${dataJson};
    const start=${startJson};
    // file:// blocks texture / model loading and autoplay, so point the viewer to HTTP.
    if (location.protocol === "file:") {
      const fileWarning = document.getElementById("fileWarning");
      fileWarning.classList.add("visible");
      document.getElementById("fileWarnClose").addEventListener("click", () => fileWarning.classList.remove("visible"));
    }
    ${sceneBuilder}
    const canvas=document.getElementById("renderCanvas");
    const engine=new BABYLON.Engine(canvas,true,{stencil:true});
    const prompt=document.getElementById("prompt"),exitButton=document.getElementById("exit"),crosshair=document.getElementById("crosshair"),message=document.getElementById("message");
    let interactions=[],active=null,messageTimer=0,started=false;
    const notify=(text)=>{message.textContent=text;message.classList.add("visible");clearTimeout(messageTimer);messageTimer=setTimeout(()=>message.classList.remove("visible"),2800)};
    // Links: same tab or a new tab as set. A new tab opened without a key press may be
    // blocked by the browser's popup blocker, so say so instead of failing silently.
    const openLink=(link)=>{if(!link.url){notify("「"+link.label+"」のリンク先が設定されていません");return}if(link.newTab){if(document.pointerLockElement)document.exitPointerLock();const opened=window.open(link.url,"_blank","noopener");if(!opened)notify("新しいタブを開けませんでした（ポップアップがブロックされた可能性があります）");return}location.href=link.url};
    const built=buildBabylonScene(engine,canvas,room,start,{onInteractions:(items)=>interactions=items,onLoadError:(item)=>notify((item.name||"展示物")+"を読み込めません"),onNotice:notify,onLink:openLink});
    // Interaction objects run their JavaScript with "room" = { scene, camera, BABYLON, notify, object }.
    const runScript=(item)=>{if(!item.script.trim()){notify("「"+item.label+"」にJavaScriptが設定されていません");return}try{new Function("room",item.script)({scene:built.scene,camera:built.camera,BABYLON,notify,object:item.object})}catch(error){notify("JavaScriptエラー："+(error&&error.message?error.message:error))}};
    const startScreen=document.getElementById("startScreen");
    const begin=(soundOn)=>{if(started)return;started=true;startScreen.hidden=true;built.startPlayback(soundOn)};
    document.getElementById("soundOn").addEventListener("click",()=>begin(true));
    document.getElementById("soundOff").addEventListener("click",()=>begin(false));
    const scene=built.scene,camera=built.camera;interactions=built.interactions;
    const nearest=()=>{let found=null;for(const item of interactions){const distance=built.interactionDistance(item,camera.position);if(distance<=2.6&&(!found||distance<found.distance))found={item,distance}}return found&&found.item};
    const leave=()=>{if(!active)return;try{active.mesh.releasePointerEvents()}catch{}camera.attachControl(canvas,true);active=null;exitButton.classList.remove("visible");crosshair.style.display="block"};
    const interact=()=>{if(!started)return;const item=nearest();if(!item)return;if(item.type==="link"){openLink(item);return}if(item.type==="script"){runScript(item);return}if(item.type==="direct"){if(item.video.paused)item.video.play().catch(()=>notify("動画を再生できません"));else item.video.pause();return}if(document.pointerLockElement)document.exitPointerLock();camera.detachControl();item.mesh.capturePointerEvents();active=item;exitButton.classList.add("visible");crosshair.style.display="none"};
    exitButton.addEventListener("click",leave);
    window.addEventListener("keydown",event=>{if(event.key.toLowerCase()==="e"&&!active)interact();if(event.key==="Escape"&&active)leave()});
    canvas.addEventListener("click",()=>{if(!active&&document.pointerLockElement!==canvas)canvas.requestPointerLock()});
    engine.runRenderLoop(()=>{scene.render();const item=active||!started?null:nearest();prompt.classList.toggle("visible",Boolean(item));if(item)prompt.querySelector("span").textContent=item.label+"を"+({direct:"再生 / 停止",link:"開く",script:"実行"}[item.type]||"操作")});
    window.addEventListener("resize",()=>engine.resize());
  <\/script>
</body>
</html>`;
  }

  function exportHtml() {
    if (!floorCellCount()) {
      showToast("HTML出力には床が1つ以上必要です", true);
      return;
    }
    if (!requirePlayerStart()) return;
    if (!validateExhibits()) return;
    downloadText("room.html", exportedHtml(roomData(), findCameraStart()), "text/html");
    showToast("ROOMのHTMLを出力しました");
  }

  function commitExhibitField(field, rawValue) {
    const exhibit = selectedExhibit();
    if (!exhibit) return;
    remember();
    if (field === "name" || (field === "url" && exhibit.type !== "interaction")) exhibit[field] = String(rawValue).trim();
    if (field === "width") {
      exhibit.width = clamp(Number(rawValue) || 0.25, 0.25, 20);
      if (!isFloorItem(exhibit)) {
        const placement = mediaPlacement(exhibit);
        if (placement) {
          exhibit.width = Math.min(exhibit.width, placement.length);
          const half = exhibit.width / placement.length / 2;
          exhibit.wallT = clamp(exhibit.wallT, half, 1 - half);
        }
      }
    }
    if (field === "height") exhibit.height = clamp(Number(rawValue) || 0.25, 0.25, 10);
    if (field === "depth" && isFloorItem(exhibit)) exhibit.depth = clamp(Number(rawValue) || 0.25, 0.25, 20);
    if (field === "rotation" && exhibit.type === "model") exhibit.rotation = clamp(Number(rawValue) || 0, -180, 180);
    if (field === "mountingHeight" && !isFloorItem(exhibit)) exhibit.mountingHeight = clamp(Number(rawValue) || 0.25, 0.25, WALL_HEIGHT_MAX);
    if (field === "newTab" && exhibit.type === "link") exhibit.newTab = Boolean(rawValue);
    if (field === "autoJump" && exhibit.type === "link") exhibit.autoJump = Boolean(rawValue);
    if (field === "showArea" && ["link", "interaction"].includes(exhibit.type)) exhibit.showArea = Boolean(rawValue);
    if (field === "script" && exhibit.type === "interaction") exhibit.script = String(rawValue);
    if (field === "url" && exhibit.type === "link" && exhibit.url && !safeLinkUrl(exhibit.url)) showToast("リンク先は http:// か https:// で始まるURL、または相対パスにしてください", true);
    if (field === "collision" && exhibit.type === "model") exhibit.collision = Boolean(rawValue);
    if (field === "autoplay" && exhibit.type === "video") exhibit.autoplay = Boolean(rawValue);
    if (field === "loop" && exhibit.type === "video") exhibit.loop = Boolean(rawValue);
    if (field === "angle" && exhibit.type === "image") exhibit.angle = imageAngle({ angle: rawValue });
    if (field === "transparent" && exhibit.type === "image") exhibit.transparent = Boolean(rawValue);
    if (field === "flat" && exhibit.type === "image") exhibit.flat = Boolean(rawValue);
    if (field === "volume" && exhibit.type === "video") exhibit.volume = clamp((Number(rawValue) || 0) / 100, 0, 1);
    if (field === "hearingDistance" && exhibit.type === "video") exhibit.hearingDistance = clamp(Number(rawValue) || DEFAULT_HEARING_DISTANCE, HEARING_DISTANCE_MIN, HEARING_DISTANCE_MAX);
    if (["image", "video"].includes(exhibit.type)) {
      const placement = mediaPlacement(exhibit);
      const wallHeight = placement ? placement.wallHeight : state.wallHeight;
      exhibit.height = Math.min(exhibit.height, wallHeight);
      exhibit.mountingHeight = clamp(exhibit.mountingHeight, exhibit.height / 2, wallHeight - exhibit.height / 2);
    }
    renderPlan();
    updateStatus();
  }

  document.querySelectorAll("[data-tool]").forEach((button) => button.addEventListener("click", () => setTool(button.dataset.tool)));
  document.querySelectorAll("[data-kind]").forEach((button) => button.addEventListener("click", () => setWallKind(button.dataset.kind)));
  document.getElementById("undoButton").addEventListener("click", undo);
  document.getElementById("redoButton").addEventListener("click", redo);
  document.getElementById("saveButton").addEventListener("click", saveJson);
  document.getElementById("loadInput").addEventListener("change", (event) => {
    const file = event.target.files[0];
    if (file) loadJson(file);
    event.target.value = "";
  });
  document.getElementById("previewButton").addEventListener("click", generatePreview);
  document.getElementById("exportButton").addEventListener("click", exportHtml);
  document.getElementById("planTab").addEventListener("click", () => switchView("plan"));
  document.getElementById("previewTab").addEventListener("click", () => switchView("preview"));
  document.getElementById("previewSoundOn").addEventListener("click", () => startPreviewPlayback(true));
  document.getElementById("previewSoundOff").addEventListener("click", () => startPreviewPlayback(false));
  document.getElementById("exhibitName").addEventListener("change", (event) => commitExhibitField("name", event.target.value));
  document.getElementById("exhibitUrl").addEventListener("change", (event) => commitExhibitField("url", event.target.value));
  document.getElementById("exhibitWidth").addEventListener("change", (event) => commitExhibitField("width", event.target.value));
  document.getElementById("exhibitHeight").addEventListener("change", (event) => commitExhibitField("height", event.target.value));
  document.getElementById("exhibitDepth").addEventListener("change", (event) => commitExhibitField("depth", event.target.value));
  document.getElementById("exhibitRotation").addEventListener("change", (event) => commitExhibitField("rotation", event.target.value));
  document.getElementById("exhibitMountingHeight").addEventListener("change", (event) => commitExhibitField("mountingHeight", event.target.value));
  document.getElementById("exhibitCollision").addEventListener("change", (event) => commitExhibitField("collision", event.target.checked));
  document.getElementById("exhibitNewTab").addEventListener("change", (event) => commitExhibitField("newTab", event.target.checked));
  document.getElementById("exhibitAutoJump").addEventListener("change", (event) => commitExhibitField("autoJump", event.target.checked));
  document.getElementById("exhibitShowArea").addEventListener("change", (event) => commitExhibitField("showArea", event.target.checked));
  document.getElementById("exhibitScript").addEventListener("change", (event) => commitExhibitField("script", event.target.value));
  document.getElementById("wallHeightInput").addEventListener("change", (event) => commitWallSize("height", event.target.value));
  document.getElementById("wallThicknessInput").addEventListener("change", (event) => commitWallSize("thickness", event.target.value));
  document.getElementById("globalWallHeight").addEventListener("change", (event) => commitGlobalWallSize("height", event.target.value));
  document.getElementById("globalWallThickness").addEventListener("change", (event) => commitGlobalWallSize("thickness", event.target.value));
  document.getElementById("globalWalkSpeed").addEventListener("change", (event) => commitWalkSpeed(event.target.value));
  document.getElementById("exhibitAutoplay").addEventListener("change", (event) => commitExhibitField("autoplay", event.target.checked));
  document.getElementById("exhibitLoop").addEventListener("change", (event) => commitExhibitField("loop", event.target.checked));
  // Sliders: show the value while dragging, record one history entry when released.
  document.getElementById("exhibitVolume").addEventListener("input", updateRangeOutputs);
  document.getElementById("exhibitVolume").addEventListener("change", (event) => commitExhibitField("volume", event.target.value));
  document.getElementById("exhibitHearingDistance").addEventListener("input", updateRangeOutputs);
  document.getElementById("exhibitAngle").addEventListener("input", updateRangeOutputs);
  document.getElementById("exhibitAngle").addEventListener("change", (event) => commitExhibitField("angle", event.target.value));
  document.getElementById("exhibitTransparent").addEventListener("change", (event) => commitExhibitField("transparent", event.target.checked));
  document.getElementById("exhibitFlat").addEventListener("change", (event) => commitExhibitField("flat", event.target.checked));
  document.getElementById("exhibitHearingDistance").addEventListener("change", (event) => commitExhibitField("hearingDistance", event.target.value));
  document.getElementById("deleteExhibitButton").addEventListener("click", () => {
    if (state.selectedExhibitId) removeExhibit(state.selectedExhibitId);
  });
  interactionExit.addEventListener("click", endPreviewInteraction);
  document.getElementById("clearFloorButton").addEventListener("click", () => {
    if (!floorCellCount()) return;
    remember();
    state.floorMask.fill(0);
    renderPlan();
    updateStatus();
    showToast("すべての床を消去しました");
  });
  document.getElementById("clearAllButton").addEventListener("click", () => {
    if (!state.boundaries.length && !floorCellCount() && !state.playerStart && !state.exhibits.length) return;
    if (!window.confirm("壁・床・展示物・開始位置をすべて消去しますか？")) return;
    remember();
    state.boundaries = [];
    state.floorMask.fill(0);
    state.playerStart = null;
    state.exhibits = [];
    state.selectedId = null;
    state.selectedExhibitId = null;
    renderPlan();
    updateStatus();
    showToast("設計図を消去しました");
  });

  planCanvas.addEventListener("pointerdown", pointerDown);
  planCanvas.addEventListener("pointermove", pointerMove);
  planCanvas.addEventListener("pointerup", pointerUp);
  planCanvas.addEventListener("pointercancel", pointerUp);
  planCanvas.addEventListener("wheel", wheelZoom, { passive: false });
  planCanvas.addEventListener("contextmenu", (event) => event.preventDefault());
  previewCanvas.addEventListener("click", () => {
    if (!activeInteraction && document.pointerLockElement !== previewCanvas) previewCanvas.requestPointerLock();
  });

  window.addEventListener("keydown", (event) => {
    const target = event.target;
    if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
    if (event.key.toLowerCase() === "e" && document.getElementById("previewView").classList.contains("is-active")) {
      event.preventDefault();
      activateNearestInteraction();
      return;
    }
    if (event.code === "Space" && !event.repeat) {
      state.spaceHeld = true;
      if (!state.panning) planCanvas.style.cursor = "grab";
      event.preventDefault();
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && state.selectedExhibitId) {
      event.preventDefault();
      removeExhibit(state.selectedExhibitId);
      return;
    }
    if ((event.key === "Delete" || event.key === "Backspace") && state.selectedId) {
      event.preventDefault();
      removeBoundary(state.selectedId);
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const shortcuts = { v: "select", h: "wall-h", j: "wall-v", f: "freehand", g: "fill", e: "erase", p: "start", m: "model", i: "image", o: "video", l: "link", k: "interaction" };
    const tool = shortcuts[event.key.toLowerCase()];
    if (tool) setTool(tool);
  });
  window.addEventListener("keyup", (event) => {
    if (event.code === "Space") {
      state.spaceHeld = false;
      if (!state.panning) planCanvas.style.cursor = state.tool === "fill" ? "crosshair" : state.tool === "erase" ? "cell" : state.tool === "select" ? "default" : "crosshair";
    }
  });
  window.addEventListener("resize", () => {
    resizePlanCanvas();
    if (previewEngine) previewEngine.resize();
  });

  updateHistoryButtons();
  updateStatus();
  requestAnimationFrame(resizePlanCanvas);
})();
