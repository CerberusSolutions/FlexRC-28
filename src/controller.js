'use strict';

const EventEmitter = require('events');
const { MODE, modeId, modeName, tuneFloor, MODE_CYCLE } = require('./modes');

// Default button action definitions
const DEFAULT_ACTIONS = {
  ptt_press:  'ptt',
  f1_press:   'tune_mode',
  f1_hold:    'mode_cycle',    // F1 hold = step through modes
  f2_press:   'rit_toggle',
  f2_hold:    'band_cycle',    // F2 hold = step through bands
};

// Mode groups — determines which velocity curve floor to use
// Velocity curve — multipliers on top of mode's tuneFloor (defined in modes.js)
const VELOCITY_MULTIPLIERS = [
  { maxVelocity: 2,        mult: 1  },  // barely moving
  { maxVelocity: 4,        mult: 2  },  // gentle
  { maxVelocity: 7,        mult: 5  },  // medium
  { maxVelocity: 11,       mult: 10 },  // fast
  { maxVelocity: Infinity, mult: 20 },  // full spin
];

const FAST_MODE_MULTIPLIER = 5;

function getStepHz(velocity, isFast, modeVal, userFloor) {
  const floor = (typeof userFloor === 'number' && userFloor > 0) ? userFloor : tuneFloor(modeVal);  // modes.js handles int or string, any case
  const entry = VELOCITY_MULTIPLIERS.find(e => Math.abs(velocity) <= e.maxVelocity);
  const hz = floor * (entry ? entry.mult : 20);
  return isFast ? hz * FAST_MODE_MULTIPLIER : hz;
}

function getFlatStepHz(isFast, modeVal, userFloor) {
  const floor = (typeof userFloor === 'number' && userFloor > 0) ? userFloor : tuneFloor(modeVal);
  return isFast ? floor * FAST_MODE_MULTIPLIER : floor;
}

function snapFrequencyHz(freqHz, stepHz) {
  return Math.round(freqHz / stepHz) * stepHz;
}

// Band cycle — freq in MHz, auto mode, display label
// Convention: LSB below 10MHz, USB above
const BAND_CYCLE = [
  { name: '160m', freq: 1.900,   mode: 'LSB' },
  { name: '80m',  freq: 3.750,   mode: 'LSB' },
  { name: '60m',  freq: 5.3715,  mode: 'USB' },
  { name: '40m',  freq: 7.150,   mode: 'LSB' },
  { name: '30m',  freq: 10.120,  mode: 'USB' },
  { name: '20m',  freq: 14.225,  mode: 'USB' },
  { name: '17m',  freq: 18.128,  mode: 'USB' },
  { name: '15m',  freq: 21.285,  mode: 'USB' },
  { name: '12m',  freq: 24.940,  mode: 'USB' },
  { name: '10m',  freq: 28.500,  mode: 'USB' },
  { name: '6m',   freq: 50.150,  mode: 'USB' },
];

class Controller extends EventEmitter {
  constructor(rc28, flex) {
    super();
    this.rc28 = rc28;
    this.flex = flex;

    this.actions = { ...DEFAULT_ACTIONS };
    this.tuneRate = 'slow';
    this.dialLocked = false;
    this._pttDown = false;
    this._pttLatched = false;
    this._pttLatchEnabled = true;
    this._pttPressTime = 0;
    this._pttLatchTimer = null;
    this._snapStepHz = 0;
    this._velocityEnabled = true;
    this._weJustTuned = false;
    this._weJustTunedTimer = null;
    this._snapSuppressUntil = 0;
    this._lastSnapFreq = null;
    this._lastSnapSlice = null;
    this._dialEndTimer = null;
    this._dialStepBuffer = 0;
    this._reducedSensitivityLevel = 1; // 1 = normal, >1 = require N physical steps per tune step
    this._userTuningStep = null; // optional user override for base floor (Hz)

    this._bindEvents();
  }

  setActions(actions) {
    this.actions = { ...this.actions, ...actions };
    this.emit('actionsChanged', this.actions);
  }

  getActions() {
    return { ...this.actions };
  }

