/**
 * Front-Panel Controls, Rotary Knobs, Softkey Bindings, and Viewport Scaling
 * DIFF: controls operate on the received ESP32 frame.
 */
(function (global) {
  "use strict";

  const api = global.OscilloscopeAPI;

  const SCALE_STEPS = [
    { text: "50mV/", val: 0.05 },
    { text: "100mV/", val: 0.1 },
    { text: "200mV/", val: 0.2 },
    { text: "500mV/", val: 0.5 },
    { text: "1.00V/", val: 1.0 },
    { text: "2.00V/", val: 2.0 },
    { text: "5.00V/", val: 5.0 }
  ];

  const TIMEBASE_STEPS = [
    { text: "50.0µs/", val: 50e-6 },
    { text: "100.0µs/", val: 100e-6 },
    { text: "200.0µs/", val: 200e-6 },
    { text: "500.0µs/", val: 500e-6 },
    { text: "1.00ms/", val: 1e-3 },
    { text: "2.00ms/", val: 2e-3 },
    // DIFF: wider timebase for slow signals.
    { text: "5.00ms/", val: 5e-3 },
    { text: "10.0ms/", val: 10e-3 }
  ];

  function fitAssemblyToViewport() {
    const assembly = document.getElementById("scope-assembly");
    if (!assembly) return;
    const vw = global.innerWidth - 24;
    const vh = global.innerHeight - 24;
    const naturalW = 1180;
    const naturalH = assembly.offsetHeight || 610;
    const scale = Math.min(vw / naturalW, vh / naturalH, 1.15);
    assembly.style.transform = `scale(${Math.max(scale, 0.35)})`;
  }

  function stepIndex(steps, currentVal, delta) {
    let bestIdx = 0;
    let bestDiff = Infinity;
    steps.forEach((s, i) => {
      const diff = Math.abs(s.val - currentVal);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    });
    const nextIdx = Math.max(0, Math.min(steps.length - 1, bestIdx + delta));
    return steps[nextIdx];
  }

  function formatSeconds(sec) {
    if (Math.abs(sec) < 1e-9) return "0.0s";
    if (Math.abs(sec) < 1e-3) return `${(sec * 1e6).toFixed(0)}µs`;
    return `${(sec * 1e3).toFixed(2)}ms`;
  }

  function formatVolts(v) {
    if (Math.abs(v) < 1) return `${(v * 1000).toFixed(1)}mV`;
    return `${v.toFixed(2)}V`;
  }

  function handleSoftkeyTrigger(index) {
    const state = api.getStateRef();
    const item = state.softkeys.items[index];
    api.emit({ type: "softkey", index, item: item || null });

    if (!item || item.empty || item.disabled) return;

    // DIFF: one ADC channel, functional DVM controls.
    if (item.label === "Transparent") {
      const next = !item.checked;
      item.checked = next;
      api.setState({ dvm: { transparent: next } });
    } else if (item.label === "Mode") {
      api.cycleDvmMode();
    } else if (item.label === "Features") {
      api.setDvm({ visible: !state.dvm.visible });
    }
  }

  // DIFF: fit the displayed voltage range and approximately two periods.
  function autoScale() {
    const c = api.getStateRef().capture;
    if (!c) return;
    const m = c.metrics;
    const midpoint = (m.min + m.max) / 2;
    const step = SCALE_STEPS.find((s) => s.val >= Math.max(0.05, m.vpp / 6, Math.abs(midpoint) / 3.5))
      || SCALE_STEPS[SCALE_STEPS.length - 1];
    const span = c.times[c.times.length - 1] - c.times[0];
    const preferred = (m.frequency ? Math.min(span, 2 / m.frequency) : span) / 10;
    const horizontal = TIMEBASE_STEPS.reduce((best, s) =>
      Math.abs(s.val - preferred) < Math.abs(best.val - preferred) ? s : best);
    api.setState({
      channels: { 1: { enabled: true, voltsPerDiv: step.val, scaleText: step.text,
        offsetDiv: Math.max(-3.5, Math.min(3.5, -midpoint / step.val)) } },
      timebase: { scaleSecPerDiv: horizontal.val, scaleText: horizontal.text, positionSec: 0, positionText: "0.0s" },
      trigger: { levelVolts: midpoint, levelText: formatVolts(midpoint) }
    });
  }

  function handleButtonAction(control) {
    api.emit({ type: "button", control });

    const state = api.getStateRef();
    switch (control) {
      // DIFF: frame freeze, one-shot, auto fit, and CSV export are browser-side.
      case "single":
        api.captureNext();
        break;
      case "auto-scale":
        autoScale();
        break;
      case "save-usb":
        api.downloadCapture();
        break;
      case "run-stop":
        api.setState({ running: !state.running });
        break;
      case "ch1":
        api.setState({ channels: { 1: { enabled: !state.channels[1].enabled } } });
        break;
      case "ch2":
      case "ch2-indicator":
        // DIFF: CH2 is unavailable without a real second input.
        if (state.waveforms.ch2) api.setState({ channels: { 2: { enabled: !state.channels[2].enabled } } });
        break;
      case "math":
        // DIFF: do not display invented math traces.
        if (state.waveforms.math) api.setState({ math: { enabled: !state.math.enabled } });
        break;
      case "default-setup":
        api.resetState();
        break;
      case "intensity": {
        const led = document.querySelector('[data-control="intensity"]');
        if (led) led.classList.toggle("is-lit");
        break;
      }
      default:
        if (control && control.startsWith("softkey-")) {
          const idx = Number(control.replace("softkey-", ""));
          if (!Number.isNaN(idx)) handleSoftkeyTrigger(idx);
        }
    }
  }

  function handleKnobTurn(knobId, delta) {
    api.emit({ type: "knob_turn", knob: knobId, delta });

    const state = api.getStateRef();
    switch (knobId) {
      case "timebase": {
        const next = stepIndex(TIMEBASE_STEPS, state.timebase.scaleSecPerDiv, delta > 0 ? 1 : -1);
        api.setState({ timebase: { scaleSecPerDiv: next.val, scaleText: next.text } });
        break;
      }
      case "horiz-pos": {
        const nextPos = state.timebase.positionSec + delta * (state.timebase.scaleSecPerDiv * 0.1);
        api.setState({ timebase: { positionSec: nextPos, positionText: formatSeconds(nextPos) } });
        break;
      }
      case "ch1-scale": {
        const next = stepIndex(SCALE_STEPS, state.channels[1].voltsPerDiv, delta > 0 ? 1 : -1);
        api.setState({ channels: { 1: { voltsPerDiv: next.val, scaleText: next.text } } });
        break;
      }
      case "ch2-scale": {
        const next = stepIndex(SCALE_STEPS, state.channels[2].voltsPerDiv, delta > 0 ? 1 : -1);
        api.setState({ channels: { 2: { voltsPerDiv: next.val, scaleText: next.text } } });
        break;
      }
      case "ch1-pos": {
        const nextOff = Math.max(-3.5, Math.min(3.5, state.channels[1].offsetDiv + delta * 0.15));
        api.setState({ channels: { 1: { offsetDiv: nextOff } } });
        break;
      }
      case "ch2-pos": {
        const nextOff = Math.max(-3.5, Math.min(3.5, state.channels[2].offsetDiv + delta * 0.15));
        api.setState({ channels: { 2: { offsetDiv: nextOff } } });
        break;
      }
      case "trig-level": {
        const nextLvl = state.trigger.levelVolts + delta * 0.02;
        api.setState({ trigger: { levelVolts: nextLvl, levelText: formatVolts(nextLvl) } });
        break;
      }
    }
  }

  function handleKnobPush(pushId) {
    api.emit({ type: "knob_push", control: pushId });

    switch (pushId) {
      case "horiz-zero":
        api.setState({ timebase: { positionSec: 0, positionText: "0.0s" } });
        break;
      case "ch1-zero":
        api.setState({ channels: { 1: { offsetDiv: 0 } } });
        break;
      case "ch2-zero":
        api.setState({ channels: { 2: { offsetDiv: 0 } } });
        break;
      // DIFF: use the actual captured voltage midpoint for the software trigger.
      case "trig-50": {
        const m = api.getStateRef().capture?.metrics;
        const v = m ? (m.min + m.max) / 2 : 1.65;
        api.setState({ trigger: { levelVolts: v, levelText: formatVolts(v) } });
        break;
      }
    }
  }

  function bindKnobs() {
    const knobs = document.querySelectorAll(".rotary-knob");
    knobs.forEach((knob) => {
      // DIFF: skip unavailable CH2 rotary controls.
      if (knob.disabled) return;
      let angle = 0;
      const cap = knob.querySelector(".knob-cap");
      const knobId = knob.dataset.knob;
      const pushId = knob.dataset.push;

      const rotateVisual = (delta) => {
        angle += delta * 18;
        if (cap) cap.style.transform = `rotate(${angle}deg)`;
      };

      knob.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          const delta = e.deltaY < 0 ? 1 : -1;
          rotateVisual(delta);
          handleKnobTurn(knobId, delta);
        },
        { passive: false }
      );

      let dragging = false;
      let moved = false;
      let lastY = 0;

      knob.addEventListener("pointerdown", (e) => {
        dragging = true;
        moved = false;
        lastY = e.clientY;
        knob.setPointerCapture(e.pointerId);
      });

      knob.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const dy = lastY - e.clientY;
        if (Math.abs(dy) >= 8) {
          moved = true;
          const steps = Math.trunc(dy / 8);
          lastY -= steps * 8;
          rotateVisual(steps);
          handleKnobTurn(knobId, steps);
        }
      });

      knob.addEventListener("pointerup", () => {
        if (dragging && !moved && pushId) {
          handleKnobPush(pushId);
        }
        dragging = false;
      });
    });
  }

  function bindButtons() {
    document.querySelectorAll("[data-control]").forEach((btn) => {
      btn.addEventListener("click", () => {
        handleButtonAction(btn.dataset.control);
      });
    });

    document.querySelectorAll(".lcd-softkey").forEach((tile) => {
      tile.addEventListener("click", () => {
        const idx = Number(tile.dataset.softkey);
        if (!Number.isNaN(idx)) handleSoftkeyTrigger(idx);
      });
    });
  }

  function init() {
    fitAssemblyToViewport();
    bindButtons();
    bindKnobs();
  }

  global.addEventListener("resize", fitAssemblyToViewport);
  global.addEventListener("DOMContentLoaded", init);
  if (document.readyState !== "loading") {
    init();
  }
})(window);
