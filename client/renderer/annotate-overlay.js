// Рендерер прозрачного click-through оверлея аннотаций хоста (ADR 0044).
// Рисует лазерную указку и затухающие неоновые штрихи поверх активного экрана;
// когда все штрихи и указки затухли — останавливает цикл rAF и шлёт idle в main.

import { createAnnotateStore } from '../lib/annotate.mjs';

const canvas = document.getElementById('overlay-canvas');
const ctx = canvas.getContext('2d');
const store = createAnnotateStore();
let rafId = 0;
let lastSeq = 0;

function syncSize() {
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const w = Math.max(1, Math.round(window.innerWidth));
  const h = Math.max(1, Math.round(window.innerHeight));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { w, h };
}

function drawFrame() {
  rafId = 0;
  const { w, h } = syncSize();
  ctx.clearRect(0, 0, w, h);
  const { strokes, lasers } = store.snapshot(Date.now());

  for (const s of strokes) {
    if (!s.points.length) continue;
    ctx.save();
    ctx.globalAlpha = s.alpha;
    ctx.strokeStyle = s.hex;
    ctx.fillStyle = s.hex;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 4.5;
    ctx.shadowColor = s.hex;
    ctx.shadowBlur = 14;
    if (s.points.length === 1) {
      ctx.beginPath();
      ctx.arc(s.points[0].x * w, s.points[0].y * h, 4.5, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(s.points[0].x * w, s.points[0].y * h);
      for (let i = 1; i < s.points.length; i += 1) {
        ctx.lineTo(s.points[i].x * w, s.points[i].y * h);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  for (const l of lasers) {
    const px = l.x * w;
    const py = l.y * h;
    ctx.save();
    ctx.globalAlpha = l.alpha;
    // Внешнее пульсирующее кольцо + яркая точка лазера
    ctx.beginPath();
    ctx.arc(px, py, 16, 0, Math.PI * 2);
    ctx.strokeStyle = l.hex;
    ctx.lineWidth = 2.5;
    ctx.shadowColor = l.hex;
    ctx.shadowBlur = 18;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(px, py, 6, 0, Math.PI * 2);
    ctx.fillStyle = l.hex;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(px, py, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();

    if (l.author) {
      ctx.shadowBlur = 0;
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      const padX = 8;
      const tw = Math.ceil(ctx.measureText(l.author).width);
      const bx = Math.max(8, Math.min(w - tw - padX * 2 - 8, px + 18));
      const by = Math.max(8, py - 28);
      ctx.fillStyle = 'rgba(2, 13, 11, 0.88)';
      ctx.strokeStyle = l.hex;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + padX * 2, 22, 11);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f1faf6';
      ctx.fillText(l.author, bx + padX, by + 15);
    }
    ctx.restore();
  }

  if (strokes.length || lasers.length) {
    rafId = window.requestAnimationFrame(drawFrame);
  } else {
    window.enotAnnotate?.notifyIdle?.(lastSeq);
  }
}

function scheduleDraw() {
  if (!rafId) rafId = window.requestAnimationFrame(drawFrame);
}

window.addEventListener('resize', () => {
  syncSize();
  scheduleDraw();
});

window.enotAnnotate?.onEvent?.((payload) => {
  if (!payload?.msg) return;
  if (typeof payload.seq === 'number') lastSeq = payload.seq;
  store.apply(payload.msg, {
    sender: payload.sender,
    author: payload.author,
    now: Date.now(),
  });
  scheduleDraw();
});

window.enotAnnotate?.onClear?.(() => {
  store.clear();
  const { w, h } = syncSize();
  ctx.clearRect(0, 0, w, h);
  if (rafId) {
    window.cancelAnimationFrame(rafId);
    rafId = 0;
  }
});
