/* Графики на чистом SVG — без библиотек, чтобы работать в сети фермы без интернета. */
(function (root) {
  'use strict';
  var T = root.TMR || (typeof require === 'function' ? require('./core.js') : null);
  var C = { ink: '#1E2A22', muted: '#6B7568', grid: '#E2DCCB', green: '#1F4D3A', corn: '#D9972B', blue: '#2C6E9B',
    rust: '#B23A26', good: '#2E7D4F', sieve: ['#1F4D3A', '#4F8A6B', '#A9C9A4', '#D8CFB4'] };
  var FONT = "font-family:'Segoe UI',Roboto,Arial,sans-serif";

  function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function nice(max) {
    if (max <= 0) return 1;
    var p = Math.pow(10, Math.floor(Math.log(max) / Math.LN10)), n = max / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  }
  function range(vals, opt) {
    var nums = vals.filter(T.isNum);
    var lo = Math.min.apply(null, nums), hi = Math.max.apply(null, nums);
    if (!nums.length) { lo = 0; hi = 1; }
    if (opt.zero) lo = Math.min(0, lo);
    else { var pad = (hi - lo) * 0.15 || Math.abs(hi) * 0.05 || 1; lo -= pad; hi += pad; if (lo < 0 && Math.min.apply(null, nums) >= 0) lo = 0; }
    if (opt.zero) hi = nice(hi * 1.08);
    if (T.isNum(opt.min)) lo = opt.min;
    if (T.isNum(opt.max)) hi = opt.max;
    if (hi <= lo) hi = lo + 1;
    return [lo, hi];
  }

  // Общий каркас: оси, сетка, подписи категорий, легенда.
  function frame(o, allVals, draw) {
    var narrow = !o.w && root.innerWidth && root.innerWidth < 900;      // на телефоне рисуем мельче, чтобы подписи читались
    var compact = !o.w && !narrow && o.compact;                         // две колонки на широком экране
    var W = o.w || (narrow ? 380 : (compact ? 460 : 640)), L = 44, R = 14, Tp = o.title ? 34 : 12;
    var legendItems = (o.legend || []).map(function (it) { return { name: it.name, color: it.color, w: 28 + it.name.length * 6.8 }; });
    var legendRows = [[]], rowW = 0, maxW = W - L - R;
    legendItems.forEach(function (it) {
      if (rowW > 0 && rowW + it.w > maxW) { legendRows.push([]); rowW = 0; }
      legendRows[legendRows.length - 1].push(it);
      rowW += it.w;
    });
    var extraLeg = Math.max(0, legendRows.length - 1) * 18;
    var B = (legendItems.length ? 54 : 38) + extraLeg;
    var H = (o.h || (narrow || compact ? 250 : 280)) + extraLeg;
    if ((narrow || compact) && !o.maxLabels) o.maxLabels = narrow ? 7 : 8;
    var n = o.labels.length, pw = W - L - R, ph = H - Tp - B;
    var rg = range(allVals, o), lo = rg[0], hi = rg[1];
    var y = function (v) { return Tp + ph - (v - lo) / (hi - lo) * ph; };
    var xc = function (i) { return L + pw * (i + 0.5) / Math.max(n, 1); };
    var aria = o.title ? ' aria-label="' + esc(o.title) + '"' : '';
    var s = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + W + ' ' + H + '" role="img"' + aria + ' style="' + FONT + ';width:100%;height:auto;display:block">';
    if (o.title) s += '<text x="' + L + '" y="20" font-size="14" font-weight="700" fill="' + C.ink + '">' + esc(o.title) + '</text>';
    for (var k = 0; k <= 4; k++) {
      var v = lo + (hi - lo) * k / 4, yy = y(v);
      s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="' + C.grid + '" stroke-width="1"/>';
      s += '<text x="' + (L - 6) + '" y="' + (yy + 4) + '" font-size="11" text-anchor="end" fill="' + C.muted + '">' + T.fmt(v, (hi - lo) < 8 ? 1 : 0) + '</text>';
    }
    (o.bands || []).forEach(function (b) {
      if (!T.isNum(b.from) || !T.isNum(b.to)) return;
      var y1 = y(Math.min(b.to, hi)), y2 = y(Math.max(b.from, lo));
      if (y2 > y1) s += '<rect x="' + L + '" y="' + y1 + '" width="' + pw + '" height="' + (y2 - y1) + '" fill="' + (b.color || C.good) + '" opacity="0.12"/>';
    });
    s += draw({ y: y, xc: xc, L: L, pw: pw, ph: ph, Tp: Tp, n: n, lo: lo, hi: hi, W: W, R: R });
    (o.lines || []).forEach(function (ln) {
      if (!T.isNum(ln.val) || ln.val < lo || ln.val > hi) return;
      var yy = y(ln.val);
      s += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + yy + '" y2="' + yy + '" stroke="' + ln.color + '" stroke-width="1.6" stroke-dasharray="6 4"/>';
      s += '<text x="' + (W - R - 2) + '" y="' + (yy - 4) + '" font-size="10.5" text-anchor="end" fill="' + ln.color + '">' + esc(ln.name) + '</text>';
    });
    var step = Math.ceil(n / (o.maxLabels || 12));
    o.labels.forEach(function (lb, i) {
      if (i % step) return;
      s += '<text x="' + xc(i) + '" y="' + (Tp + ph + 16) + '" font-size="11" text-anchor="middle" fill="' + C.muted + '">' + esc(lb) + '</text>';
    });
    if (o.xTitle) s += '<text x="' + (L + pw / 2) + '" y="' + (Tp + ph + 32) + '" font-size="11" text-anchor="middle" fill="' + C.muted + '">' + esc(o.xTitle) + '</text>';
    if (legendItems.length) {
      legendRows.forEach(function (row, rIdx) {
        var lx = L, ly = H - 8 - (legendRows.length - 1 - rIdx) * 18;
        row.forEach(function (it) {
          s += '<rect x="' + lx + '" y="' + (ly - 9) + '" width="12" height="10" rx="2" fill="' + it.color + '"/>';
          s += '<text x="' + (lx + 16) + '" y="' + ly + '" font-size="11.5" fill="' + C.ink + '">' + esc(it.name) + '</text>';
          lx += it.w;
        });
      });
    }
    return s + '</svg>';
  }

  function tipText(o, i, srName, v) {
    var lb = o.labels[i] ? o.labels[i] + ' · ' : '';
    return lb + srName + ': ' + T.fmt(v, 1) + (o.unit ? ' ' + o.unit : '');
  }

  function line(o) {
    var all = [];
    o.series.forEach(function (sr) { all = all.concat(sr.vals); });
    (o.bands || []).forEach(function (b) { all.push(b.from, b.to); });
    o.legend = o.series.map(function (sr) { return { name: sr.name, color: sr.color }; });
    return frame(o, all, function (g) {
      var s = '';
      o.series.forEach(function (sr) {
        var segs = [[]], allPts = [];
        sr.vals.forEach(function (v, i) {
          if (T.isNum(v)) {
            var pt = { x: g.xc(i), y: g.y(v), v: v, i: i };
            segs[segs.length - 1].push(pt);
            allPts.push(pt);
          } else if (segs[segs.length - 1].length) {
            segs.push([]);
          }
        });
        segs.forEach(function (pts) {
          if (pts.length > 1) s += '<polyline fill="none" stroke="' + sr.color + '" stroke-width="' + (sr.dash ? 1.8 : 2.4) + '"' +
            (sr.dash ? ' stroke-dasharray="6 4"' : '') + ' stroke-linejoin="round" points="' + pts.map(function (p) { return p.x.toFixed(1) + ',' + p.y.toFixed(1); }).join(' ') + '"/>';
        });
        if (!sr.dash) allPts.forEach(function (p) {
          var tip = esc(tipText(o, p.i, sr.name, p.v));
          s += '<circle class="ch-pt" tabindex="0" data-tip="' + tip + '" cx="' + p.x.toFixed(1) + '" cy="' + p.y.toFixed(1) + '" r="4.2" fill="#FFFDF7" stroke="' + sr.color + '" stroke-width="2"><title>' + tip + '</title></circle>';
        });
      });
      return s;
    });
  }

  function bars(o) {
    var all = [];
    o.series.forEach(function (sr) { all = all.concat(sr.vals); });
    (o.bands || []).forEach(function (b) { all.push(b.from, b.to); });
    (o.lines || []).forEach(function (l) { all.push(l.val); });
    o.zero = true;
    o.legend = o.series.map(function (sr) { return { name: sr.name, color: sr.color }; });
    return frame(o, all, function (g) {
      var s = '', k = o.series.length, slot = g.pw / Math.max(g.n, 1), bw = Math.min(26, slot * 0.8 / k);
      o.series.forEach(function (sr, j) {
        sr.vals.forEach(function (v, i) {
          if (!T.isNum(v)) return;
          var x = g.xc(i) - bw * k / 2 + j * bw, yy = g.y(v), h = g.y(g.lo) - yy;
          var col = sr.colorFn ? sr.colorFn(v) : sr.color;
          var tip = esc(tipText(o, i, sr.name, v));
          s += '<rect class="ch-pt" tabindex="0" data-tip="' + tip + '" x="' + x.toFixed(1) + '" y="' + yy.toFixed(1) + '" width="' + (bw - 1.5).toFixed(1) + '" height="' + Math.max(h, 0.5).toFixed(1) + '" rx="2" fill="' + col + '"><title>' + tip + '</title></rect>';
        });
      });
      return s;
    });
  }

  // Столбики «всего 100 %»: распределение по ситам.
  function stack(o) {
    o.min = 0; o.max = 100;
    o.legend = o.parts.map(function (p) { return { name: p.name, color: p.color }; });
    return frame(o, [0, 100], function (g) {
      var s = '', slot = g.pw / Math.max(g.n, 1), bw = Math.min(34, slot * 0.7);
      for (var i = 0; i < g.n; i++) {
        var acc = 0;
        for (var j = o.parts.length - 1; j >= 0; j--) {
          var v = o.parts[j].vals[i];
          if (!T.isNum(v)) continue;
          var y1 = g.y(acc + v), y0 = g.y(acc);
          var tip = esc(tipText(o, i, o.parts[j].name, v));
          s += '<rect class="ch-pt" tabindex="0" data-tip="' + tip + '" x="' + (g.xc(i) - bw / 2).toFixed(1) + '" y="' + y1.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + (y0 - y1).toFixed(1) + '" fill="' + o.parts[j].color + '"><title>' + tip + '</title></rect>';
          acc += v;
        }
      }
      return s;
    });
  }

  function wrapLine(str, maxChars) {
    if (!str || str.length <= maxChars) return [str];
    var words = str.split(' '), out = [], cur = '';
    words.forEach(function (w) {
      if (cur && (cur.length + 1 + w.length) > maxChars) { out.push(cur); cur = w; }
      else cur = cur ? cur + ' ' + w : w;
    });
    if (cur) out.push(cur);
    return out;
  }

  /* Картинка отчёта по замесу — одна самодостаточная SVG для отправки в Telegram. */
  function reportSvg(session, c, st, text) {
    var W = 900, pad = 36, y = 0, s = '';
    var lines = text.split('\n');
    var head = lines.shift();
    var bodyRows = [], bodyH = 0;
    lines.forEach(function (l) {
      if (l === '') { bodyRows.push({ text: '', gap: 10 }); bodyH += 10; return; }
      var color = C.ink, weight = '400';
      if (/Неоднородно|Сортировка:|↑|↓|⚠/.test(l)) { color = C.rust; weight = '600'; }
      else if (/Однородно|В норме|Нет сортировки/.test(l)) { color = C.good; weight = '600'; }
      wrapLine(l, 80).forEach(function (wl) {
        bodyRows.push({ text: wl, color: color, weight: weight, gap: 24 });
        bodyH += 24;
      });
    });
    var chartH = c.n ? 300 : 0, stackH = c.n ? 190 : 0;
    var H = 96 + bodyH + 24 + stackH + chartH + 40;
    s += '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" style="' + FONT + '">';
    s += '<rect width="' + W + '" height="' + H + '" fill="#F3EFE4"/>';
    s += '<rect width="' + W + '" height="72" fill="' + C.green + '"/>';
    s += '<text x="' + pad + '" y="45" font-size="24" font-weight="700" fill="#FFFDF7">' + esc(head) + '</text>';
    y = 104;
    bodyRows.forEach(function (row) {
      if (row.text !== '') {
        s += '<text x="' + pad + '" y="' + y + '" font-size="17" font-weight="' + row.weight + '" fill="' + row.color + '">' + esc(row.text) + '</text>';
      }
      y += row.gap;
    });
    if (c.n) {
      y += 6;
      var bw = W - 2 * pad - 250, scale = Math.max(60, Math.ceil(Math.max.apply(null, c.mean.concat(c.norms.filter(T.isNum))) / 10) * 10);
      T.SIEVES.forEach(function (name, i) {
        var yy = y + i * 44, lo = c.norms[2 * i], hi = c.norms[2 * i + 1], v = c.mean[i];
        var bad = c.fl[i] !== 0;
        s += '<text x="' + pad + '" y="' + (yy + 22) + '" font-size="16" font-weight="600" fill="' + C.ink + '">' + name + '</text>';
        s += '<rect x="' + (pad + 90) + '" y="' + (yy + 6) + '" width="' + bw + '" height="24" rx="4" fill="#E7E1CF"/>';
        if (T.isNum(lo) || T.isNum(hi)) {
          var a = T.isNum(lo) ? lo : 0, b = T.isNum(hi) ? hi : scale;
          s += '<rect x="' + (pad + 90 + bw * a / scale) + '" y="' + (yy + 2) + '" width="' + (bw * (b - a) / scale) + '" height="32" rx="4" fill="' + C.good + '" opacity="0.22"/>';
        }
        s += '<rect x="' + (pad + 90) + '" y="' + (yy + 10) + '" width="' + (bw * Math.min(v, scale) / scale) + '" height="16" rx="3" fill="' + (bad ? C.rust : C.green) + '"/>';
        s += '<text x="' + (pad + 100 + bw) + '" y="' + (yy + 23) + '" font-size="17" font-weight="700" fill="' + (bad ? C.rust : C.ink) + '">' + T.fix(v, 1) + ' %</text>';
        s += '<text x="' + (pad + 180 + bw) + '" y="' + (yy + 23) + '" font-size="13" fill="' + C.muted + '">норма ' + (T.isNum(lo) ? T.fmt(lo, 1) : '…') + '–' + (T.isNum(hi) ? T.fmt(hi, 1) : '…') + '</text>';
      });
      y += stackH;
      var inner = line({ w: W - 2 * pad, h: chartH - 20, title: 'Вдоль кормового стола, % массы пробы', xTitle: 'точка отбора (1 — начало раздачи)',
        labels: c.rows.map(function (r, i) { return String(T.isNum(r.point) ? r.point : i + 1); }),
        series: [{ name: '8 мм', color: C.blue, vals: c.rows.map(function (r) { return r.p[1]; }) },
          { name: '4 мм + поддон', color: C.corn, vals: c.rows.map(function (r) { return r.bot; }) },
          { name: '19 мм', color: C.muted, vals: c.rows.map(function (r) { return r.p[0]; }) }], zero: true });
      inner = inner.replace('<svg ', '<svg x="' + pad + '" y="' + y + '" width="' + (W - 2 * pad) + '" height="' + (chartH - 20) + '" ').replace(/style="[^"]*"/, '');
      s += inner;
    }
    s += '<text x="' + pad + '" y="' + (H - 14) + '" font-size="12" fill="' + C.muted + '">Анализ кормления · пенсильванское сито 19 / 8 / 4 мм</text>';
    return { svg: s + '</svg>', w: W, h: H };
  }

  // SVG -> PNG (для Telegram нужна обычная картинка).
  function svgToPng(svgObj) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () {
        var k = 2, cv = document.createElement('canvas');
        cv.width = svgObj.w * k; cv.height = svgObj.h * k;
        var ctx = cv.getContext('2d');
        ctx.scale(k, k);
        ctx.drawImage(img, 0, 0, svgObj.w, svgObj.h);
        try { resolve(cv.toDataURL('image/png')); } catch (e) { reject(e); }
      };
      img.onerror = function () { reject(new Error('Не удалось построить картинку')); };
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgObj.svg);
    });
  }

  var Charts = { C: C, line: line, bars: bars, stack: stack, reportSvg: reportSvg, svgToPng: svgToPng };
  if (typeof module === 'object' && module.exports) module.exports = Charts;
  else root.Charts = Charts;
})(typeof self !== 'undefined' ? self : this);
