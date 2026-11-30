import React, { useRef, useEffect } from 'react';
import * as THREE from 'three';
import { useTheme } from '../contexts/useTheme';
import { useMotionPrefs } from '../lib/motionPrefs';

/**
 * Ambient animated particle field rendered ONLY in dark mode.
 * Sits fixed behind all content (pointer-events: none) so it never
 * interferes with the UI — it just adds subtle depth/motion.
 */
export default function ThreeBackground() {
  const { theme } = useTheme();
  const { perf } = useMotionPrefs();
  const mountRef = useRef(null);

  useEffect(() => {
    if (theme !== 'dark') return;          // only run the WebGL loop in dark mode
    if (perf) return;                      // Performance mode: no WebGL loop at all
    // A continuous WebGL loop behind virtualised grids is a real cost, and this is
    // pure decoration — so honour a reduced-motion preference and skip it entirely
    // on touch-sized screens, where it buys nothing and drains battery.
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (window.innerWidth < 768) return;
    const mount = mountRef.current;
    if (!mount) return;

    let width = mount.clientWidth;
    let height = mount.clientHeight;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, width / height, 1, 1000);
    camera.position.z = 360;

    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.setClearColor(0x000000, 0);   // transparent — shell bg shows through
    mount.appendChild(renderer.domElement);

    // ── Particle cloud ────────────────────────────────────────
    const COUNT = 700;
    const positions = new Float32Array(COUNT * 3);
    const speeds = new Float32Array(COUNT);
    for (let i = 0; i < COUNT; i++) {
      positions[i * 3]     = (Math.sin(i * 12.9898) * 43758.5453 % 1) * 1000 - 500;
      positions[i * 3 + 1] = (Math.sin(i * 78.233)  * 43758.5453 % 1) * 700  - 350;
      positions[i * 3 + 2] = (Math.sin(i * 37.719)  * 43758.5453 % 1) * 600  - 300;
      speeds[i] = 0.15 + (Math.sin(i * 4.123) * 0.5 + 0.5) * 0.45;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));

    // soft round glow sprite drawn on a canvas
    const sprite = (() => {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const ctx = c.getContext('2d');
      const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
      g.addColorStop(0,   'rgba(120,170,255,1)');
      g.addColorStop(0.4, 'rgba(80,130,255,0.5)');
      g.addColorStop(1,   'rgba(80,130,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 64, 64);
      return new THREE.CanvasTexture(c);
    })();

    const material = new THREE.PointsMaterial({
      size: 7,
      map: sprite,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      color: 0x9ec1ff,
    });

    const points = new THREE.Points(geometry, material);
    scene.add(points);

    // ── Pointer parallax ──────────────────────────────────────
    const pointer = { x: 0, y: 0 };
    const onPointerMove = (e) => {
      pointer.x = (e.clientX / window.innerWidth - 0.5) * 2;
      pointer.y = (e.clientY / window.innerHeight - 0.5) * 2;
    };
    window.addEventListener('pointermove', onPointerMove);

    // ── Animation loop ────────────────────────────────────────
    let raf;
    let t = 0;
    const posAttr = geometry.getAttribute('position');
    const animate = () => {
      t += 0.0016;
      // gentle vertical drift; wrap particles that float off the top
      for (let i = 0; i < COUNT; i++) {
        let y = posAttr.array[i * 3 + 1] + speeds[i];
        if (y > 350) y = -350;
        posAttr.array[i * 3 + 1] = y;
      }
      posAttr.needsUpdate = true;

      points.rotation.y = t;
      // ease camera toward pointer for a subtle parallax feel
      camera.position.x += (pointer.x * 60 - camera.position.x) * 0.03;
      camera.position.y += (-pointer.y * 40 - camera.position.y) * 0.03;
      camera.lookAt(scene.position);

      renderer.render(scene, camera);
      raf = requestAnimationFrame(animate);
    };
    animate();

    // ── Pause while the tab is in the background ──────────────
    // rAF already throttles when hidden, but cancelling outright also stops the
    // per-frame position writes over the 700-particle buffer.
    const onVisibility = () => {
      if (document.hidden) { cancelAnimationFrame(raf); raf = null; }
      else if (raf === null) { animate(); }
    };
    document.addEventListener('visibilitychange', onVisibility);

    // ── Resize ────────────────────────────────────────────────
    const onResize = () => {
      width = mount.clientWidth;
      height = mount.clientHeight;
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height);
    };
    window.addEventListener('resize', onResize);

    // ── Cleanup ───────────────────────────────────────────────
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', onResize);
      geometry.dispose();
      material.dispose();
      sprite.dispose();
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, [theme, perf]);

  if (theme !== 'dark') return null;

  return (
    <div
      ref={mountRef}
      aria-hidden='true'
      className='pointer-events-none fixed inset-0 -z-10 overflow-hidden'
    />
  );
}
