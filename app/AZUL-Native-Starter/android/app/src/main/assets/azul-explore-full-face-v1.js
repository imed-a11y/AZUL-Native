/* AZUL Explore Full-Face Crop v1
 * Isolated Explore-card framing only.
 * Does not modify the existing face/icon safe-positioning or image merge systems.
 */
(() => {
  'use strict';

  const ROOT = '#view-explore';
  const CARD_IMAGE = ROOT + ' .explore-shelf > .explore-shelf-card:not(.explore-shelf-empty) > img';
  const cache = new Map();
  const applied = new WeakMap();
  const pending = new WeakMap();
  const faceByImage = new WeakMap();

  function sourceOf(img) {
    return String(img.currentSrc || img.src || '').trim();
  }

  function validFace(result) {
    const f = result && result.face;
    return !!(result && result.detected === true && f &&
      [f.x, f.y, f.width, f.height].every(Number.isFinite) &&
      f.x >= 0 && f.y >= 0 && f.width > 0 && f.height > 0 &&
      f.x + f.width <= 1.001 && f.y + f.height <= 1.001);
  }

  async function loadFace(src) {
    if (cache.has(src)) return cache.get(src);
    const task = (async () => {
      if (typeof window.azulApi !== 'function') return null;
      const query = new URLSearchParams({ url: src });
      try {
        const result = await window.azulApi('/api/photos/face?' + query.toString(), {
          method: 'GET',
          timeoutMs: 10000
        });
        return validFace(result) ? result.face : null;
      } catch (_) {
        return null;
      }
    })();
    cache.set(src, task);
    return task;
  }

  function coverPosition(face, img, card) {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const cw = card.clientWidth;
    const ch = card.clientHeight;
    if (!iw || !ih || !cw || !ch) return null;

    const scale = Math.max(cw / iw, ch / ih);
    const rw = iw * scale;
    const rh = ih * scale;
    const overflowX = Math.max(0, rw - cw);
    const overflowY = Math.max(0, rh - ch);
    const inset = Math.max(7, Math.min(14, ch * 0.035));

    function axis(start, size, rendered, viewport, overflow, targetRatio) {
      if (overflow < 1) return 0.5;
      const first = start * rendered;
      const last = (start + size) * rendered;
      const low = Math.max(0, (last - (viewport - inset)) / overflow);
      const high = Math.min(1, (first - inset) / overflow);
      const center = (first + last) / 2;
      const desired = (center - viewport * targetRatio) / overflow;
      if (low <= high) return Math.max(low, Math.min(high, desired));
      return Math.max(0, Math.min(1, desired));
    }

    const x = axis(face.x, face.width, rw, cw, overflowX, 0.5);
    const y = axis(face.y, face.height, rh, ch, overflowY, 0.40);
    return (x * 100).toFixed(2) + '% ' + (y * 100).toFixed(2) + '%';
  }

  function applyFace(img, src, face) {
    if (!img.isConnected || sourceOf(img) !== src || !face) return;
    const card = img.closest('.explore-shelf-card');
    if (!card || !card.closest(ROOT)) return;
    const position = coverPosition(face, img, card);
    if (!position) return;
    img.style.setProperty('object-position', position, 'important');
    img.dataset.azulExploreFullFace = 'v1';
    applied.set(img, { src, position });
  }

  async function processImage(img) {
    if (!(img instanceof HTMLImageElement) || !img.matches(CARD_IMAGE)) return;
    const src = sourceOf(img);
    if (!src) return;

    const old = applied.get(img);
    if (old && old.src === src) {
      const face = faceByImage.get(img);
      if (face) applyFace(img, src, face);
      return;
    }
    if (pending.get(img) === src) return;

    if (img.dataset.azulExploreFaceSource !== src) {
      img.style.removeProperty('object-position');
      delete img.dataset.azulExploreFullFace;
      img.dataset.azulExploreFaceSource = src;
      applied.delete?.(img);
      faceByImage.delete?.(img);
    }
    pending.set(img, src);

    const face = await loadFace(src);
    if (pending.get(img) !== src || !img.isConnected || sourceOf(img) !== src) return;
    pending.delete(img);
    if (!face) return;
    faceByImage.set(img, face);

    if (img.complete && img.naturalWidth > 0) applyFace(img, src, face);
    else img.addEventListener('load', () => applyFace(img, src, face), { once: true });
  }

  function scan(root) {
    if (!root) return;
    if (root instanceof HTMLImageElement && root.matches(CARD_IMAGE)) processImage(root);
    if (root.querySelectorAll) root.querySelectorAll(CARD_IMAGE).forEach(processImage);
  }

  function refreshPositions() {
    document.querySelectorAll(CARD_IMAGE).forEach(img => {
      const src = sourceOf(img);
      const face = faceByImage.get(img);
      if (face && src) applyFace(img, src, face);
    });
  }

  function start() {
    scan(document);
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'childList') record.addedNodes.forEach(scan);
        else if (record.type === 'attributes' && record.target instanceof HTMLImageElement) {
          processImage(record.target);
        }
      }
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['src']
    });
    window.addEventListener('resize', refreshPositions, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