  getAvailableActions() {
    return [
      { id: 'ptt',          label: 'PTT (Transmit)' },
      { id: 'tune_mode',    label: 'Toggle Fast/Slow Tuning' },
      { id: 'lock_dial',    label: 'Lock/Unlock Dial' },
      { id: 'mode_cycle',   label: 'Cycle Mode (LSB/USB/CW/AM)' },
      { id: 'band_cycle',   label: 'Cycle Band (160m–6m)' },
      { id: 'rit_toggle',   label: 'Toggle RIT Mode' },
      { id: 'rit_clear',    label: 'Clear RIT to Zero' },
      { id: 'snap_khz',     label: 'Snap to Nearest 1kHz' },
      { id: 'none',         label: 'No Action' },
    ];
  }

  setSnap(stepHz) {
    if (typeof stepHz === 'boolean') {
      this._snapStepHz = stepHz ? 1000 : 0;
      return;
    }
    this._snapStepHz = stepHz === 500 || stepHz === 1000 ? stepHz : 0;
  }

  setVelocity(enabled) {
    this._velocityEnabled = enabled;
  }

  setReducedSensitivityLevel(level) {
    const lvl = Math.max(1, Math.trunc(Number(level) || 1));
    this._reducedSensitivityLevel = lvl;
    if (lvl === 1) this._dialStepBuffer = 0; // reset buffer when disabling
  }

  /**
   * Accept a user-facing tuning sensitivity level 1..5 where 5 is most sensitive.
   * Internally we use a divisor (physical steps per tune step) so map accordingly.
   */
  setTuningSensitivityLevel(userLevel) {
    const lvl = Math.max(1, Math.min(10, Math.trunc(Number(userLevel) || 10)));
    // Map: userLevel 10 -> divisor 1 (apply every physical step)
    //      userLevel 1  -> divisor 10 (apply once every 10 physical steps)
    const divisor = Math.max(1, 11 - lvl);
    this.setReducedSensitivityLevel(divisor);
  }

  /**
   * Allow a user-specified base tuning step in Hz. When set, this value will
   * be used as the floor for velocity calculations (and multiplied by velocity
   * multipliers and fast-mode multiplier as usual). Set `null` or non-positive
   * to clear the override.
   */
  setTuningStepOverride(hz) {
    let newVal = null;
    if (hz === null || hz === undefined || Number(hz) <= 0) {
      newVal = null;
    } else {
      newVal = Math.max(1, Math.trunc(Number(hz) || 1));
    }
    // Only emit when the value actually changes to avoid duplicate notifications
    if (this._userTuningStep === newVal) return;
    this._userTuningStep = newVal;
    this.emit('tuningStepChanged', this._userTuningStep);
  }

  /** Enable or disable PTT latching behaviour. When disabled, holding PTT
   *  will only act momentarily and will never transition to a latched state.
   */
  setPTTLatchEnabled(enabled) {
    this._pttLatchEnabled = !!enabled;
  }

  _suppressSnap(ms = 500) {
    this._snapSuppressUntil = Date.now() + ms;
  }

