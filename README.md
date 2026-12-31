# Keysight EDUX1052A Oscilloscope UI (Frontend Only)

A frontend-only UI replicating the **Keysight EDUX1052A InfiniiVision Digital Storage Oscilloscope** front panel, designed to connect to any backend of your choice.

## Files

- `index.html` — Front-panel markup (header, recessed LCD, softkeys, control panel, BNC apron, rubber feet)
- `styles.css` — Hardware styling, rotary knobs, glowing backlit buttons, and BNC connectors
- `oscilloscope-api.js` — `window.OscilloscopeAPI` bridge and optional WebSocket client
- `display.js` — High-DPI `<canvas>` graticule/waveform renderer and LCD DOM sync
- `controls.js` — Button, softkey, and rotary knob (wheel, drag, click-push) bindings

## Running

Open `index.html` directly in any modern browser, or serve the directory with any static server:

```powershell
python -m http.server 8080
```

## Connecting a Backend

### 1. Direct JavaScript API (`window.OscilloscopeAPI`)

Listen to front-panel user interactions:

```js
window.OscilloscopeAPI.onEvent((evt) => {
  // evt.type: "button" | "softkey" | "knob_turn" | "knob_push"
  console.log("UI Event:", evt);
});
```

Push waveform samples and state updates from your backend:

```js
window.OscilloscopeAPI.setWaveforms({
  ch1: floatArrayOfVolts,
  ch2: floatArrayOfVolts
});

window.OscilloscopeAPI.setMeasurements([
  { name: "Freq(1):", value: "1.0001kHz" },
  { name: "Pk-Pk(1):", value: "2.59V" },
  { name: "Phase(1→2):", value: "91.79°" }
]);

window.OscilloscopeAPI.setDvm({
  digits: "1.00",
  modeLabel: "Frequency",
  unit: "kHz",
  subValue: "999.98Hz"
});
```

### 2. WebSocket Connection

Pass `?ws=ws://localhost:8765` in the URL or call `window.OscilloscopeAPI.connectWebSocket("ws://localhost:8765")`.
The UI sends `{ "type": "ui_event", "event": { ... } }` and accepts incoming JSON messages with `type` set to `"state"`, `"waveforms"`, `"measurements"`, `"dvm"`, or `"softkeys"`.
