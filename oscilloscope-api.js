/**
 * Frontend integration bridge for the ESP32 Scope.
 * DIFF: live capture, firmware packet conversion, measurements, and automatic
 * connection to the laptop backend. Existing public API methods are retained.
 */
(function (global) {
  "use strict";

  // DIFF: meaningful defaults for one real ADC channel and a 100 Hz test signal.
  const DEFAULT_STATE = {
    running: true,
    singlePending: false,
    acqMode: "Auto",
    timebase: {
      scaleText: "2.00ms/",
      scaleSecPerDiv: 2e-3,
      positionText: "0.0s",
      positionSec: 0,
      fine: false
    },
    channels: {
      1: {
        enabled: true,
        scaleText: "1.00V/",
        voltsPerDiv: 1,
        offsetDiv: -1.5,
        fine: false,
        coupling: "DC",
        color: "#f2e84b"
      },
      2: {
        enabled: false,
        scaleText: "500mV/",
        voltsPerDiv: 0.5,
        offsetDiv: -0.65,
        fine: false,
        coupling: "DC",
        color: "#28e03b"
      }
    },
    math: { enabled: false },
    trigger: {
      source: "1",
      edge: "rising",
      levelText: "1.65V",
      levelVolts: 1.65
    },
    dvm: {
      visible: true,
      transparent: false,
      digits: "--",
      modeLabel: "Frequency",
      unit: "Hz",
      subLabel: "Frequency:",
      subValue: "--",
      miniDigits: "--",
      miniTopUnit: "Hz",
      miniBottomUnit: ""
    },
    measurements: [
      { name: "Freq(1):", value: "--" },
      { name: "Pk-Pk(1):", value: "--" },
      { name: "RMS(1):", value: "--" },
      { name: "Avg(1):", value: "--" }
    ],
    softkeys: {
      title: "Analyze",
      items: [
        { label: "Features", value: "DVM", active: true, icon: "dvm" },
        { label: "Source", value: "1", disabled: true },
        { label: "Mode", value: "Frequency", icon: "cycle" },
        { label: "Transparent", checkbox: true, checked: false },
        { label: "Auto Range", checkbox: true, checked: false, disabled: true },
        { empty: true }
      ]
    },
    // DIFF: no synthetic waveforms or measurements in live mode.
    waveforms: { ch1: null, ch2: null, math: null },
    capture: null,
    connection: {
      browserConnected: false,
      deviceConnected: false,
      receiving: false,
      device: null,
      framesReceived: 0,
      rejectedFrames: 0,
      lastFrameAt: null,
      lastFrame: null,
      lastError: "",
      endpoint: "",
      gapFrames: 0
    }
  };

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function deepMerge(target, source) {
    if (!source || typeof source !== "object") return target;
    for (const key of Object.keys(source)) {
      // DIFF: do not merge object prototype keys received from a socket.
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      const val = source[key];
      if (Array.isArray(val)) {
        target[key] = val.slice();
      } else if (val && typeof val === "object") {
        if (!target[key] || typeof target[key] !== "object") target[key] = {};
        deepMerge(target[key], val);
      } else {
        target[key] = val;
      }
    }
    return target;
  }

  const state = deepClone(DEFAULT_STATE);
  const stateListeners = new Set();
  const eventListeners = new Set();
  let ws = null;
  let reconnectTimer = null;
  let desiredUrl = null;
  let latestCapture = null;

  function notifyState() {
    for (const fn of stateListeners) {
      try { fn(state); }
      catch (err) { console.error("[OscilloscopeAPI] state listener error:", err); }
    }
  }

  // DIFF: measurements use the received samples and their provided timebase,
  // not the preexisting demonstration values.
  function measure(values, times) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let sumSquares = 0;
    for (const v of values) {
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
      sumSquares += v * v;
    }
    const vpp = max - min;
    const edges = [];
    const low = min + vpp * 0.3;
    const high = min + vpp * 0.7;
    let armed = false;

    if (vpp > 0.05) {
      for (let i = 0; i < values.length; i++) {
        if (values[i] <= low) armed = true;
        if (armed && values[i] >= high && i > 0) {
          const dv = values[i] - values[i - 1];
          const fraction = dv > 0 ? Math.max(0, Math.min(1, (high - values[i - 1]) / dv)) : 1;
          edges.push(times[i - 1] + fraction * (times[i] - times[i - 1]));
          armed = false;
        }
      }
    }

    let frequency = null;
    if (edges.length >= 2) {
      const periods = edges.slice(1).map((edge, i) => edge - edges[i]);
      const mean = periods.reduce((total, period) => total + period, 0) / periods.length;
      // Suppress obvious frequency estimates from strongly irregular edges.
      if (mean > 0 && periods.every((period) => Math.abs(period - mean) <= mean * 0.3)) {
        frequency = 1 / mean;
      }
    }
    return {
      min, max, vpp, frequency,
      rms: Math.sqrt(sumSquares / values.length),
      average: sum / values.length
    };
  }

  function voltage(v) {
    return Number.isFinite(v) ? v.toFixed(3) + "V" : "--";
  }
  function freqParts(hz) {
    if (!Number.isFinite(hz)) return ["--", "Hz"];
    return hz >= 1000 ? [(hz / 1000).toFixed(3), "kHz"] : [hz.toFixed(2), "Hz"];
  }
  function frequencyText(hz) {
    const [digits, unit] = freqParts(hz);
    return digits === "--" ? "--" : digits + unit;
  }

  const DVM_MODES = ["Frequency", "Pk-Pk", "RMS", "Average", "Minimum", "Maximum"];

  function updateDvmForCapture(capture) {
    const m = capture?.metrics;
    const mode = DVM_MODES.includes(state.dvm.modeLabel) ? state.dvm.modeLabel : "Frequency";
    let digits = "--";
    let unit = "V";
    if (mode === "Frequency") {
      [digits, unit] = freqParts(m?.frequency);
    } else {
      const key = { "Pk-Pk": "vpp", RMS: "rms", Average: "average", Minimum: "min", Maximum: "max" }[mode];
      if (m && Number.isFinite(m[key])) digits = m[key].toFixed(3);
    }
    Object.assign(state.dvm, {
      modeLabel: mode,
      digits,
      unit,
      subLabel: "Frequency:",
      subValue: frequencyText(m?.frequency),
      miniDigits: digits,
      miniTopUnit: unit,
      miniBottomUnit: ""
    });
    if (state.softkeys.items[2]?.label === "Mode") state.softkeys.items[2].value = mode;
  }

  function applyCapture(capture) {
    if (!capture) return;
    state.capture = capture;
    state.waveforms.ch1 = capture.values;
    state.waveforms.ch2 = null;
    state.waveforms.math = null;
    state.measurements = [
      { name: "Freq(1):", value: frequencyText(capture.metrics.frequency) },
      { name: "Pk-Pk(1):", value: voltage(capture.metrics.vpp) },
      { name: "RMS(1):", value: voltage(capture.metrics.rms) },
      { name: "Avg(1):", value: voltage(capture.metrics.average) }
    ];
    updateDvmForCapture(capture);
  }

  // DIFF: firmware t[] is microseconds, v[] is calibrated input millivolts.
  // Do not multiply the voltage divider gain again in the browser.
  function acceptScopeFrame(message) {
    const f = message.payload;
    if (!f || f.channel !== 1 || !Array.isArray(f.t) || !Array.isArray(f.v) ||
        f.t.length < 2 || f.t.length !== f.v.length || f.sample_count !== f.v.length ||
        !f.t.every((t, i) => Number.isFinite(t) && (i === 0 || t > f.t[i - 1])) ||
        !f.v.every(Number.isFinite)) return;
    const origin = f.t[0];
    const times = f.t.map((t) => (t - origin) / 1e6);
    const values = f.v.map((mv) => mv / 1000);

    const before = latestCapture;
    if (before && before.device === f.device && before.streamId === f.stream_id &&
        f.frame > before.frame + 1) {
      state.connection.gapFrames += f.frame - before.frame - 1;
    }

    latestCapture = {
      device: f.device,
      frame: f.frame,
      streamId: f.stream_id,
      frameStartUs: f.frame_start_us,
      sampleRate: f.sample_rate,
      observedRate: f.observed_sample_rate,
      timing: f.timing,
      receivedAt: message.receivedAt,
      times,
      values,
      raw: Array.isArray(f.raw) ? f.raw.slice() : null,
      metrics: measure(values, times)
    };

    Object.assign(state.connection, {
      deviceConnected: true,
      receiving: true,
      device: f.device,
      lastFrameAt: message.receivedAt,
      framesReceived: message.framesReceived ?? state.connection.framesReceived,
      rejectedFrames: message.rejectedFrames ?? state.connection.rejectedFrames,
      lastError: "",
      lastFrame: {
        frame: f.frame, stream_id: f.stream_id, sample_count: f.sample_count,
        sample_rate: f.sample_rate, observed_sample_rate: f.observed_sample_rate,
        dma_overflows: f.dma_overflows, queue_drops: f.queue_drops, send_failures: f.send_failures
      }
    });

    // DIFF: preserve the displayed capture while STOP is active; Single
    // acquires exactly the next delivered frame and then freezes again.
    if (state.running || state.singlePending) {
      applyCapture(latestCapture);
      if (state.singlePending) {
        state.singlePending = false;
        state.running = false;
      }
    }
    notifyState();
  }

  // DIFF: open a persistent browser WebSocket with automatic reconnection.
  function openSocket(url) {
    clearTimeout(reconnectTimer);
    const previous = ws;
    ws = null;
    if (previous) previous.close();
    let socket;
    try { socket = new WebSocket(url); }
    catch (err) {
      state.connection.lastError = String(err.message);
      notifyState();
      return null;
    }
    ws = socket;
    state.connection.endpoint = url;
    state.connection.browserConnected = false;
    state.connection.deviceConnected = false;
    state.connection.receiving = false;

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      state.connection.browserConnected = true;
      state.connection.lastError = "";
      notifyState();
    });
    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      state.connection.browserConnected = false;
      state.connection.deviceConnected = false;
      state.connection.receiving = false;
      notifyState();
      if (desiredUrl === url) {
        reconnectTimer = setTimeout(() => {
          if (desiredUrl === url && ws === socket) openSocket(url);
        }, 1500);
      }
    });
    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      state.connection.lastError = "WebSocket connection failed";
      notifyState();
    });
    socket.addEventListener("message", (msg) => {
      if (ws !== socket) return;
      try {
        const data = JSON.parse(msg.data);
        if (!data || typeof data !== "object") return;
        switch (data.type) {
          case "scope_frame":
            acceptScopeFrame(data);
            break;
          case "bridge_status":
            if (data.payload && typeof data.payload === "object") {
              Object.assign(state.connection, data.payload, { browserConnected: true });
              notifyState();
            }
            break;
          case "state":
            api.setState(data.payload || data.state || {});
            break;
          case "waveforms":
            api.setWaveforms(data.payload || data.waveforms || data);
            break;
          case "measurements":
            api.setMeasurements(data.payload || data.measurements || []);
            break;
          case "dvm":
            api.setDvm(data.payload || data.dvm || {});
            break;
          case "softkeys":
            api.setSoftkeys(data.title, data.items);
            break;
          default:
            if (data.state) api.setState(data.state);
        }
      } catch (err) {
        console.error("[OscilloscopeAPI] invalid WS message:", err);
      }
    });
    notifyState();
    return socket;
  }

  const api = {
    getState() { return deepClone(state); },
    getStateRef() { return state; },

    setState(partial) {
      // DIFF: resuming uses the most recent real frame, rather than a demo.
      const wasRunning = state.running;
      deepMerge(state, partial);
      if (!wasRunning && state.running) {
        state.singlePending = false;
        applyCapture(latestCapture);
      }
      notifyState();
    },

    resetState() {
      // DIFF: keep the network connection and newest real capture on reset.
      const connection = state.connection;
      const fresh = deepClone(DEFAULT_STATE);
      for (const key of Object.keys(state)) delete state[key];
      Object.assign(state, fresh, { connection });
      applyCapture(latestCapture);
      notifyState();
    },

    setWaveforms(waveforms) {
      if (!waveforms || typeof waveforms !== "object" || !state.running) return;
      if ("ch1" in waveforms) {
        state.capture = null;
        state.waveforms.ch1 = waveforms.ch1;
      }
      if ("ch2" in waveforms) state.waveforms.ch2 = waveforms.ch2;
      if ("math" in waveforms) state.waveforms.math = waveforms.math;
      notifyState();
    },

    setMeasurements(list) {
      if (!Array.isArray(list)) return;
      state.measurements = list.slice(0, 4);
      notifyState();
    },
    setDvm(dvmState) {
      if (!dvmState || typeof dvmState !== "object") return;
      deepMerge(state.dvm, dvmState);
      notifyState();
    },
    setSoftkeys(title, items) {
      if (typeof title === "string") state.softkeys.title = title;
      if (Array.isArray(items)) state.softkeys.items = items.slice(0, 6);
      notifyState();
    },

    // DIFF: useful local controls for the single-channel receiver.
    captureNext() {
      state.running = false;
      state.singlePending = true;
      notifyState();
    },
    cycleDvmMode() {
      state.dvm.modeLabel = DVM_MODES[(DVM_MODES.indexOf(state.dvm.modeLabel) + 1) % DVM_MODES.length];
      updateDvmForCapture(state.capture);
      notifyState();
    },
    downloadCapture() {
      const c = state.capture;
      if (!c) return false;
      const columns = c.raw ? "time_us,voltage_v,raw_adc" : "time_us,voltage_v";
      const rows = c.values.map((v, i) => {
        const row = (c.times[i] * 1e6).toFixed(3) + "," + v.toFixed(6);
        return c.raw ? row + "," + c.raw[i] : row;
      });
      const blob = new Blob([columns + "\n" + rows.join("\n") + "\n"], { type: "text/csv;charset=utf-8" });
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = "esp32-capture-" + c.frame + ".csv";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      return true;
    },

    onStateChange(fn) {
      if (typeof fn !== "function") return () => {};
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    onEvent(fn) {
      if (typeof fn !== "function") return () => {};
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },

    emit(event) {
      const payload = Object.assign({ timestamp: Date.now() }, event);
      for (const fn of eventListeners) {
        try { fn(payload); }
        catch (err) { console.error("[OscilloscopeAPI] event listener error:", err); }
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: "ui_event", event: payload })); }
        catch (err) { console.error("[OscilloscopeAPI] WebSocket send error:", err); }
      }
      global.dispatchEvent(new CustomEvent("oscilloscope:event", { detail: payload }));
    },
    connectWebSocket(url) {
      if (!url) return null;
      desiredUrl = url;
      return openSocket(url);
    },
    disconnectWebSocket() {
      desiredUrl = null;
      clearTimeout(reconnectTimer);
      if (ws) ws.close();
    }
  };

  global.OscilloscopeAPI = api;

  // DIFF: default to the same laptop URL, no hard-coded browser IP.
  // The existing ?ws= override remains available for development.
  try {
    const params = new URLSearchParams(global.location.search);
    const override = params.get("ws");
    if (override) {
      api.connectWebSocket(override);
    } else if (global.location.protocol === "http:" || global.location.protocol === "https:") {
      const protocol = global.location.protocol === "https:" ? "wss:" : "ws:";
      api.connectWebSocket(protocol + "//" + global.location.host + "/ui");
    } else {
      state.connection.lastError = "Open the page through npm start / http://localhost:8082";
    }
  } catch (err) {
    state.connection.lastError = String(err.message);
  }
})(window);
