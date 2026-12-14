// granulator.js
// Shared globals defined in index.html: context, master, highlightRange

// Global Synthesis Parameters
let attack = 0.40;
let release = 0.40;
let density = 0.5;
let pitch = 1;

// Constants
const POOL_SIZE = 400;
const POOL_INITIAL = 80;
const POOL_BATCH = 40;

const SCHEDULE_AHEAD = 0.05;       // seconds of grains scheduled in advance
const SCHEDULER_TICK = 25;         // ms between scheduler wake-ups
const MIN_GRAIN_INTERVAL = 0.008;  // 8 ms = 125 grains/sec max per voice
const MAX_GRAINS_PER_TICK = 100;   // safety cap per voice per tick
const MAX_DENSITY_INTERVAL = 0.1;  // seconds between grains at lowest density

// Shared Helpers
function mapRange(value, low1, high1, low2, high2) {
    return low2 + (high2 - low2) * (value - low1) / (high1 - low1);
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

// Effective per-train parameters (global + local offset)
function getTrainParams(wave) {
    var p = wave.params;
    return {
        pitch:   p ? clamp(pitch * p.pitchOffset, 0.5, 2) : pitch,
        attack:  p ? clamp(attack + p.attackOffset, 0.005, 0.5) : attack,
        release: p ? clamp(release + p.releaseOffset, 0.005, 0.5) : release,
        density: p ? clamp(density + p.densityOffset, 0, 1) : density,
        spread:  p ? clamp(highlightRange + p.spreadOffset, 1, 10) : highlightRange
    };
}

// Seconds between grains for a given density (0..1)
function densityToInterval(d) {
    var dens = mapRange(d, 1, 0, 0, 1);
    return Math.max(dens * MAX_DENSITY_INTERVAL, MIN_GRAIN_INTERVAL);
}

// Grain Pool
function GrainPool(audioContext) {
    this.context = audioContext;
    this.pool = [];
    this.index = 0;

    for (var i = 0; i < POOL_INITIAL; i++) {
        this.pool.push(new PooledGrain(this.context));
    }

    // Grow the rest in batches to avoid a stall
    var self = this;
    function growPool() {
        if (self.context !== context) return; // context was rebuilt; stop growing
        for (var i = 0; i < POOL_BATCH && self.pool.length < POOL_SIZE; i++) {
            self.pool.push(new PooledGrain(self.context));
        }
        if (self.pool.length < POOL_SIZE) setTimeout(growPool, 50);
    }
    setTimeout(growPool, 50);
}

GrainPool.prototype.trigger = function(intersectedBlock) {
    var len = this.pool.length;

    // Find a free grain instead of cutting off one that's still sounding
    for (var n = 0; n < len; n++) {
        var g = this.pool[this.index];
        this.index = (this.index + 1) % len;
        if (!g.activeSource) {
            g.trigger(intersectedBlock);
            return;
        }
    }
    // Pool exhausted: drop this grain (inaudible) rather than steal one (click)
};

// Pooled Grain
function PooledGrain(audioContext) {
    this.context = audioContext;
    this.activeSource = null;
    this.currentBus = null;

    this.gain = this.context.createGain();
    this.gain.gain.value = 0;
}

PooledGrain.prototype.trigger = function(intersectedBlock) {
    var wave = intersectedBlock.parent;
    if (!wave || !wave.buffer) return;

    var ctx = this.context;
    var now = ctx.currentTime;
    var startTime = now + 0.002;

    // Route to this train's bus (only reconnect when the train changes)
    var trainBus = wave.bus || master;
    if (this.currentBus !== trainBus) {
        try { this.gain.disconnect(); } catch (e) {}
        this.gain.connect(trainBus);
        this.currentBus = trainBus;
    }

    var tp = getTrainParams(wave);

    // Envelope: symmetric triangle, shortened at higher pitch to fit the audio
    var baseSize = (tp.attack + tp.release) * 0.25;
    var scaledSize = baseSize / Math.max(tp.pitch, 0.5);
    var grainAttack = scaledSize;
    var duration = scaledSize * 2;

    // Amplitude compensation for overlapping grains
    // (uses the unscaled size so loudness doesn't change with pitch)
    var overlapCount = Math.max(1, (baseSize * 2) / densityToInterval(tp.density));
    var grainAmp = (0.33 * 2) / Math.pow(overlapCount, 0.3);

    // Playhead: block position plus random spread across the highlighted range
    var buffer = wave.buffer;
    var blockDuration = buffer.duration / wave.children.length;
    var offset = intersectedBlock.index * blockDuration;
    var randomOffset = (Math.random() * 2 - 1) * tp.spread * blockDuration;
    var playhead = clamp(offset + randomOffset, 0, buffer.duration);

    var source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = tp.pitch;
    source.connect(this.gain);
    this.activeSource = source;

    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setValueAtTime(0.0, startTime);
    this.gain.gain.linearRampToValueAtTime(grainAmp, startTime + grainAttack);
    this.gain.gain.linearRampToValueAtTime(0.0, startTime + duration);

    source.start(startTime, playhead);
    source.stop(startTime + duration + 0.01);

    var self = this;
    source.onended = function() {
        try { source.disconnect(); } catch (e) {}
        if (self.activeSource === source) self.activeSource = null;
    };
};

// Look-ahead Scheduler
function AudioScheduler(audioContext) {
    this.context = audioContext;
    this.voices = [];
    this.running = false;
    this.timerID = null;
}

AudioScheduler.prototype.start = function() {
    if (this.running) return;
    this.running = true;
    this._tick();
};

AudioScheduler.prototype.stop = function() {
    this.running = false;
    if (this.timerID !== null) {
        clearTimeout(this.timerID);
        this.timerID = null;
    }
};

AudioScheduler.prototype.addVoice = function(v) {
    if (this.voices.indexOf(v) === -1) this.voices.push(v);
    this.start();
};

AudioScheduler.prototype.removeVoice = function(v) {
    var idx = this.voices.indexOf(v);
    if (idx !== -1) this.voices.splice(idx, 1);
    if (this.voices.length === 0) this.stop();
};

AudioScheduler.prototype._tick = function() {
    if (!this.running) return;

    var now = this.context.currentTime;
    var horizon = now + SCHEDULE_AHEAD;

    // Iterate backwards so voices can be removed safely
    for (var i = this.voices.length - 1; i >= 0; i--) {
        var v = this.voices[i];
        var wave = v.intersectedBlock ? v.intersectedBlock.parent : null;

        // Drop voices that stopped or whose train was removed from the scene
        if (!v.isPlaying || !wave || !wave.parent) {
            v.isPlaying = false;
            this.voices.splice(i, 1);
            continue;
        }

        // If the main thread stalled, resume from now instead of bursting
        if (v.nextGrainTime < now - SCHEDULE_AHEAD) v.nextGrainTime = now;

        var interval = densityToInterval(getTrainParams(wave).density);
        var grainsScheduled = 0;

        while (v.nextGrainTime < horizon) {
            grainPool.trigger(v.intersectedBlock);
            v.nextGrainTime += interval;

            if (++grainsScheduled >= MAX_GRAINS_PER_TICK) {
                v.nextGrainTime = horizon;
                break;
            }
        }
    }

    if (this.voices.length === 0) {
        this.stop();
        return;
    }

    var self = this;
    this.timerID = setTimeout(function() { self._tick(); }, SCHEDULER_TICK);
};

// Pool / Scheduler Lifecycle
var grainPool = null;
var scheduler = null;

function initGrainPool() {
    // Recreate if missing or belonging to a context that was replaced
    if (!grainPool || grainPool.context !== context) {
        grainPool = new GrainPool(context);
    }
    if (!scheduler || scheduler.context !== context) {
        if (scheduler) scheduler.stop();
        scheduler = new AudioScheduler(context);
    }
}

// Voice
function voice() {
    this.isPlaying = false;
    this.intersectedBlock = null;
    this.nextGrainTime = 0;
}

voice.prototype.playVoice = function(intersectedBlock) {
    initGrainPool();

    this.intersectedBlock = intersectedBlock;

    // Re-register if not playing OR if the scheduler was rebuilt
    // (e.g. after a Safari context rebuild, isPlaying may still be true)
    if (!this.isPlaying || scheduler.voices.indexOf(this) === -1) {
        this.isPlaying = true;
        this.nextGrainTime = context.currentTime;
        scheduler.addVoice(this);
    }
};

voice.prototype.stopVoice = function() {
    this.isPlaying = false;
    if (scheduler) scheduler.removeVoice(this);
};