/**
 * LCD Graticule, Waveform Canvas Renderer, and DOM Status Sync
 * DIFF: actual sample timestamps and connection status for ESP32 Scope.
 */
(function (global) {
  "use strict";

  const api = global.OscilloscopeAPI;
  const canvas = document.getElementById("scope-canvas");
  const ctx = canvas ? canvas.getContext("2d") : null;

  const COLS = 10;
  const ROWS = 8;

  function resizeCanvas() {
    if (!canvas || !ctx) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  }

  function drawGraticule(w, h, state) {
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);

    const cellW = w / COLS;
    const cellH = h / ROWS;

    // Main 10x8 grid lines
    ctx.strokeStyle = "rgba(110, 118, 130, 0.34)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 1; c < COLS; c++) {
      const x = Math.round(c * cellW) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let r = 1; r < ROWS; r++) {
      const y = Math.round(r * cellH) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();

    // Outer border
    ctx.strokeStyle = "rgba(145, 154, 166, 0.45)";
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    // Center axis sub-ticks (5 subdivisions per division)
    const midX = w / 2;
    const midY = h / 2;
    ctx.strokeStyle = "rgba(165, 175, 188, 0.48)";
    ctx.beginPath();
    for (let i = 0; i <= COLS * 5; i++) {
      const x = (i / (COLS * 5)) * w;
      const tick = i % 5 === 0 ? 5 : 2.5;
      ctx.moveTo(x, midY - tick);
      ctx.lineTo(x, midY + tick);
    }
    for (let j = 0; j <= ROWS * 5; j++) {
      const y = (j / (ROWS * 5)) * h;
      const tick = j % 5 === 0 ? 5 : 2.5;
      ctx.moveTo(midX - tick, y);
      ctx.lineTo(midX + tick, y);
    }
    ctx.stroke();

    // DIFF: reference line uses the same vertical offset as the real trace.
    const trigOffsetDiv = -state.channels[1].offsetDiv - state.trigger.levelVolts / (state.channels[1].voltsPerDiv || 1);
    const trigY = midY + trigOffsetDiv * cellH;
    const hPosDiv = -(state.timebase.positionSec / (state.timebase.scaleSecPerDiv || 200e-6));
    const trigX = midX + hPosDiv * cellW;

    ctx.save();
    ctx.strokeStyle = "rgba(228, 126, 38, 0.52)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(trigY) + 0.5);
    ctx.lineTo(w, Math.round(trigY) + 0.5);
    ctx.moveTo(Math.round(trigX) + 0.5, 0);
    ctx.lineTo(Math.round(trigX) + 0.5, h);
    ctx.stroke();
    ctx.restore();

    // Top orange trigger position arrow
    const clampedTrigX = Math.max(8, Math.min(w - 8, trigX));
    ctx.fillStyle = "#e47e26";
    ctx.beginPath();
    ctx.moveTo(clampedTrigX - 5, 1);
    ctx.lineTo(clampedTrigX + 5, 1);
    ctx.lineTo(clampedTrigX, 8);
    ctx.closePath();
    ctx.fill();
  }

  function drawChannelMarker(y, label, color) {
    const markerH = 14;
    const clampedY = Math.max(10, Math.min(canvas.height - 10, y));
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, clampedY - markerH / 2);
    ctx.lineTo(12, clampedY - markerH / 2);
    ctx.lineTo(17, clampedY);
    ctx.lineTo(12, clampedY + markerH / 2);
    ctx.lineTo(0, clampedY + markerH / 2);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#000000";
    ctx.font = "bold 10px 'Segoe UI', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, 6.5, clampedY + 0.5);
  }

  // DIFF: timebase in seconds/div; rising-edge alignment is display-only.
  function captureWindow(state) {
    const c = state.capture;
    if (!c || c.times.length < 2) return null;
    const times = c.times;
    const values = c.values;
    const span = state.timebase.scaleSecPerDiv * COLS;
    const center = (times[0] + times[times.length - 1]) / 2;
    let anchor = center;
    let nearest = Infinity;
    const level = state.trigger.levelVolts;
    for (let i = 1; i < values.length; i++) {
      if (values[i - 1] < level && values[i] >= level) {
        const frac = (level - values[i - 1]) / (values[i] - values[i - 1]);
        const edge = times[i - 1] + frac * (times[i] - times[i - 1]);
        const distance = Math.abs(edge - center);
        if (distance < nearest) {
          nearest = distance;
          anchor = edge;
        }
      }
    }
    return { start: anchor + state.timebase.positionSec - span / 2, span };
  }

  // DIFF: render received data at its true time and voltage coordinates.
  // Uncaptured areas remain empty. Never generate a synthetic waveform.
  function drawWaveform(samples, voltsPerDiv, offsetDiv, color, w, h, times, timeWindow) {
    if (!samples || samples.length < 2) return;
    const cellH = h / ROWS;
    const zeroY = h / 2 - offsetDiv * cellH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.shadowColor = color;
    ctx.shadowBlur = 3;
    ctx.beginPath();
    for (let i = 0; i < samples.length; i++) {
      const x = times && timeWindow
        ? (times[i] - timeWindow.start) / timeWindow.span * w
        : i / (samples.length - 1) * w;
      const y = zeroY - samples[i] / (voltsPerDiv || 1) * cellH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  function renderCanvas() {
    if (!canvas || !ctx) return;
    resizeCanvas();
    const w = canvas.width;
    const h = canvas.height;
    if (!w || !h) return;
    const state = api.getStateRef();
    drawGraticule(w, h, state);
    const cellH = h / ROWS;
    const c = state.capture;
    if (state.channels[2].enabled && state.waveforms.ch2) {
      drawWaveform(state.waveforms.ch2, state.channels[2].voltsPerDiv, state.channels[2].offsetDiv, state.channels[2].color, w, h);
      drawChannelMarker(h / 2 - state.channels[2].offsetDiv * cellH, "2", state.channels[2].color);
    }
    if (state.channels[1].enabled) {
      drawWaveform(state.waveforms.ch1, state.channels[1].voltsPerDiv, state.channels[1].offsetDiv,
        state.channels[1].color, w, h, c?.times, captureWindow(state));
      drawChannelMarker(h / 2 - state.channels[1].offsetDiv * cellH, "1", state.channels[1].color);
    }
    if (state.math.enabled && state.waveforms.math) {
      drawWaveform(state.waveforms.math, state.channels[1].voltsPerDiv, 0, "#df4dff", w, h);
    }
  }

  function formatValueWithUnit(text) {
    const match = String(text).match(/^([^\d\-\.]*[\-\d\.]+)(.*)$/);
    if (!match) return text;
    return `${match[1]}<span class="unit">${match[2]}</span>`;
  }

  function syncDom(state) {
    // Top bar
    const ch1El = document.getElementById("tb-ch1");
    const ch2El = document.getElementById("tb-ch2");
    if (ch1El) ch1El.classList.toggle("is-off", !state.channels[1].enabled);
    if (ch2El) ch2El.classList.toggle("is-off", !state.channels[2].enabled);

    const ch1Scale = document.getElementById("val-ch1-scale");
    const ch2Scale = document.getElementById("val-ch2-scale");
    if (ch1Scale) ch1Scale.innerHTML = formatValueWithUnit(state.channels[1].scaleText);
    if (ch2Scale) ch2Scale.innerHTML = formatValueWithUnit(state.channels[2].scaleText);

    const hpos = document.getElementById("val-hpos");
    const tscale = document.getElementById("val-tscale");
    const acq = document.getElementById("val-acq-mode");
    const trigSrc = document.getElementById("val-trig-src");
    const trigLvl = document.getElementById("val-trig-lvl");

    if (hpos) hpos.textContent = state.timebase.positionText;
    if (tscale) tscale.innerHTML = formatValueWithUnit(state.timebase.scaleText);
    // DIFF: Single waits for the next incoming frame.
    if (acq) acq.textContent = state.singlePending ? "Single" : state.running ? state.acqMode : "Stop";
    if (trigSrc) trigSrc.textContent = state.trigger.source;
    if (trigLvl) trigLvl.innerHTML = formatValueWithUnit(state.trigger.levelText);

    // DVM Overlay
    const dvmBox = document.getElementById("dvm-overlay");
    if (dvmBox) {
      dvmBox.classList.toggle("is-hidden", !state.dvm.visible);
      dvmBox.classList.toggle("is-transparent", Boolean(state.dvm.transparent));
    }
    const setText = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    setText("dvm-digits", state.dvm.digits);
    setText("dvm-mode-label", state.dvm.modeLabel);
    setText("dvm-unit", state.dvm.unit);
    // DIFF: measurements and network state reflect received samples only.
    setText("dvm-sub-label", state.dvm.subLabel);
    setText("dvm-sub-val", state.dvm.subValue);
    setText("bm-mini-digits", state.dvm.miniDigits);
    setText("bm-mini-top", state.dvm.miniTopUnit);
    setText("bm-mini-bot", state.dvm.miniBottomUnit);

    // DIFF: differentiate server connection, device connection, stale data and local pause.
    const link = state.connection;
    const status = document.getElementById("scope-link-state");
    if (status) {
      let label;
      let kind;
      if (!link.browserConnected) { label = "SERVER OFFLINE"; kind = "offline"; }
      else if (!link.deviceConnected) { label = "WAITING FOR ESP32"; kind = "waiting"; }
      else if (!link.receiving) { label = "NO RECENT DATA"; kind = "waiting"; }
      else if (state.singlePending) { label = "SINGLE ARMED"; kind = "waiting"; }
      else if (!state.running) { label = "DISPLAY PAUSED"; kind = "waiting"; }
      else { label = "LIVE"; kind = "live"; }
      status.textContent = label;
      status.dataset.state = kind;
      if ((!link.receiving || !link.browserConnected) && state.capture) {
        status.textContent += " · LAST CAPTURE";
      }
    }
    const last = link.lastFrame;
    const capture = state.capture;
    const rate = capture?.sampleRate;
    const observed = capture?.observedRate;
    const formatRate = (v) => Number.isFinite(v) && v > 0 ? (v / 1000).toFixed(2) + " kS/s" : "--";
    setText("scope-device", link.device || capture?.device || "—");
    setText("scope-rate", "Nominal " + formatRate(rate) + " · observed " + formatRate(observed));
    setText("scope-frame-info", capture ? "Frame " + capture.frame + " · " + capture.values.length + " samples" : "No capture");
    setText("scope-loss", "RX " + link.framesReceived + " · rejected " + link.rejectedFrames +
      " · gaps " + link.gapFrames + " · DMA " + (last?.dma_overflows ?? "—") +
      " · queue " + (last?.queue_drops ?? "—") + " · send " + (last?.send_failures ?? "—"));
    const error = document.getElementById("scope-last-error");
    if (error) {
      error.textContent = link.lastError || "";
      error.hidden = !link.lastError;
    }
    const save = document.querySelector('[data-control="save-usb"]');
    if (save) save.disabled = !capture;
    const autoscale = document.querySelector('[data-control="auto-scale"]');
    if (autoscale) autoscale.disabled = !capture;

    // Softkey Menu
    setText("lcd-menu-title", state.softkeys.title);
    const skContainer = document.getElementById("lcd-softkeys");
    if (skContainer && Array.isArray(state.softkeys.items)) {
      const tiles = skContainer.querySelectorAll(".lcd-softkey");
      tiles.forEach((tile, idx) => {
        const item = state.softkeys.items[idx] || { empty: true };
        tile.className = "lcd-softkey";
        if (item.empty) {
          tile.classList.add("empty");
          tile.innerHTML = "";
          return;
        }
        if (item.active) tile.classList.add("active");
        if (item.disabled) tile.classList.add("disabled");

        let html = `<div class="sk-label">${item.label || ""}</div>`;
        if (item.checkbox) {
          html += `<div class="sk-checkbox${item.checked ? " checked" : ""}"></div>`;
        } else if (item.value !== undefined) {
          let iconHtml = "";
          if (item.icon === "dvm") iconHtml = `<span class="sk-dvm-icon"></span>`;
          if (item.icon === "cycle") iconHtml = `<span class="sk-arrow">↻</span>`;
          html += `<div class="sk-value">${iconHtml}${item.value}</div>`;
        }
        tile.innerHTML = html;
      });
    }

    // Bottom Measurement Bar
    const measList = document.getElementById("bm-meas-list");
    if (measList && Array.isArray(state.measurements)) {
      measList.innerHTML = state.measurements
        .map(
          (m) => `
          <div class="bm-meas-item">
            <span class="bm-meas-name">${m.name}</span>
            <span class="bm-meas-val">${m.value}</span>
          </div>`
        )
        .join("");
    }

    // Hardware Button Backlights
    const runBtn = document.getElementById("btn-run-stop");
    if (runBtn) {
      runBtn.classList.toggle("is-running", state.running);
      runBtn.classList.toggle("is-stopped", !state.running);
    }
    const ch1Btn = document.getElementById("btn-ch1");
    const ch2Btn = document.getElementById("btn-ch2");
    const ch2Bar = document.getElementById("btn-ch2-bar");
    const mathBtn = document.getElementById("btn-math");

    if (ch1Btn) ch1Btn.classList.toggle("is-active", state.channels[1].enabled);
    if (ch2Btn) ch2Btn.classList.toggle("is-active", state.channels[2].enabled);
    if (ch2Bar) ch2Bar.classList.toggle("is-active", state.channels[2].enabled);
    if (mathBtn) mathBtn.classList.toggle("is-active", state.math.enabled);
  }

  function updateAll() {
    syncDom(api.getStateRef());
    renderCanvas();
  }

  // DIFF: coalesce rapid frames to one browser paint.
  let paintPending = false;
  api.onStateChange(() => {
    if (paintPending) return;
    paintPending = true;
    global.requestAnimationFrame(() => {
      paintPending = false;
      updateAll();
    });
  });

  global.addEventListener("resize", renderCanvas);
  global.addEventListener("DOMContentLoaded", updateAll);
  if (document.readyState !== "loading") {
    updateAll();
  }
})(window);
