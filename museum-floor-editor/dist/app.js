(() => {
  "use strict";

  const WORLD_SIZE = 20;
  const CELL_SIZE = 0.25;
  const GRID_SIZE = Math.round(WORLD_SIZE / CELL_SIZE);
  const WALL_HEIGHT = 3;
  const WALL_THICKNESS = 0.15;
  const FLOOR_THICKNESS = 0.08;
  const HISTORY_LIMIT = 80;

  const planCanvas = document.getElementById("planCanvas");
  const previewCanvas = document.getElementById("previewCanvas");
  const planContext = planCanvas.getContext("2d");
  const toastElement = document.getElementById("toast");
  const emptyPreview = document.getElementById("emptyPreview");
  const previewOverlay = document.querySelector(".preview-overlay");

  const state = {
    tool: "select",
    wallKind: "solid",
    boundaries: [],
    floorMask: new Uint8Array(GRID_SIZE * GRID_SIZE),
    playerStart: null,
    selectedId: null,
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
  let idCounter = 1;

  const toolNames = {
    select: "選択ツール",
    "wall-h": "横壁ツール",
    "wall-v": "縦壁ツール",
    freehand: "フリーハンド壁ツール",
    fill: "床塗りつぶしツール",
    erase: "消去ツール",
    start: "開始位置ツール",
  };

  function createId() {
    return `boundary-${Date.now().toString(36)}-${idCounter++}`;
  }

  function cloneBoundaries(boundaries = state.boundaries) {
    return boundaries.map((boundary) => ({
      ...boundary,
      points: boundary.points.map((point) => ({ ...point })),
    }));
  }

  function snapshot() {
    return {
      boundaries: cloneBoundaries(),
      floorMask: Array.from(state.floorMask),
      playerStart: state.playerStart ? { ...state.playerStart } : null,
    };
  }

  function restore(data) {
    state.boundaries = cloneBoundaries(data.boundaries || []);
    state.floorMask = Uint8Array.from(data.floorMask || []);
    if (state.floorMask.length !== GRID_SIZE * GRID_SIZE) {
      state.floorMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
    }
    state.playerStart = data.playerStart ? { ...data.playerStart } : null;
    state.selectedId = null;
    renderPlan();
    updateStatus();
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
    document.getElementById("floorStatus").textContent = `床 ${(floorCellCount() * CELL_SIZE * CELL_SIZE).toFixed(2)} m²`;
    document.getElementById("zoomStatus").textContent = `${Math.round((state.view.scale / state.view.baseScale) * 100)}%`;
    const startStatus = document.getElementById("playerStartStatus");
    const startValid = isPlayerStartValid();
    startStatus.textContent = state.playerStart
      ? `X ${state.playerStart.x.toFixed(2)} / Y ${state.playerStart.y.toFixed(2)} m${startValid ? "" : "（床外）"}`
      : "未設定";
    startStatus.classList.toggle("is-set", Boolean(state.playerStart && startValid));
    startStatus.classList.toggle("is-invalid", Boolean(state.playerStart && !startValid));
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
      context.lineWidth = Math.max(7, WALL_THICKNESS * state.view.scale + 6);
      context.setLineDash([]);
      context.beginPath();
      context.moveTo(points[0].x, points[0].y);
      for (let i = 1; i < points.length; i++) context.lineTo(points[i].x, points[i].y);
      context.stroke();
    }

    context.strokeStyle = boundary.kind === "transparent" ? "#278e98" : "#76503b";
    context.lineWidth = Math.max(3, WALL_THICKNESS * state.view.scale);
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
    if (state.drawing && state.drawing.points.length > 1) {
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
    const minimumWallDistance = 0.42;
    for (const boundary of state.boundaries) {
      if (boundary.kind !== "solid") continue;
      for (let index = 1; index < boundary.points.length; index++) {
        if (distanceToSegment(state.playerStart, boundary.points[index - 1], boundary.points[index]) < minimumWallDistance) return false;
      }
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
      renderPlan();
      updateStatus();
      showToast(isPlayerStartValid() ? "開始位置を設定しました" : "床を作成した場所に開始位置を置いてください", !isPlayerStartValid());
      return;
    }
    if (state.tool === "fill") {
      fillFloorAt(point);
      return;
    }
    if (state.tool === "erase") {
      const boundary = hitBoundary(rawWorld);
      if (boundary) {
        remember();
        state.boundaries = state.boundaries.filter((item) => item.id !== boundary.id);
        if (state.selectedId === boundary.id) state.selectedId = null;
        renderPlan();
        updateStatus();
        showToast("壁を消去しました");
      } else {
        eraseFloorAt(point);
      }
      return;
    }
    if (state.tool === "select") {
      const boundary = hitBoundary(rawWorld);
      state.selectedId = boundary ? boundary.id : null;
      if (boundary) {
        state.dragging = {
          id: boundary.id,
          start: point,
          original: boundary.points.map((item) => ({ ...item })),
          historySaved: false,
        };
        planCanvas.setPointerCapture(event.pointerId);
      }
      renderPlan();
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
      const boundary = state.boundaries.find((item) => item.id === state.dragging.id);
      if (!boundary) return;
      const candidate = state.dragging.original.map((item) => ({ x: item.x + dx, y: item.y + dy }));
      if (candidate.every(isInsideWorld)) {
        boundary.points = candidate;
        renderPlan();
      }
      return;
    }

    if (!state.drawing || !isInsideWorld(rawWorld)) return;
    if (state.drawing.tool === "freehand") {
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
        });
      }
    }
    return segments;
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
      wallHeight: WALL_HEIGHT,
      wallThickness: WALL_THICKNESS,
      floorThickness: FLOOR_THICKNESS,
    };
  }

  function findCameraStart() {
    if (!state.playerStart) return { x: 0, z: 0 };
    return {
      x: state.playerStart.x - WORLD_SIZE / 2,
      z: state.playerStart.y - WORLD_SIZE / 2,
    };
  }

  function buildBabylonScene(engine, canvas, data, cameraStart) {
    const scene = new BABYLON.Scene(engine);
    scene.clearColor = new BABYLON.Color4(0.72, 0.75, 0.77, 1);
    scene.collisionsEnabled = true;
    scene.gravity = new BABYLON.Vector3(0, -0.18, 0);

    const camera = new BABYLON.UniversalCamera("visitor", new BABYLON.Vector3(cameraStart.x, 1.7, cameraStart.z), scene);
    camera.attachControl(canvas, true);
    camera.minZ = 0.05;
    camera.speed = 0.32;
    camera.inertia = 0.2;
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

    const wallMaterial = new BABYLON.StandardMaterial("wallMaterial", scene);
    wallMaterial.diffuseColor = BABYLON.Color3.FromHexString("#76503b");
    wallMaterial.specularColor = new BABYLON.Color3(0.08, 0.06, 0.05);
    const floorMaterial = new BABYLON.StandardMaterial("floorMaterial", scene);
    floorMaterial.diffuseColor = BABYLON.Color3.FromHexString("#808487");
    floorMaterial.specularColor = new BABYLON.Color3(0.04, 0.04, 0.04);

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
      const mesh = BABYLON.MeshBuilder.CreateBox(`wall-${index}`, { width: length + data.wallThickness, height: data.wallHeight, depth: data.wallThickness }, scene);
      mesh.position.set((wall.start.x + wall.end.x) / 2, data.wallHeight / 2, (wall.start.z + wall.end.z) / 2);
      mesh.rotation.y = -Math.atan2(dz, dx);
      mesh.material = wallMaterial;
      mesh.checkCollisions = true;
    });

    return scene;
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
    switchView("preview", false);
    emptyPreview.hidden = true;
    previewOverlay.classList.add("is-visible");
    if (!previewEngine) {
      previewEngine = new BABYLON.Engine(previewCanvas, true, { stencil: true });
      previewEngine.runRenderLoop(() => {
        if (previewScene) previewScene.render();
      });
    }
    if (previewScene) previewScene.dispose();
    previewScene = buildBabylonScene(previewEngine, previewCanvas, roomData(), findCameraStart());
    previewEngine.resize();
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
      version: 1,
      settings: { worldSize: WORLD_SIZE, cellSize: CELL_SIZE, wallHeight: WALL_HEIGHT, wallThickness: WALL_THICKNESS },
      boundaries: cloneBoundaries(),
      floorCells: Array.from(state.floorMask.entries()).filter(([, value]) => value).map(([index]) => index),
      playerStart: state.playerStart ? { ...state.playerStart } : null,
    };
    downloadText("museum-floor-plan.json", JSON.stringify(data, null, 2), "application/json");
    showToast("設計データを保存しました");
  }

  async function loadJson(file) {
    try {
      const data = JSON.parse(await file.text());
      if (data.version !== 1 || !Array.isArray(data.boundaries) || !Array.isArray(data.floorCells)) throw new Error("format");
      const validBoundaries = data.boundaries.map((boundary) => {
        if (!["solid", "transparent"].includes(boundary.kind) || !Array.isArray(boundary.points) || boundary.points.length < 2) throw new Error("boundary");
        return {
          id: String(boundary.id || createId()),
          kind: boundary.kind,
          shape: boundary.shape === "polyline" ? "polyline" : "line",
          points: boundary.points.map((point) => ({ x: Number(point.x), y: Number(point.y) })).filter((point) => Number.isFinite(point.x) && Number.isFinite(point.y) && isInsideWorld(point)),
        };
      }).filter((boundary) => boundary.points.length >= 2);
      const floorMask = new Uint8Array(GRID_SIZE * GRID_SIZE);
      for (const index of data.floorCells) if (Number.isInteger(index) && index >= 0 && index < floorMask.length) floorMask[index] = 1;
      const loadedStart = data.playerStart && Number.isFinite(Number(data.playerStart.x)) && Number.isFinite(Number(data.playerStart.y))
        ? { x: Number(data.playerStart.x), y: Number(data.playerStart.y) }
        : null;
      remember();
      state.boundaries = validBoundaries;
      state.floorMask = floorMask;
      state.playerStart = loadedStart && isInsideWorld(loadedStart) ? loadedStart : null;
      state.selectedId = null;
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
    return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>My Museum</title>
  <style>
    *{box-sizing:border-box}html,body,#renderCanvas{width:100%;height:100%;margin:0;overflow:hidden}body{background:#191919;font-family:system-ui,sans-serif}#renderCanvas{display:block;outline:none;touch-action:none}.guide{position:fixed;z-index:2;top:16px;left:16px;padding:10px 13px;color:#f5f2ed;background:rgba(24,22,20,.72);border:1px solid rgba(255,255,255,.16);border-radius:8px;pointer-events:none;backdrop-filter:blur(8px)}.guide strong,.guide span{display:block}.guide strong{font-size:13px}.guide span{margin-top:3px;color:#c7c1b8;font-size:10px}.crosshair{position:fixed;z-index:2;top:50%;left:50%;width:6px;height:6px;border:1px solid white;border-radius:50%;transform:translate(-50%,-50%);pointer-events:none}
  </style>
</head>
<body>
  <div class="guide"><strong>My Museum</strong><span>クリック：視点操作　WASD / 矢印：移動　Esc：解除</span></div>
  <div class="crosshair"></div>
  <canvas id="renderCanvas"></canvas>
  <script src="https://cdn.babylonjs.com/babylon.js"><\/script>
  <script>
    const room=${dataJson};
    const start=${startJson};
    const canvas=document.getElementById("renderCanvas");
    const engine=new BABYLON.Engine(canvas,true,{stencil:true});
    const scene=new BABYLON.Scene(engine);
    scene.clearColor=new BABYLON.Color4(.72,.75,.77,1);scene.collisionsEnabled=true;scene.gravity=new BABYLON.Vector3(0,-.18,0);
    const camera=new BABYLON.UniversalCamera("visitor",new BABYLON.Vector3(start.x,1.7,start.z),scene);
    camera.attachControl(canvas,true);camera.minZ=.05;camera.speed=.32;camera.inertia=.2;camera.angularSensibility=3200;camera.checkCollisions=true;camera.applyGravity=true;camera.ellipsoid=new BABYLON.Vector3(.35,.9,.35);camera.ellipsoidOffset=new BABYLON.Vector3(0,-.8,0);camera.keysUp.push(87);camera.keysDown.push(83);camera.keysLeft.push(65);camera.keysRight.push(68);
    const ambient=new BABYLON.HemisphericLight("ambient",new BABYLON.Vector3(0,1,0),scene);ambient.intensity=.75;ambient.groundColor=new BABYLON.Color3(.25,.25,.25);
    const sun=new BABYLON.DirectionalLight("sun",new BABYLON.Vector3(-.4,-1,.3),scene);sun.position=new BABYLON.Vector3(4,10,-4);sun.intensity=.55;
    const wallMaterial=new BABYLON.StandardMaterial("wallMaterial",scene);wallMaterial.diffuseColor=BABYLON.Color3.FromHexString("#76503b");wallMaterial.specularColor=new BABYLON.Color3(.08,.06,.05);
    const floorMaterial=new BABYLON.StandardMaterial("floorMaterial",scene);floorMaterial.diffuseColor=BABYLON.Color3.FromHexString("#808487");floorMaterial.specularColor=new BABYLON.Color3(.04,.04,.04);
    room.floors.forEach((floor,index)=>{const mesh=BABYLON.MeshBuilder.CreateBox("floor-"+index,{width:floor.width,height:room.floorThickness,depth:floor.depth},scene);mesh.position.set(floor.x+floor.width/2,-room.floorThickness/2,floor.z+floor.depth/2);mesh.material=floorMaterial;mesh.checkCollisions=true});
    room.walls.forEach((wall,index)=>{const dx=wall.end.x-wall.start.x,dz=wall.end.z-wall.start.z,length=Math.hypot(dx,dz);const mesh=BABYLON.MeshBuilder.CreateBox("wall-"+index,{width:length+room.wallThickness,height:room.wallHeight,depth:room.wallThickness},scene);mesh.position.set((wall.start.x+wall.end.x)/2,room.wallHeight/2,(wall.start.z+wall.end.z)/2);mesh.rotation.y=-Math.atan2(dz,dx);mesh.material=wallMaterial;mesh.checkCollisions=true});
    canvas.addEventListener("click",()=>{if(document.pointerLockElement!==canvas)canvas.requestPointerLock()});
    engine.runRenderLoop(()=>scene.render());window.addEventListener("resize",()=>engine.resize());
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
    downloadText("my-museum.html", exportedHtml(roomData(), findCameraStart()), "text/html");
    showToast("美術館HTMLを出力しました");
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
  document.getElementById("clearFloorButton").addEventListener("click", () => {
    if (!floorCellCount()) return;
    remember();
    state.floorMask.fill(0);
    renderPlan();
    updateStatus();
    showToast("すべての床を消去しました");
  });
  document.getElementById("clearAllButton").addEventListener("click", () => {
    if (!state.boundaries.length && !floorCellCount() && !state.playerStart) return;
    if (!window.confirm("壁・床・開始位置をすべて消去しますか？")) return;
    remember();
    state.boundaries = [];
    state.floorMask.fill(0);
    state.playerStart = null;
    state.selectedId = null;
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
    if (document.pointerLockElement !== previewCanvas) previewCanvas.requestPointerLock();
  });

  window.addEventListener("keydown", (event) => {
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
    if ((event.key === "Delete" || event.key === "Backspace") && state.selectedId) {
      event.preventDefault();
      remember();
      state.boundaries = state.boundaries.filter((item) => item.id !== state.selectedId);
      state.selectedId = null;
      renderPlan();
      updateStatus();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
    const shortcuts = { v: "select", h: "wall-h", j: "wall-v", f: "freehand", g: "fill", e: "erase", p: "start" };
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
