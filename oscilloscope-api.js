/**
 * Frontend-to-Backend Integration Bridge for the Keysight EDUX1052A UI.
 *
 * Exposes `window.OscilloscopeAPI` so any backend (WebSocket, REST poller,
 * Electron IPC, PyWebView, etc.) can push waveforms, measurements, DVM values,
 * softkey menus, and channel/timebase/trigger state, while listening to every
 * physical button press, softkey click, and rotary knob turn/push.
 */
(function (global) {
  "use strict";

  const DEFAULT_STATE = {
    running: true,
    acqMode: "Auto",
    timebase: {
      scaleText: "200.0µs/",
      scaleSecPerDiv: 200e-6,
      positionText: "0.0s",
      positionSec: 0,
      fine: false
    },
    channels: {
      1: {
        enabled: true,
        scaleText: "500mV/",
        voltsPerDiv: 0.5,
        offsetDiv: 0,
        fine: false,
        coupling: "DC",
        color: "#f2e84b"
      },
      2: {
        enabled: true,
        scaleText: "500mV/",
        voltsPerDiv: 0.5,
        offsetDiv: -0.65,
        fine: false,
        coupling: "DC",
        color: "#28e03b"
      }
    },
    math: {
      enabled: false
    },
    trigger: {
      source: "1",
      edge: "rising",
      levelText: "-20.0mV",
      levelVolts: -0.02
    },
    dvm: {
      visible: true,
      transparent: false,
      digits: "1.00",
      modeLabel: "Frequency",
      unit: "kHz",
      subLabel: "Frequency:",
      subValue: "999.98Hz",
      miniDigits: "1.00",
      miniTopUnit: "Hz",
      miniBottomUnit: "k"
    },
    measurements: [
      { name: "Freq(1):", value: "1.0001kHz" },
      { name: "Pk-Pk(1):", value: "2.59V" },
      { name: "Phase(1→2):", value: "91.79°" }
    ],
    softkeys: {
      title: "Analyze",
      items: [
        { label: "Features", value: "DVM", active: true, icon: "dvm" },
        { label: "Source", value: "1", active: false },
        { label: "Mode", value: "Frequency", active: false, icon: "cycle" },
        { label: "Transparent", checkbox: true, checked: false },
        { label: "Auto Range", checkbox: true, checked: false, disabled: true },
        { empty: true }
      ]
    },
    waveforms: {
      ch1: null, // Optional array of normalized/volt samples; null uses built-in photo preview
      ch2: null,
      math: null
    }
  };

  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function deepMerge(target, source) {
    if (!source || typeof source !== "object") return target;
    for (const key of Object.keys(source)) {
      const val = source[key];
      if (Array.isArray(val)) {
        target[key] = val.slice();
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        if (!target[key] || typeof target[key] !== "object") {
          target[key] = {};
        }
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

  function notifyState() {
    for (const fn of stateListeners) {
      try {
        fn(state);
      } catch (err) {
        console.error("[OscilloscopeAPI] state listener error:", err);
      }
    }
  }

  const api = {
    getState() {
      return deepClone(state);
    },

    getStateRef() {
      return state;
    },

    setState(partial) {
      deepMerge(state, partial);
      notifyState();
    },

    resetState() {
      const fresh = deepClone(DEFAULT_STATE);
      for (const key of Object.keys(state)) {
        delete state[key];
      }
      Object.assign(state, fresh);
      notifyState();
    },

    setWaveforms(waveforms) {
      if (!waveforms || typeof waveforms !== "object") return;
      if ("ch1" in waveforms) state.waveforms.ch1 = waveforms.ch1;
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

    onStateChange(fn) {
      if (typeof fn === "function") {
        stateListeners.add(fn);
        return () => stateListeners.delete(fn);
      }
      return () => {};
    },

    onEvent(fn) {
      if (typeof fn === "function") {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      }
      return () => {};
    },

    emit(event) {
      const payload = Object.assign({ timestamp: Date.now() }, event);
      for (const fn of eventListeners) {
        try {
          fn(payload);
        } catch (err) {
          console.error("[OscilloscopeAPI] event listener error:", err);
        }
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "ui_event", event: payload }));
        } catch (err) {
          console.error("[OscilloscopeAPI] WebSocket send error:", err);
        }
      }
      global.dispatchEvent(new CustomEvent("oscilloscope:event", { detail: payload }));
    },

    connectWebSocket(url) {
      if (!url) return null;
      if (ws) {
        try { ws.close(); } catch (_) {}
      }
      ws = new WebSocket(url);
      ws.addEventListener("message", (msg) => {
        try {
          const data = JSON.parse(msg.data);
          if (!data || typeof data !== "object") return;
          switch (data.type) {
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
      return ws;
    }
  };

  global.OscilloscopeAPI = api;

  // Auto-connect if ?ws=ws://... is present in URL
  try {
    const params = new URLSearchParams(global.location.search);
    const wsUrl = params.get("ws");
    if (wsUrl) {
      api.connectWebSocket(wsUrl);
    }
  } catch (_) {}
})(window);
