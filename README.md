# Keysight EDUX1052A Oscilloscope UI

A pixel-accurate, frontend-only web UI replicating the **Keysight EDUX1052A InfiniiVision Digital Storage Oscilloscope** (`50 MHz`, `1 GSa/s`) front panel, built to connect cleanly to any custom backend.

## Features

- **Authentic Front Panel**: Matte-black recessed LCD bezel, `KEYSIGHT EDUX1052A` / `MEGAZoom InfiniiVision` header, physical `Back` + 6 softkey buttons, and bottom BNC apron (`Gen Out`, `1`, `2`, `Ext Trig`, `Demo / Probe Comp`, USB port, and power switch).
- **High-DPI LCD Display**: 10×8 graticule with center crosshair sub-ticks, dashed trigger & horizontal reference lines, channel markers, phosphor-glow CH1 (yellow) and CH2 (green) waveforms, floating DVM overlay, `Analyze` softkey menu, and bottom measurement bar.
- **Interactive Controls**:
  - **Rotary Knobs**: Scroll with mouse wheel or click-and-drag vertically to turn; click to push (`Push Fine`, `Push Zero`, `Push to Select`, `Push for 50%`).
  - **Backlit Hardware Buttons**: `Run / Stop` (green/red), `1`, `2`, `Math`, `Intensity` LED, plus all `Measure`, `Horizontal`, `Vertical`, and `Trigger` controls.
- **Zero-Dependency Frontend**: Pure HTML, CSS, and vanilla JavaScript — ready for WebSocket, REST, Electron, or PyWebView backends.

## Quick Start

Open `index.html` directly in your browser, or serve the folder locally:

```powershell
python -m http.server 8080
```

Then open `http://localhost:8080` in your browser.

## Project Structure

- `index.html` — Front-panel markup
- `styles.css` — Hardware chassis, LCD, knobs, backlit buttons, and BNC styling
- `oscilloscope-api.js` — `window.OscilloscopeAPI` bridge and optional WebSocket client
- `display.js` — High-DPI `<canvas>` waveform/graticule renderer and LCD DOM sync
- `controls.js` — Button, softkey, rotary knob, and responsive viewport scaling bindings

## Backend Integration

### JavaScript API (`window.OscilloscopeAPI`)

Listen to all user interactions on the front panel:

```js
window.OscilloscopeAPI.onEvent((evt) => {
  // evt.type: "button" | "softkey" | "knob_turn" | "knob_push"
  console.log("UI Event:", evt);
});
```

Push live data from your backend to the UI:

```js
// Update waveform traces (arrays of voltage samples)
window.OscilloscopeAPI.setWaveforms({
  ch1: floatArrayOfVolts,
  ch2: floatArrayOfVolts,
  math: null
});

// Update bottom measurement bar
window.OscilloscopeAPI.setMeasurements([
  { name: "Freq(1):", value: "1.0001kHz" },
  { name: "Pk-Pk(1):", value: "2.59V" },
  { name: "Phase(1→2):", value: "91.79°" }
]);

// Update floating DVM overlay
window.OscilloscopeAPI.setDvm({
  visible: true,
  transparent: false,
  digits: "1.00",
  modeLabel: "Frequency",
  unit: "kHz",
  subValue: "999.98Hz"
});

// Update on-screen softkey menu
window.OscilloscopeAPI.setSoftkeys("Analyze", [
  { label: "Features", value: "DVM", active: true, icon: "dvm" },
  { label: "Source", value: "1" },
  { label: "Mode", value: "Frequency", icon: "cycle" },
  { label: "Transparent", checkbox: true, checked: false },
  { label: "Auto Range", checkbox: true, checked: false, disabled: true },
  { empty: true }
]);
```

### WebSocket Protocol

Connect automatically by passing `?ws=ws://localhost:8765` in the URL, or call:

```js
window.OscilloscopeAPI.connectWebSocket("ws://localhost:8765");
```

- **Outbound (UI → Backend)**: `{ "type": "ui_event", "event": { ... } }`
- **Inbound (Backend → UI)**: JSON objects with `"type"` set to `"state"`, `"waveforms"`, `"measurements"`, `"dvm"`, or `"softkeys"`.

## Author

- **mayimhamid**
