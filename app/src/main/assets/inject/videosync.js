/* Внедряется во все страницы и фреймы встроенного браузера.
   Находит главный <video> на странице, сообщает приложению о play/pause/перемотке
   и выполняет команды синхронизации от приложения. */
(function () {
  if (window.__wtSyncInstalled) return;
  window.__wtSyncInstalled = true;

  var bridge = window.wtBridge || null;
  function hasLegacy() { return !bridge && window.WTLegacy && window.WTLegacy.post; }
  function send(o) {
    try {
      var s = JSON.stringify(o);
      if (bridge) bridge.postMessage(s);
      else if (hasLegacy()) window.WTLegacy.post(s);
    } catch (e) { /* ignore */ }
  }
  if (!bridge && !window.WTLegacy) return;

  var current = null;
  var ignoreUntil = 0;

  function dur(v) { var d = v.duration; return (isFinite(d) && d > 0) ? d : 0; }
  function info(v) {
    return { time: v.currentTime || 0, paused: !!v.paused, rate: v.playbackRate || 1, duration: dur(v) };
  }
  function merge(a, b) { for (var k in b) a[k] = b[k]; return a; }
  function area(v) {
    try { var r = v.getBoundingClientRect(); return r.width * r.height; } catch (e) { return 0; }
  }
  function score(v) { return area(v) + (v.paused ? 0 : 1e7) + dur(v) * 100; }
  function best() {
    var list = document.getElementsByTagName('video'), b = null, bs = -1;
    for (var i = 0; i < list.length; i++) {
      var s = score(list[i]);
      if (s > bs) { bs = s; b = list[i]; }
    }
    return b;
  }
  function active() {
    if (current && current.isConnected) return current;
    current = best();
    return current;
  }
  // Короткие ролики (реклама) не перехватывают управление у длинного фильма.
  function isAdLike(v) { return current && current !== v && dur(current) >= 120 && dur(v) > 0 && dur(v) < 90; }

  function onMediaEvent(e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (e.type === 'loadedmetadata' || e.type === 'durationchange') {
      if (!current || !current.isConnected || dur(v) > dur(current)) current = v;
      if (v === current) send(merge({ type: 'video' }, info(v)));
      return;
    }
    if (Date.now() < ignoreUntil) return;
    if (isAdLike(v)) return;
    current = v;
    send(merge({ type: 'event', ev: e.type }, info(v)));
  }
  ['play', 'pause', 'seeked', 'ratechange', 'loadedmetadata', 'durationchange'].forEach(function (t) {
    document.addEventListener(t, onMediaEvent, true);
  });

  setInterval(function () {
    var v = active();
    if (v && (dur(v) > 0 || !v.paused)) send(merge({ type: 'tick' }, info(v)));
  }, 1000);

  function recv(data) {
    var c;
    try { c = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { return; }
    if (!c) return;
    var v = active();
    if (!v) return;
    ignoreUntil = Date.now() + 1000;
    if (c.cmd === 'state') {
      if (typeof c.rate === 'number' && c.rate > 0 && Math.abs(v.playbackRate - c.rate) > 0.01) v.playbackRate = c.rate;
      if (typeof c.time === 'number' && Math.abs((v.currentTime || 0) - c.time) > (typeof c.tol === 'number' ? c.tol : 0.7)) {
        try { v.currentTime = c.time; } catch (e) { /* ignore */ }
      }
      if (c.playing && v.paused) {
        var p = v.play();
        if (p && p.catch) p.catch(function () {
          // Автозапуск со звуком запрещён — пробуем без звука и просим нажать.
          v.muted = true;
          var p2 = v.play();
          if (p2 && p2.catch) p2.catch(function () {});
          send({ type: 'blocked' });
        });
      } else if (!c.playing && !v.paused) {
        v.pause();
      }
    } else if (c.cmd === 'volume') {
      var x = Math.max(0, Math.min(1, Number(c.value) || 0));
      v.volume = x;
      if (x > 0) v.muted = false;
    } else if (c.cmd === 'query') {
      send(merge({ type: 'tick' }, info(v)));
    }
  }

  if (bridge) bridge.onmessage = function (e) { recv(e.data); };
  window.__wtRecv = recv;
})();
