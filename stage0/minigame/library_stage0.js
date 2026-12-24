'use strict';
mergeInto(LibraryManager.library, {
  $GodotCSXMiniGameTimers__deps: ['mono_wasm_execute_timer', 'mono_background_exec'],
  $GodotCSXMiniGameTimers: {
    deadlines: [], backgroundPending: false,
    schedule: function (delay) { GodotCSXMiniGameTimers.deadlines.push(performance.now() + Math.max(0, delay)); },
    scheduleBackground: function () { GodotCSXMiniGameTimers.backgroundPending = true; },
    pump: function () {
      if (GodotCSXMiniGameTimers.backgroundPending) { GodotCSXMiniGameTimers.backgroundPending = false; _mono_background_exec(); }
      var now = performance.now();
      var ready = GodotCSXMiniGameTimers.deadlines.filter(function (deadline) { return deadline <= now; });
      GodotCSXMiniGameTimers.deadlines = GodotCSXMiniGameTimers.deadlines.filter(function (deadline) { return deadline > now; });
      for (var index = 0; index < ready.length; index++) _mono_wasm_execute_timer();
    }
  },
  godotcsx_minigame_pump__deps: ['$GodotCSXMiniGameTimers'],
  godotcsx_minigame_pump: function () { GodotCSXMiniGameTimers.pump(); },
  godotcsx_minigame_consume_touch_cancel: function (touchId) {
    var queue = globalThis.__godotcsxPendingTouchCancels;
    if (!Array.isArray(queue) || !queue.length) return 0;
    for (var i = 0; i < queue.length; i++) {
      if (queue[i] && queue[i].id === touchId) {
        var entry = queue.splice(i, 1)[0];
        return entry.reasonCode || 1;
      }
    }
    return 0;
  },
  godotcsx_minigame_audio_command: function (action, sourceCode, triggerSeq) {
    var fn = globalThis.__godotcsxHostAudioCommand;
    if (typeof fn !== 'function') return -1;
    try {
      return fn(action, sourceCode, triggerSeq) | 0;
    } catch (err) {
      return -9;
    }
  }
});
