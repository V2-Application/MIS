import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';

/* Full-screen confetti layer for Home. `ref.current.burst(x, y, count)` throws
 * a burst of paper bits from a viewport point. The canvas never takes clicks,
 * the animation loop only runs while pieces are in the air, and nothing fires
 * for users who prefer reduced motion. */

const COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c'];
const reduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const Confetti = forwardRef(function Confetti(_, ref) {
  const canvasRef = useRef(null);
  const parts = useRef([]);
  const raf = useRef(0);

  useEffect(() => {
    const c = canvasRef.current;
    const fit = () => { c.width = window.innerWidth * devicePixelRatio; c.height = window.innerHeight * devicePixelRatio; };
    fit();
    window.addEventListener('resize', fit);
    return () => { window.removeEventListener('resize', fit); cancelAnimationFrame(raf.current); };
  }, []);

  const loop = () => {
    const c = canvasRef.current;
    if (!c) return;
    const g = c.getContext('2d');
    const d = devicePixelRatio;
    g.clearRect(0, 0, c.width, c.height);
    parts.current = parts.current.filter(p => p.life > 0 && p.y < window.innerHeight + 40);
    for (const p of parts.current) {
      p.vy += 0.22; p.vx *= 0.985; p.vy *= 0.985;
      p.x += p.vx; p.y += p.vy; p.rot += p.vr; p.life -= 1;
      g.save();
      g.globalAlpha = Math.min(1, p.life / 30);
      g.translate(p.x * d, p.y * d);
      g.rotate(p.rot);
      g.fillStyle = p.color;
      if (p.round) { g.beginPath(); g.arc(0, 0, p.s * d * 0.5, 0, Math.PI * 2); g.fill(); }
      else g.fillRect(-p.s * d * 0.5, -p.s * d * 0.25, p.s * d, p.s * d * 0.5 * Math.abs(Math.cos(p.rot * 2)) + d);
      g.restore();
    }
    raf.current = parts.current.length ? requestAnimationFrame(loop) : 0;
  };

  useImperativeHandle(ref, () => ({
    burst(x, y, count = 24, power = 7) {
      if (reduced()) return;
      for (let i = 0; i < count; i++) {
        const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.3;
        const v = power * (0.45 + Math.random() * 0.75);
        parts.current.push({
          x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
          rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4,
          s: 5 + Math.random() * 5, round: Math.random() < 0.3,
          color: COLORS[(Math.random() * COLORS.length) | 0], life: 90 + Math.random() * 50,
        });
      }
      if (!raf.current) raf.current = requestAnimationFrame(loop);
    },
  }));

  return <canvas ref={canvasRef} className="fixed inset-0 w-screen h-screen pointer-events-none z-[60]" aria-hidden />;
});

export default Confetti;
