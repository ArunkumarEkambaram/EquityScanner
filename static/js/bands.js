// Lightweight Charts custom series that fills the area between two lines with a per-bar colour
// (used for the EMA fill and the ATR channel fill from the Pine script).
const LW = window.LightweightCharts;

class BandRenderer {
  constructor() { this._data = null; }
  update(data) { this._data = data; }
  draw(target, priceToCoordinate) {
    target.useBitmapCoordinateSpace((scope) => {
      const d = this._data;
      if (!d || !d.bars.length || !d.visibleRange) return;
      const ctx = scope.context;
      const hr = scope.horizontalPixelRatio;
      const vr = scope.verticalPixelRatio;
      const from = Math.max(0, d.visibleRange.from - 1);
      const to = Math.min(d.bars.length - 1, d.visibleRange.to + 1);
      const pts = [];
      for (let i = from; i <= to; i++) {
        const b = d.bars[i];
        const od = b.originalData;
        if (od.upper === undefined || od.lower === undefined || od.upper === null || od.lower === null) { pts.push(null); continue; }
        const u = priceToCoordinate(od.upper);
        const l = priceToCoordinate(od.lower);
        if (u === null || l === null) { pts.push(null); continue; }
        pts.push({ x: b.x * hr, u: u * vr, l: l * vr, c: od.fill });
      }
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], b = pts[i];
        if (!a || !b) continue;
        ctx.beginPath();
        ctx.moveTo(a.x, a.u);
        ctx.lineTo(b.x, b.u);
        ctx.lineTo(b.x, b.l);
        ctx.lineTo(a.x, a.l);
        ctx.closePath();
        ctx.fillStyle = b.c;
        ctx.fill();
      }
    });
  }
}

export class BandSeries {
  constructor() { this._renderer = new BandRenderer(); }
  priceValueBuilder(row) { return [row.lower, row.upper, (row.lower + row.upper) / 2]; }
  isWhitespace(row) { return row.upper === undefined || row.upper === null || row.lower === undefined || row.lower === null; }
  renderer() { return this._renderer; }
  update(data, options) { this._renderer.update(data, options); }
  defaultOptions() { return { ...LW.customSeriesDefaultOptions, lastValueVisible: false, priceLineVisible: false }; }
  destroy() {}
}