  _bindEvents() {
    // ── Dial ──
    this.rc28.on('dial', (steps, speed) => {
      if (this.dialLocked) return;

      // Velocity-sensitive: step size scales with spin speed and current mode
      // CW=10Hz floor, SSB=100Hz floor, AM/FM=500Hz floor
      // F1 fast mode multiplies the entire curve by 5
      // When velocity is disabled, use flat step (floor * fast multiplier only)
      const currentMode = this.flex.getActiveSlice()?.mode;  // integer from modes.js
      const hz = this._velocityEnabled
        ? getStepHz(speed, this.tuneRate === 'fast', currentMode, this._userTuningStep)
        : getFlatStepHz(this.tuneRate === 'fast', currentMode, this._userTuningStep);

      // Support reduced sensitivity by buffering physical steps and only
      // applying one tune-step per two physical steps (2x less sensitive).
      let applySteps = steps;
      if (this._reducedSensitivityLevel > 1) {
        const lvl = this._reducedSensitivityLevel;
        this._dialStepBuffer += steps;
        applySteps = Math.trunc(this._dialStepBuffer / lvl);
        // keep remainder in buffer
        this._dialStepBuffer -= applySteps * lvl;
      }

      if (applySteps === 0) {
        // nothing to apply yet
      } else {
        // If RIT mode is active, always use a fixed 10 Hz step and ignore
        // the user-selected tuning step / velocity settings until RIT is
        // disabled. This ensures RIT adjustments are predictable.
        const slice = this.flex.getActiveSlice();
        let deltaHz;
        if (slice && slice.rit_on) {
          deltaHz = applySteps * 10; // fixed 10Hz per logical step
        } else {
          deltaHz = applySteps * hz;
        }

        // Flag that WE are tuning so snap doesn't fire on our own dial updates
        this._weJustTuned = true;
        this._suppressSnap(800);
        if (this._weJustTunedTimer) clearTimeout(this._weJustTunedTimer);
        this._weJustTunedTimer = setTimeout(() => {
          this._weJustTuned = false;
          this._weJustTunedTimer = null;
        }, 1000);

        try {
          // For normal tuning, compute a predicted frequency using the
          // current floor. For RIT we don't predict the main freq.
          let predictedFreqHz = null;
          if (!(slice && slice.rit_on) && slice && slice.freq_mhz) {
            const floorHz = (typeof this._userTuningStep === 'number' && this._userTuningStep > 0)
              ? this._userTuningStep
              : tuneFloor(slice.mode);
            let freqHz = Math.round(slice.freq_mhz * 1_000_000);
            const remainder = freqHz % floorHz;
            if (remainder !== 0) freqHz = Math.round(freqHz / floorHz) * floorHz;
            predictedFreqHz = freqHz + deltaHz;
          }

          // When tuning RIT, do not pass floor override or rely on velocity.
          if (slice && slice.rit_on) {
            this.flex.tune(deltaHz).catch((e) => { this.emit('error', `Tune failed: ${e.message}`); });
            this.emit('dialMoved', applySteps, deltaHz, this.tuneRate, null);
          } else {
            // Pass floor override so flex.tune won't snap to a coarser mode floor
            this.flex.tune(deltaHz, { floorHzOverride: this._userTuningStep }).catch((e) => {
              this.emit('error', `Tune failed: ${e.message}`);
            });
            this.emit('dialMoved', applySteps, deltaHz, this.tuneRate, predictedFreqHz);
          }
        } catch (e) {
          // Fallback to original behavior
          this.flex.tune(deltaHz).catch((err) => { this.emit('error', `Tune failed: ${err.message}`); });
          this.emit('dialMoved', applySteps, deltaHz, this.tuneRate, null);
        }
      }

      // Debounce dial end — after user stops turning, optionally snap to the selected interval
      if (this._dialEndTimer) clearTimeout(this._dialEndTimer);
      this._dialEndTimer = setTimeout(async () => {
        this._dialEndTimer = null;
        if (!this._snapStepHz) return;
        if (this.dialLocked) return;
        const slice = this.flex.getActiveSlice();
        if (!slice || !slice.freq_mhz) return;

        const freqHz = Math.round(slice.freq_mhz * 1_000_000);
        const snapped = snapFrequencyHz(freqHz, this._snapStepHz);
        if (snapped === freqHz) return;

        const snappedMHz = snapped / 1_000_000;
        this._suppressSnap(800);
        // Update local slice cache and emit an immediate sliceUpdated so the
        // UI reflects the snapped frequency without waiting for radio status.
        try {
          slice.freq_mhz = snappedMHz;
          this._lastSnapSlice = slice.id;
          this._lastSnapFreq = snappedMHz;
          this.flex.emit('sliceUpdated', slice.id, { ...slice });
          await this.flex.sendCmd(`slice tune ${slice.id} ${snappedMHz.toFixed(6)}`);
          this.emit('actionExecuted', {
            action: 'snap_khz',
            btn: 'dial',
            type: 'snap',
            value: `${snappedMHz.toFixed(this._snapStepHz === 500 ? 4 : 3)} MHz`
          });
        } catch (e) {
          this.emit('error', `Snap failed: ${e.message}`);
        }
      }, 600);
    });

    // ── Button Down ──
    this.rc28.on('buttonDown', (btn) => {
      if (btn === 'ptt') {
        if (this._pttLatched) {
          // Already latched — any press unlatches immediately
          this._pttLatched = false;
          this._pttDown = false;
          if (this._pttLatchTimer) { clearTimeout(this._pttLatchTimer); this._pttLatchTimer = null; }
          this.flex.setPTT(false).catch(() => {});
          this.rc28.setTxLED(false);
          this.emit('ptt', false);
          this.emit('pttLatch', false);
          return;
        }
        // Start momentary TX
        this._pttDown = true;
        this._pttPressTime = Date.now();
        this.flex.setPTT(true).catch((e) => {
          this.emit('error', `PTT on failed: ${e.message}`);
          this._pttDown = false;
        });
        this.rc28.setTxLED(true);
        this.emit('ptt', true);

        // Start latch countdown — fires at 2.5s while button still held
        // Only start the timer when latch behaviour is enabled.
        if (this._pttLatchEnabled) {
          this._pttLatchTimer = setTimeout(() => {
            this._pttLatchTimer = null;
            if (this._pttDown && !this._pttLatched) {
              this._pttLatched = true;
              this.emit('pttLatch', true);
              this.emit('actionExecuted', { action: 'ptt_latch', btn: 'ptt', type: 'hold', value: 'LATCHED' });
            }
          }, 2500);
        }
      }
    });

    // ── Button Up ──
    this.rc28.on('buttonUp', (btn, duration) => {
      if (btn === 'ptt') {
        // Cancel latch timer if released before 2.5s
        if (this._pttLatchTimer) {
          clearTimeout(this._pttLatchTimer);
          this._pttLatchTimer = null;
        }

        if (this._pttLatched) return; // latched — ignore release, stay on TX

        // Short press — release TX
        this._pttDown = false;
        this.flex.setPTT(false).catch((e) => {
          this.emit('error', `PTT off failed: ${e.message}`);
        });
        this.rc28.setTxLED(false);
        this.emit('ptt', false);
      }
    });

    // ── Short Press ──
    this.rc28.on('buttonPress', (btn) => {
      if (btn === 'ptt') return;
      const action = this.actions[`${btn}_press`];
      this._executeAction(action, btn, 'press');
    });

    // ── Long Hold ──
    this.rc28.on('buttonHold', (btn) => {
      if (btn === 'ptt') return;
      const action = this.actions[`${btn}_hold`];
      this._executeAction(action, btn, 'hold');
    });

    // ── Radio status → Link LED ──
    this.flex.on('connected', () => {
      setTimeout(() => this.rc28.setLinkLED('solid'), 300);
      this.emit('linkStatus', 'connected');
    });

    this.flex.on('disconnected', () => {
      this.rc28.setLinkLED('blink');
      this.rc28.setF2LED(false);
      this.emit('linkStatus', 'disconnected');
    });

    // F2 LED mirrors RIT state from radio
    this.flex.on('sliceUpdated', (id, slice) => {
      if (slice.rit_on !== undefined) {
        this.rc28.setF2LED(!!slice.rit_on);
      }

      // Snap tuning — detect panadapter CLICKS vs mouse wheel/dial
      // SmartSDR mouse wheel always lands on multiples of 10Hz
      // A panadapter click can land on arbitrary sub-10Hz values
      if (this._snapStepHz && slice.freq_mhz && !this._weJustTuned) {
        const now = Date.now();
        if (now < this._snapSuppressUntil) return;

        const freqHz = Math.round(slice.freq_mhz * 1_000_000);
        const sub10 = Math.abs(freqHz % 10);
        const isClick = sub10 !== 0;

        if (isClick) {
          const snapped = snapFrequencyHz(freqHz, this._snapStepHz);

          if (freqHz !== snapped) {
            const snappedMHz = snapped / 1_000_000;

            // Prevent repeated snap on our own follow-up status update
            if (
              this._lastSnapSlice === id &&
              this._lastSnapFreq !== null &&
              Math.abs(this._lastSnapFreq - snappedMHz) < 0.000001
            ) {
              return;
            }

            this._lastSnapSlice = id;
            this._lastSnapFreq = snappedMHz;
            this._suppressSnap(800);

            // Update local slice cache and emit immediate update so UI shows
            // the snapped frequency right away, then tell radio to tune.
            const slice = this.flex._slices.get(id);
            if (slice) {
              slice.freq_mhz = snappedMHz;
              this.flex.emit('sliceUpdated', id, { ...slice });
            }
            this.flex.sendCmd(`slice tune ${id} ${snappedMHz.toFixed(6)}`)
              .then(() => {
                this.emit('actionExecuted', {
                  action: 'snap_khz',
                  btn: 'auto',
                  type: 'snap',
                  value: `${snappedMHz.toFixed(this._snapStepHz === 500 ? 4 : 3)} MHz`
                });
              })
              .catch((e) => {
                this.emit('error', `Snap failed: ${e.message}`);
              });
          }
        }
      }
    });
  }

