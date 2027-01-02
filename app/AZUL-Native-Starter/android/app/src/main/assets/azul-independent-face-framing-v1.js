/* AZUL Independent Face Framing v1
 * Scope: Explore cards, Chats avatars/cards, and the signed-in user's profile photos.
 * Independent from the existing face/icon-safe and Marriage image-composition systems.
 * Does not edit source images, profile metadata, database records, or either existing system.
 *
 * v1 lifecycle fix: retry temporary "pending"/"unavailable" face lookups so a photo
 * uploaded after page load receives the same framing as photos already in storage.
 */
(() => {
  'use strict';

  const SELECTOR = [
    '#view-explore .explore-shelf-card > img',
    '#view-chat #matches-carousel .azul-chat-match-photo img',
    '#view-chat #azul-incoming-compliments-strip .azul-incoming-compliment-avatar',
    '#view-chat #active-chats-list .azul-chat-conversation-avatar > img',
    '#view-menu #menu-user-avatar',
    '#edit-avatar-preview',
    '#nav-user-avatar'
  ].join(',');

  const faceCache = new Map();
  const activeSource = new WeakMap();
  const applied = new WeakMap();
  const pending = new WeakMap();
  const retryState = new WeakMap();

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

  function getFace(src) {
    const cached = faceCache.get(src);
    if (cached) return cached;

    const task = (async () => {
      try {
        if (typeof window.azulApi !== 'function') {
          return { face: null, retryable: true };
        }
        const query = new URLSearchParams({ url: src });
        const result = await window.azulApi('/api/photos/face?' + query.toString(), {
          method: 'GET',
          timeoutMs: 10000
        });
        if (validFace(result)) return { face: result.face, retryable: false };

        // The backend may still be processing a newly uploaded photo. Retry only
        // transient states; a definitive no-face result should not cause polling.
        const status = String(result && result.status || '').toLowerCase();
        return {
          face: null,
          retryable: status === 'pending' || status === 'unavailable' ||
            status === 'processing' || status === ''
        };
      } catch (_) {
        // A brief 404/network race can happen while upload completion is settling.
        return { face: null, retryable: true };
      }
    })();

    faceCache.set(src, task);
    task.then(result => {
      if (!result.face) faceCache.delete(src);
    }).catch(() => faceCache.delete(src));
    return task;
  }

  function faceWithPadding(face) {
    const px = face.width * 0.14;
    const py = face.height * 0.16;
    const x = Math.max(0, face.x - px);
    const y = Math.max(0, face.y - py);
    const right = Math.min(1, face.x + face.width + px);
    const bottom = Math.min(1, face.y + face.height + py);
    return { x, y, width: right - x, height: bottom - y };
  }

  function axisPosition(start, size, rendered, viewport, overflow, target, inset) {
    if (overflow < 1) return 0.5;
    const first = start * rendered;
    const last = (start + size) * rendered;
    const minCrop = Math.max(0, last - (viewport - inset));
    const maxCrop = Math.min(overflow, first - inset);
    const desired = (first + last) / 2 - viewport * target;
    let crop;
    if (minCrop <= maxCrop) {
      crop = Math.max(minCrop, Math.min(maxCrop, desired));
    } else {
      crop = Math.max(0, Math.min(overflow, desired));
    }
    return Math.max(0, Math.min(1, crop / overflow));
  }

  function calculatePosition(img, face) {
    const card = img.parentElement;
    if (!card) return null;
    const width = card.clientWidth || img.clientWidth;
    const height = card.clientHeight || img.clientHeight;
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    if (!width || !height || !iw || !ih) return null;

    const scale = Math.max(width / iw, height / ih);
    const renderedW = iw * scale;
    const renderedH = ih * scale;
    const overflowX = Math.max(0, renderedW - width);
    const overflowY = Math.max(0, renderedH - height);
    const padded = faceWithPadding(face);
    const isCircle = !!img.closest('.azul-chat-conversation-avatar, #azul-incoming-compliments-strip, #view-menu, #edit-profile-modal, #nav-user-avatar');
    const inset = isCircle ? 3 : Math.max(6, Math.min(12, height * 0.045));
    const targetY = isCircle ? 0.48 : 0.40;

    const x = axisPosition(padded.x, padded.width, renderedW, width, overflowX, 0.5, inset);
    const y = axisPosition(padded.y, padded.height, renderedH, height, overflowY, targetY, inset);
    return (x * 100).toFixed(2) + '% ' + (y * 100).toFixed(2) + '%';
  }

  function apply(img, src, face) {
    if (!img.isConnected || sourceOf(img) !== src || !face) return;
    if (!img.complete || !img.naturalWidth) return;
    const position = calculatePosition(img, face);
    if (!position) return;
    img.style.setProperty('object-fit', 'cover', 'important');
    img.style.setProperty('object-position', position, 'important');
    img.style.setProperty('transform', 'none', 'important');
    img.dataset.azulIndependentFaceFrame = 'v1';
    applied.set(img, { src, position });
  }

  function clearRetry(img) {
    const state = retryState.get(img);
    if (state && state.timer) clearTimeout(state.timer);
    retryState.delete(img);
  }

  function scheduleRetry(img, src) {
    if (!img.isConnected || sourceOf(img) !== src) return;
    const state = retryState.get(img) || { attempts: 0, timer: null };
    if (state.timer || state.attempts >= 12) return;
    state.attempts += 1;
    const delay = Math.min(300000, 15000 * Math.pow(2, state.attempts - 1));
    state.timer = setTimeout(() => {
      state.timer = null;
      if (img.isConnected && sourceOf(img) === src) process(img);
      else clearRetry(img);
    }, delay);
    retryState.set(img, state);
  }

  async function process(img) {
    if (!(img instanceof HTMLImageElement) || !img.matches(SELECTOR)) return;
    const src = sourceOf(img);
    if (!src) return;

    const previous = activeSource.get(img);
    if (previous !== src) {
      clearRetry(img);
      activeSource.set(img, src);
      applied.delete(img);
      img.removeAttribute('data-azul-independent-face-frame');
      img.style.removeProperty('object-position');
      img.style.removeProperty('object-fit');
      img.style.removeProperty('transform');
    } else if (applied.get(img)?.src === src) {
      return;
    }

    if (pending.get(img) === src) return;
    pending.set(img, src);
    const result = await getFace(src);
    if (pending.get(img) !== src || !img.isConnected || sourceOf(img) !== src) return;
    pending.delete(img);

    if (result.face) {
      clearRetry(img);
      if (img.complete && img.naturalWidth) apply(img, src, result.face);
      else img.addEventListener('load', () => apply(img, src, result.face), { once: true });
      return;
    }
    if (result.retryable) scheduleRetry(img, src);
  }

  function scan(node) {
    if (!node) return;
    if (node instanceof HTMLImageElement && node.matches(SELECTOR)) process(node);
    if (node.querySelectorAll) node.querySelectorAll(SELECTOR).forEach(process);
  }

  function refresh() {
    document.querySelectorAll(SELECTOR).forEach(img => {
      const src = sourceOf(img);
      const cached = faceCache.get(src);
      if (!cached) {
        process(img);
        return;
      }
      cached.then(result => {
        if (result.face && img.isConnected && sourceOf(img) === src) apply(img, src, result.face);
        else if (result.retryable) scheduleRetry(img, src);
      });
    });
  }

  function start() {
    scan(document);
    document.addEventListener('load', event => {
      if (event.target instanceof HTMLImageElement && event.target.matches(SELECTOR)) {
        process(event.target);
      }
    }, true);

    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === 'childList') record.addedNodes.forEach(scan);
        if (record.type === 'attributes' && record.target instanceof HTMLImageElement) {
          process(record.target);
        }
      }
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['src', 'srcset']
    });
    window.addEventListener('resize', refresh, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
