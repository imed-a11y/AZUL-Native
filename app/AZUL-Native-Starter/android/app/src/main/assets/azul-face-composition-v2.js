/* AZUL Face Composition V2
 * Independent display-only composition layer.
 * Keeps original photo bytes untouched: face positioning and 7% black blend
 * are applied only to the active discovery photo at render time.
 */
(() => {
  'use strict';
  if (window.__azulFaceCompositionV2) return;
  window.__azulFaceCompositionV2 = true;

  const IMAGE = '#active-card-photo';
  const CARD = '#active-profile-card';
  const SHIFT = 0.18;
  const SHADE = 0.07;
  let queued = false;
  let lastSrc = '';

  function getShade(card) {
    let node = card.querySelector(':scope > .azul-face-composition-v2-shade');
    if (!node) {
      node = document.createElement('div');
      node.className = 'azul-face-composition-v2-shade';
      node.setAttribute('aria-hidden', 'true');
      Object.assign(node.style, {
        position: 'absolute',
        inset: '0',
        zIndex: '1',
        pointerEvents: 'none',
        background: 'rgba(0,0,0,0.07)'
      });
      card.insertBefore(node, imageAnchor(card));
    }
    return node;
  }

  function imageAnchor(card) {\n    return card.querySelector(IMAGE)?.nextSibling || null;\n  }\n\n  function reset(image) {
    image.style.removeProperty('object-position');
    image.style.removeProperty('transform');
    image.style.removeProperty('transform-origin');
    image.dataset.azulFaceCompositionV2 = 'reset';
  }

  function apply(image, face) {
    const card = image.closest(CARD);
    if (!card || !image.naturalWidth || !image.naturalHeight) return;
    const box = card.getBoundingClientRect();
    if (!box.width || !box.height) return;

    const x = Number(face.x), y = Number(face.y);
    const w = Number(face.width), h = Number(face.height);
    if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 ||
        x > 1 || y > 1 || w <= 0 || h <= 0) return;

    // Keep the whole detected face in-frame; target is 18% lower than its
    // natural cover position, clamped by the detected face bounds.
    const cover = Math.max(box.width / image.naturalWidth, box.height / image.naturalHeight);
    const renderedH = image.naturalHeight * cover;
    const overflowY = Math.max(0, renderedH - box.height);
    const faceCenter = y * renderedH - overflowY / 2;
    const faceHalf = (h * renderedH) / 2;
    const target = Math.max(faceHalf, Math.min(box.height - faceHalf, faceCenter + box.height * SHIFT));

    image.style.setProperty('object-fit', 'cover', 'important');
    image.style.setProperty('object-position', '50% ' +
      (overflowY > 0 ? Math.max(0, Math.min(1, (y * renderedH - target) / overflowY)) * 100 : 50).toFixed(2) + '%', 'important');

    // If cover has no vertical overflow, create a modest display-only crop
    // reserve, then move the visible composition down. The source file is not
    // resized, recompressed, or rewritten.
    if (overflowY <= 1) {
      const zoom = 1.36;
      const desired = Math.max(faceHalf, Math.min(box.height - faceHalf, y * box.height + box.height * SHIFT));
      const translated = desired - ((y - 0.5) * zoom + 0.5) * box.height;
      const maxTranslate = box.height * (zoom - 1) / 2;
      const safeTranslate = Math.max(-maxTranslate, Math.min(maxTranslate, translated));
      image.style.setProperty('transform-origin', '50% 50%', 'important');
      image.style.setProperty('transform', 'translate3d(0,' + safeTranslate.toFixed(2) + 'px,0) scale(' + zoom + ')', 'important');
    } else {
      image.style.setProperty('transform', 'none', 'important');
    }
    getShade(card);
    image.dataset.azulFaceCompositionV2 = 'active';
  }

  async function run() {
    if (document.visibilityState === 'hidden') return;
    const image = document.querySelector(IMAGE);
    const card = image && image.closest(CARD);
    if (!image || !card || !image.complete || !image.naturalWidth) return;
    const src = image.currentSrc || image.src || '';
    if (!src) return;
    if (src !== lastSrc) {
      lastSrc = src;
      reset(image);
    }
    // Keep the subtle blend consistent even while metadata is pending.
    getShade(card);
    if (typeof window.azulGetFaceMetadata !== 'function') return;
    try {
      const result = await window.azulGetFaceMetadata(src);
      if (!image.isConnected || (image.currentSrc || image.src || '') !== src) return;
      if (result && result.detected && result.face) apply(image, result.face);
    } catch (error) {
      console.warn('AZUL Face Composition V2 metadata unavailable:', error?.message || error);
    }
  }

  function schedule() {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      // Run after the legacy display pass so this independent composition
      // layer owns the final active-photo presentation.
      window.setTimeout(run, 80);
    });
  }

  document.addEventListener('load', event => {
    if (event.target && event.target.matches && event.target.matches(IMAGE)) schedule();
  }, true);
  document.addEventListener('DOMContentLoaded', schedule);
  const root = document.getElementById('cards-wrapper');
  if (root) new MutationObserver(schedule).observe(root, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['src']
  });
  window.addEventListener('resize', schedule, { passive: true });
  document.addEventListener('visibilitychange', schedule);
  schedule();
})();