  /**
   * Snap slice frequency to the floor boundary of the given mode.
   * Zeros digits below the new minimum step size.
   * e.g. CW→USB (10Hz→100Hz floor): 14.149.083 → 14.149.100
   */
  _snapToModeFloor(slice, nextModeId) {
    if (!slice || !slice.freq_mhz) return;
    const newFloor = tuneFloor(nextModeId);

    // Always snap to the new mode's floor boundary
    // This zeros sub-floor digits when moving to a coarser mode (CW→USB, USB→AM)
    // and is a no-op when already on a boundary or moving to a finer mode
    const freqHz = Math.round(slice.freq_mhz * 1_000_000);
    const snapped = Math.round(freqHz / newFloor) * newFloor;
    if (snapped !== freqHz) {
      const snappedMHz = snapped / 1_000_000;
      slice.freq_mhz = snappedMHz;
      this.flex.sendCmd(`slice tune ${slice.id} ${snappedMHz.toFixed(6)}`).catch(() => {});
      this.flex.emit('sliceUpdated', slice.id, { ...slice });
    }
  }

  _executeAction(action, btn, type) {
    if (!action || action === 'none') return;

    switch (action) {

      case 'ptt': {
        this._pttDown = !this._pttDown;
        this.flex.setPTT(this._pttDown).catch(() => {});
        this.rc28.setTxLED(this._pttDown);
        this.emit('ptt', this._pttDown);
        break;
      }

      case 'tune_mode': {
        this.tuneRate = this.tuneRate === 'slow' ? 'fast' : 'slow';
        this.rc28.setF1LED(this.tuneRate === 'fast');

        // Snap to current mode's floor boundary
        // e.g. in USB (100Hz floor): 14.149.540 → 14.149.500
        const slice = this.flex.getActiveSlice();
        if (slice && slice.freq_mhz) {
          const floor = tuneFloor(slice.mode);
          const freqHz = Math.round(slice.freq_mhz * 1_000_000);
          const snapped = Math.round(freqHz / floor) * floor;
          if (snapped !== freqHz) {
            const snappedMHz = snapped / 1_000_000;
            slice.freq_mhz = snappedMHz;
            this.flex.sendCmd(`slice tune ${slice.id} ${snappedMHz.toFixed(6)}`).catch(() => {});
            this.flex.emit('sliceUpdated', slice.id, { ...slice });
          }
        }
        this.emit('tuneModeChanged', this.tuneRate);
        break;
      }

      case 'lock_dial': {
        this.dialLocked = !this.dialLocked;
        this.rc28.setF1LED(this.dialLocked);
        this.emit('dialLockChanged', this.dialLocked);
        break;
      }

      case 'mode_cycle': {
        const slice = this.flex.getActiveSlice();
        if (!slice) break;
        const currentModeId = modeId(slice.mode);
        const idx = MODE_CYCLE.indexOf(currentModeId);
        const nextModeId = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];

        // Snap frequency to the new mode's floor boundary
        // e.g. switching from CW (10Hz floor) to USB (100Hz floor)
        // zeros the sub-100Hz digits
        this._snapToModeFloor(slice, nextModeId);

        this.flex.setMode(slice.id, nextModeId).catch((e) => {
          this.emit('error', `Mode change failed: ${e.message}`);
        });
        this.emit('actionExecuted', { action, btn, type, value: modeName(nextModeId) });
        return;
      }

      case 'band_cycle': {
        const slice = this.flex.getActiveSlice();
        if (!slice) break;
        // Find which band we're currently on (nearest match)
        const currentFreq = slice.freq_mhz || 14.0;
        let currentBandIdx = 0;
        let closestDiff = Infinity;
        BAND_CYCLE.forEach((band, i) => {
          const diff = Math.abs(currentFreq - band.freq);
          if (diff < closestDiff) { closestDiff = diff; currentBandIdx = i; }
        });
        const nextBand = BAND_CYCLE[(currentBandIdx + 1) % BAND_CYCLE.length];
        this.flex.changeBand(slice.id, nextBand.freq, nextBand.mode).catch((e) => {
          this.emit('error', `Band change failed: ${e.message}`);
        });
        this.emit('actionExecuted', { action, btn, type, value: nextBand.name });
        return;
      }

      case 'rit_toggle': {
        const slice = this.flex.getActiveSlice();
        if (slice) {
          this.flex.enableRIT(slice.id, !slice.rit_on).catch(() => {});
        }
        break;
      }

      case 'rit_clear': {
        const slice = this.flex.getActiveSlice();
        if (slice) {
          this.flex.clearRIT(slice.id).catch(() => {});
        }
        break;
      }

      case 'snap_khz':
        this.flex.snapToKHz().catch(() => {});
        break;
    }

    this.emit('actionExecuted', { action, btn, type });
  }
}

module.exports = { Controller, DEFAULT_ACTIONS, snapFrequencyHz };
