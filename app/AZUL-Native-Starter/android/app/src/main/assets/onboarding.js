(function () {
  const STEP_META = {
    1: { counter: 'الخطوة 1 من 5', tag: 'البيانات الأساسية' },
    2: { counter: 'الخطوة 2 من 5', tag: 'معلوماتك الشخصية' },
    3: { counter: 'الخطوة 3 من 5', tag: 'مواصفات شريك الحياة' },
    4: { counter: 'الخطوة 4 من 5', tag: 'نمط الحياة والصفات' },
    5: { counter: 'الخطوة 5 من 5', tag: 'التحقق والجدية' }
  };

  let currentStep = 1;
  let selfieFile = null;
  const state = {
    photoDataUrl: '',
    photoFiles: [],
    galleryPhotoUrls: [],
    gender: 'male',
    city: 'الجزائر',
    age: 26,
    profession: '',
    maritalStatus: 'أعزب / لم يسبق لي الزواج',
    bio: '',
    height: '',
    weight: '',
    interests: ['السفر', 'القراءة', 'العائلة'],
    partnerAgeMin: 22,
    partnerAgeMax: 32,
    prefLocation: 'الجزائر',
    prefEducation: 'لا يشترط مستوى محدد',
    prefMarital: 'لا مانع',
    prefReligion: 'محافظ / معتدل',
    prefWork: 'لا مانع / شريك عامل',
    prefSmoking: 'غير مدخن',
    partnerQualities: ['الصدق والأمانة', 'الاحترام المتبادل', 'حب العائلة والترابط'],
    partnerNotes: '',
    selfieVerified: false,
    photoPrivacy: 'verified_only',
    blurPhotos: false,
    marriageTimeline: 'خلال 6 أشهر إلى سنة',
    contactPreference: 'تواصل جاد (بوجود ولي أمر أو وسيط)',
    pledgeAccepted: true
  };

  function showToast(msg) {
    const toast = document.getElementById('azul-ob-toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('is-visible');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove('is-visible'), 2800);
  }

  function bindCitySearch() {
    const picker = document.getElementById('ob-location-picker');
    const search = document.getElementById('ob-city-search');
    const valueInput = document.getElementById('ob-city');
    const results = document.getElementById('ob-city-results');
    const clear = document.getElementById('ob-city-clear');
    const status = document.getElementById('ob-city-status');
    if (!picker || !search || !valueInput || !results) return;

    let debounceTimer = null;
    let activeController = null;
    let requestSequence = 0;

    const setStatus = (message, kind = '') => {
      status.textContent = message;
      status.dataset.kind = kind;
    };

    const placeLabel = (properties = {}) => {
      const city = properties.city || properties.town || properties.village ||
        properties.municipality || properties.locality || properties.name ||
        properties.county || properties.state || '';
      const country = properties.country || '';
      if (city && country && city.toLocaleLowerCase() !== country.toLocaleLowerCase()) return `${city}، ${country}`;
      return city || country || '';
    };

    const choosePlace = (label) => {
      if (!label) return;
      search.value = label;
      valueInput.value = label;
      state.city = label;
      results.replaceChildren();
      results.hidden = true;
      clear.hidden = false;
      setStatus('تم اختيار الموقع بنجاح', 'success');
      search.blur();
    };

    const renderResults = (features) => {
      results.replaceChildren();
      const seen = new Set();
      const valid = (features || []).map((feature) => ({
        label: placeLabel(feature.properties || {}),
        detail: [feature.properties?.state, feature.properties?.country].filter(Boolean).join('، '),
        coordinates: feature.geometry?.coordinates
      })).filter(item => item.label && !seen.has(item.label) && seen.add(item.label));

      if (!valid.length) {
        results.hidden = false;
        const empty = document.createElement('div');
        empty.className = 'azul-ob-location-empty';
        empty.textContent = 'لم نعثر على مكان مطابق. جرّب كتابة الاسم بشكل مختلف.';
        results.appendChild(empty);
        return;
      }

      valid.slice(0, 7).forEach((item) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'azul-ob-location-option';
        option.setAttribute('role', 'option');
        const title = document.createElement('span');
        title.className = 'azul-ob-location-option-title';
        title.textContent = item.label;
        const detail = document.createElement('small');
        detail.textContent = item.detail;
        option.append(title, detail);
        option.addEventListener('click', () => choosePlace(item.label));
        results.appendChild(option);
      });
      results.hidden = false;
    };

    const searchPlaces = async (query) => {
      const sequence = ++requestSequence;
      if (activeController) activeController.abort();
      activeController = new AbortController();
      setStatus('جارٍ البحث عن الأماكن…');
      try {
        const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=7&lang=ar`;
        const response = await fetch(url, { signal: activeController.signal, headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error('geocoding_failed');
        const data = await response.json();
        if (sequence !== requestSequence) return;
        renderResults(data.features || []);
        setStatus('اختر المكان الصحيح من النتائج لإضافته.');
      } catch (error) {
        if (error.name === 'AbortError' || sequence !== requestSequence) return;
        results.hidden = false;
        results.replaceChildren();
        const message = document.createElement('div');
        message.className = 'azul-ob-location-empty';
        message.textContent = 'تعذر البحث الآن. تحقق من اتصال الإنترنت وحاول مجدداً.';
        results.appendChild(message);
        setStatus('تعذر الاتصال بخدمة البحث', 'error');
      }
    };

    search.addEventListener('input', () => {
      const query = search.value.trim();
      clear.hidden = !query;
      valueInput.value = '';
      state.city = '';
      results.hidden = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (query.length < 2) {
        setStatus(query ? 'اكتب حرفاً إضافياً للبحث.' : '');
        return;
      }
      debounceTimer = setTimeout(() => searchPlaces(query), 450);
    });

    search.addEventListener('focus', () => {
      if (search.value.trim().length >= 2 && !valueInput.value) {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => searchPlaces(search.value.trim()), 80);
      }
    });

    clear.addEventListener('click', () => {
      search.value = '';
      valueInput.value = '';
      state.city = '';
      clear.hidden = true;
      results.hidden = true;
      setStatus('اكتب اسم الدولة أو المدينة للبحث.');
      search.focus();
    });

    // Keep the preselected default location as the form value until the user changes it.
    valueInput.value = search.value;
    state.city = valueInput.value;
  }

  function populateAges() {
    const ageSelect = document.getElementById('ob-age');
    if (!ageSelect) return;
    ageSelect.innerHTML = '';
    for (let i = 18; i <= 70; i++) {
      const opt = document.createElement('option');
      opt.value = i;
      opt.textContent = i;
      if (i === 26) opt.selected = true;
      ageSelect.appendChild(opt);
    }
  }

  function goToStep(step) {
    currentStep = Math.min(5, Math.max(1, step));
    document.querySelectorAll('.azul-ob-step').forEach((el) => {
      el.classList.toggle('is-active', Number(el.dataset.step) === currentStep);
    });
    document.querySelectorAll('.azul-ob-bar').forEach((bar) => {
      bar.classList.toggle('is-active', Number(bar.dataset.bar) <= currentStep);
    });
    const counterEl = document.getElementById('azul-ob-step-counter');
    const tagEl = document.getElementById('azul-ob-step-tag');
    const onboardingRoot = document.getElementById('azul-onboarding-overlay');
    if (onboardingRoot) {
      onboardingRoot.classList.toggle('is-step-one', currentStep === 1);
      onboardingRoot.classList.toggle('is-step-two', currentStep === 2);
      onboardingRoot.classList.toggle('is-step-four', currentStep === 4);
      onboardingRoot.classList.toggle('is-step-five', currentStep === 5);
      onboardingRoot.scrollTop = 0;
    }
    document.body.classList.toggle('azul-ob-step-one-lock', currentStep === 1 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
    document.body.classList.toggle('azul-ob-step-two-lock', currentStep === 2 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
    document.body.classList.toggle('azul-ob-step-four-lock', currentStep === 4 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
    document.body.classList.toggle('azul-ob-step-five-lock', currentStep === 5 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
    if (counterEl) counterEl.textContent = STEP_META[currentStep].counter;
    if (tagEl) tagEl.textContent = STEP_META[currentStep].tag;
    // Keep the underlying registration page stationary; only reset the onboarding panel.
  }

  function bindPhotoUpload() {
    const mainPreview = document.getElementById('ob-photo-preview-box');
    const mainImage = document.getElementById('ob-photo-img');
    const mainPlaceholder = document.getElementById('ob-photo-placeholder');
    const manager = document.getElementById('azul-photo-manager');
    const gallery = document.getElementById('ob-photo-gallery');
    const input = document.getElementById('ob-photo-gallery-input');
    const count = document.getElementById('ob-photo-count');
    const hint = document.getElementById('ob-photo-hint');
    const back = document.getElementById('azul-photo-manager-back');
    const save = document.getElementById('azul-photo-manager-save');
    if (!mainPreview || !manager || !gallery || !input) return;

    const MAX_PHOTOS = 5;
    const MAX_FILE_SIZE = 12 * 1024 * 1024;
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    let targetSlot = 0;

    function openManager() {
      renderGallery();
      manager.classList.add('is-open');
      manager.setAttribute('aria-hidden', 'false');
      document.body.classList.add('azul-photo-manager-open');
    }

    function closeManager() {
      manager.classList.remove('is-open');
      manager.setAttribute('aria-hidden', 'true');
      document.body.classList.remove('azul-photo-manager-open');
      updateMainPreview();
    }

    function updateMainPreview() {
      const first = state.photoFiles[0];
      if (first) {
        mainImage.src = first.previewUrl;
        mainImage.hidden = false;
        mainPlaceholder.hidden = true;
        mainPreview.classList.add('has-photo');
      } else {
        mainImage.removeAttribute('src');
        mainImage.hidden = true;
        mainPlaceholder.hidden = false;
        mainPreview.classList.remove('has-photo');
      }
    }

    function cameraSvg() {
      return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h3l1.5-2h7L17 7h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1Z"/><circle cx="12" cy="13" r="3.5"/></svg>';
    }

    function renderGallery() {
      gallery.innerHTML = '';
      if (count) count.textContent = `${state.photoFiles.length} / ${MAX_PHOTOS}`;

      for (let index = 0; index < MAX_PHOTOS; index++) {
        const wrap = document.createElement('div');
        wrap.className = 'azul-photo-slot-wrap';

        if (state.photoFiles[index]) {
          const photo = state.photoFiles[index];
          const tile = document.createElement('div');
          tile.className = 'azul-photo-slot is-filled';

          const image = document.createElement('img');
          image.className = 'azul-photo-preview-image';
          image.src = photo.previewUrl;
          image.alt = index === 0 ? 'الصورة الرئيسية' : `الصورة ${index + 1}`;
          tile.appendChild(image);

          if (index === 0) {
            const mainTag = document.createElement('span');
            mainTag.className = 'azul-photo-main-label';
            mainTag.textContent = 'Main';
            tile.appendChild(mainTag);
          }

          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'azul-photo-remove';
          remove.dataset.photoRemove = String(index);
          remove.setAttribute('aria-label', 'حذف الصورة');
          remove.textContent = '×';
          tile.appendChild(remove);

          const replace = document.createElement('button');
          replace.type = 'button';
          replace.className = 'azul-photo-replace';
          replace.dataset.photoReplace = String(index);
          replace.textContent = 'تغيير';
          tile.appendChild(replace);

          wrap.appendChild(tile);
        } else {
          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'azul-photo-slot';
          add.dataset.photoAdd = String(index);
          add.setAttribute('aria-label', index === 0 ? 'إضافة الصورة الرئيسية' : `إضافة صورة ${index + 1}`);
          add.innerHTML = cameraSvg();
          if (index === 0) {
            const mainTag = document.createElement('span');
            mainTag.className = 'azul-photo-main-label';
            mainTag.textContent = 'Main';
            add.appendChild(mainTag);
          }
          wrap.appendChild(add);
        }

        gallery.appendChild(wrap);
      }

      const guidelines = document.createElement('div');
      guidelines.className = 'azul-photo-guidelines';
      guidelines.dir = 'rtl';
      guidelines.innerHTML = '<span class="azul-photo-guidelines-icon">i</span><strong>Photo<br>Guidelines</strong><span>أضف صورتين على الأقل، ويمكنك إضافة 5 صور كحد أقصى.</span>';
      gallery.appendChild(guidelines);

      if (hint) {
        hint.textContent = state.photoFiles.length < 2
          ? `أضف ${2 - state.photoFiles.length} صورة أخرى على الأقل.`
          : `تم اختيار ${state.photoFiles.length} صور. يمكنك إضافة المزيد حتى 5 صور.`;
      }
    }

    function chooseAt(index) {
      if (index >= MAX_PHOTOS) return;
      if (index >= state.photoFiles.length && state.photoFiles.length >= MAX_PHOTOS) {
        showToast('يمكنك إضافة 5 صور كحد أقصى');
        return;
      }
      targetSlot = index;
      input.value = '';
      input.click();
    }

    mainPreview.addEventListener('click', openManager);
    mainPreview.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openManager();
      }
    });

    gallery.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-photo-remove]');
      if (remove) {
        const index = Number(remove.dataset.photoRemove);
        const removed = state.photoFiles.splice(index, 1)[0];
        if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl);
        renderGallery();
        return;
      }

      const replace = event.target.closest('[data-photo-replace]');
      if (replace) {
        chooseAt(Number(replace.dataset.photoReplace));
        return;
      }

      const add = event.target.closest('[data-photo-add]');
      if (add) chooseAt(Number(add.dataset.photoAdd));
    });

    input.addEventListener('change', (event) => {
      const selectedFiles = Array.from(event.target.files || []);
      if (!selectedFiles.length) return;

      let cursor = targetSlot;
      let added = 0;
      let invalidType = false;
      let oversized = false;
      let limitReached = false;

      selectedFiles.forEach((file) => {
        if (cursor >= MAX_PHOTOS) {
          limitReached = true;
          return;
        }
        if (!allowedTypes.includes(file.type)) {
          invalidType = true;
          return;
        }
        if (file.size > MAX_FILE_SIZE) {
          oversized = true;
          return;
        }

        const previewUrl = URL.createObjectURL(file);
        const previous = state.photoFiles[cursor];
        if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
        state.photoFiles[cursor] = { file, previewUrl, uploadedUrl: '' };
        cursor += 1;
        added += 1;
      });

      state.photoFiles = state.photoFiles.filter(Boolean).slice(0, MAX_PHOTOS);
      renderGallery();
      input.value = '';

      if (limitReached) showToast('يمكنك إضافة 5 صور كحد أقصى');
      else if (invalidType) showToast('تم تجاهل ملف غير مدعوم. الصيغ المدعومة JPG وPNG وWEBP');
      else if (oversized) showToast('تم تجاهل صورة يتجاوز حجمها 12 ميغابايت');
      else if (added > 1) showToast(`تم اختيار ${added} صور بنجاح`);
    });

    back?.addEventListener('click', closeManager);
    save?.addEventListener('click', () => {
      if (state.photoFiles.length < 2) {
        showToast('يرجى إضافة صورتين على الأقل');
        return;
      }
      closeManager();
      showToast('تم حفظ اختيار الصور');
    });

    manager.addEventListener('click', (event) => {
      if (event.target === manager) closeManager();
    });

    renderGallery();
    updateMainPreview();
  }

  function bindToggleGroups() {
    document.querySelectorAll('[data-gender]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-gender]').forEach((b) => {
          b.classList.remove('is-selected');
          b.querySelector('.azul-ob-radio-dot').textContent = '';
        });
        btn.classList.add('is-selected');
        btn.querySelector('.azul-ob-radio-dot').textContent = '✓';
        state.gender = btn.dataset.gender;
      });
    });

    document.querySelectorAll('[data-privacy]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('[data-privacy]').forEach((b) => {
          b.classList.remove('is-selected');
          b.querySelector('.azul-ob-radio-dot').textContent = '';
        });
        btn.classList.add('is-selected');
        btn.querySelector('.azul-ob-radio-dot').textContent = '✓';
        state.photoPrivacy = btn.dataset.privacy;
      });
    });
  }

  function bindChips(containerId, stateKey) {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.querySelectorAll('.azul-ob-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        chip.classList.toggle('is-selected');
        state[stateKey] = Array.from(container.querySelectorAll('.azul-ob-chip.is-selected')).map(
          (c) => c.dataset.val
        );
      });
    });
  }

  function bindCounters() {
    const bio = document.getElementById('ob-bio');
    const bioCount = document.getElementById('ob-bio-count');
    if (bio && bioCount) {
      bio.addEventListener('input', () => {
        state.bio = bio.value;
        bioCount.textContent = bio.value.length;
      });
    }

    const height = document.getElementById('ob-height');
    const weight = document.getElementById('ob-weight');
    if (height) height.addEventListener('input', () => { state.height = height.value; });
    if (weight) weight.addEventListener('input', () => { state.weight = weight.value; });

    const notes = document.getElementById('ob-partner-notes');
    const notesCount = document.getElementById('ob-notes-count');
    if (notes && notesCount) {
      notes.addEventListener('input', () => {
        state.partnerNotes = notes.value;
        notesCount.textContent = notes.value.length;
      });
    }
  }

  function bindPartnerAgeRange() {
    const minEl = document.getElementById('ob-age-min');
    const maxEl = document.getElementById('ob-age-max');
    const labelEl = document.getElementById('ob-partner-age-label');
    const fillEl = document.getElementById('ob-range-fill');
    const rangeBox = minEl && minEl.closest('.azul-ob-dual-range');
    if (!minEl || !maxEl || !rangeBox) return;

    const MIN_AGE = 18;
    const MAX_AGE = 70;
    const THUMB_SIZE = 18;
    const SIDE_INSET = 14;

    // Keep both controls on the same 18–70 scale.
    [minEl, maxEl].forEach((el) => {
      el.min = String(MIN_AGE);
      el.max = String(MAX_AGE);
    });

    function updateRange(changedEl) {
      let minVal = Math.max(MIN_AGE, Math.min(MAX_AGE, Number(minEl.value)));
      let maxVal = Math.max(MIN_AGE, Math.min(MAX_AGE, Number(maxEl.value)));

      // Keep at least one year between the two handles.
      if (minVal >= maxVal) {
        if (changedEl === minEl) {
          minVal = Math.max(MIN_AGE, maxVal - 1);
          minEl.value = String(minVal);
        } else {
          maxVal = Math.min(MAX_AGE, minVal + 1);
          maxEl.value = String(maxVal);
        }
      }

      state.partnerAgeMin = minVal;
      state.partnerAgeMax = maxVal;
      if (labelEl) labelEl.textContent = `${minVal} - ${maxVal} سنة`;

      if (fillEl) {
        const boxWidth = rangeBox.clientWidth;
        const inputWidth = Math.max(0, boxWidth - SIDE_INSET * 2);
        // Native range thumbs travel between the centers of their end positions.
        const travel = Math.max(0, inputWidth - THUMB_SIZE);
        const minPct = (minVal - MIN_AGE) / (MAX_AGE - MIN_AGE);
        const maxPct = (maxVal - MIN_AGE) / (MAX_AGE - MIN_AGE);
        const minCenter = SIDE_INSET + THUMB_SIZE / 2 + travel * minPct;
        const maxCenter = SIDE_INSET + THUMB_SIZE / 2 + travel * maxPct;
        fillEl.style.left = `${minCenter}px`;
        fillEl.style.width = `${Math.max(0, maxCenter - minCenter)}px`;
      }
    }

    minEl.addEventListener('input', () => updateRange(minEl));
    maxEl.addEventListener('input', () => updateRange(maxEl));
    window.addEventListener('resize', () => updateRange());

    // The onboarding steps are initially hidden. Recalculate the fill as soon
    // as step 3 becomes visible so the purple segment never collapses to 0px.
    if (typeof ResizeObserver !== 'undefined') {
      const rangeObserver = new ResizeObserver(() => updateRange());
      rangeObserver.observe(rangeBox);
    }
    requestAnimationFrame(() => updateRange());
    setTimeout(() => updateRange(), 120);
  }


  function bindMarriageTimelinePicker() {
    const select = document.getElementById('ob-timeline');
    const trigger = document.getElementById('ob-timeline-trigger');
    const label = document.getElementById('ob-timeline-label');
    const modal = document.getElementById('ob-timeline-modal');
    const optionsHost = document.getElementById('ob-timeline-options');
    if (!select || !trigger || !label || !modal || !optionsHost) return;
    const close = () => {
      modal.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      document.body.classList.remove('azul-ob-timeline-open');
    };
    const sync = () => {
      label.textContent = select.options[select.selectedIndex]?.text || select.value;
      optionsHost.querySelectorAll('[data-timeline-value]').forEach((item) => {
        const active = item.dataset.timelineValue === select.value;
        item.classList.toggle('is-selected', active);
        item.setAttribute('aria-checked', active ? 'true' : 'false');
        const mark = item.querySelector('.azul-ob-timeline-radio');
        if (mark) mark.textContent = active ? '✓' : '';
      });
    };
    optionsHost.innerHTML = Array.from(select.options).map((option) => {
      const value = option.value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      return `<button type="button" class="azul-ob-timeline-option" data-timeline-value="${value}" role="radio" aria-checked="false"><span class="azul-ob-timeline-option-text">${option.text}</span><span class="azul-ob-timeline-radio" aria-hidden="true"></span></button>`;
    }).join('');
    trigger.addEventListener('click', () => {
      sync(); modal.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      document.body.classList.add('azul-ob-timeline-open');
    });
    optionsHost.addEventListener('click', (event) => {
      const option = event.target.closest('[data-timeline-value]');
      if (!option) return;
      select.value = option.dataset.timelineValue;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      sync(); close();
    });
    modal.querySelectorAll('[data-timeline-close]').forEach((el) => el.addEventListener('click', close));
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !modal.hidden) close();
    });
    select.addEventListener('change', sync);
    sync();
  }

  function bindVerification() {
    const btn = document.getElementById('ob-start-verify');
    const input = document.getElementById('ob-selfie-input');
    const status = document.getElementById('ob-verify-status');
    const modal = document.getElementById('ob-selfie-modal');
    const video = document.getElementById('ob-selfie-video');
    const preview = document.getElementById('ob-selfie-preview');
    const stage = document.getElementById('ob-selfie-camera-stage');
    const message = document.getElementById('ob-selfie-camera-message');
    const error = document.getElementById('ob-selfie-camera-error');
    const capture = document.getElementById('ob-selfie-capture');
    const retake = document.getElementById('ob-selfie-retake');
    const confirm = document.getElementById('ob-selfie-confirm');
    const fallback = document.getElementById('ob-selfie-fallback');
    const close = document.getElementById('ob-selfie-close');
    if (!btn || !input || !modal || !video) return;

    let cameraStream = null;
    let capturedBlob = null;
    let capturedUrl = '';

    const stopCamera = () => {
      if (cameraStream) cameraStream.getTracks().forEach(track => track.stop());
      cameraStream = null;
      video.srcObject = null;
    };
    const resetCaptureView = () => {
      capturedBlob = null;
      if (capturedUrl) URL.revokeObjectURL(capturedUrl);
      capturedUrl = '';
      preview.removeAttribute('src');
      preview.hidden = true;
      video.hidden = true;
      video.controls = false;
      video.removeAttribute('controls');
      video.setAttribute('disablepictureinpicture', '');
      stage.classList.remove('camera-live');
      capture.hidden = false;
      retake.hidden = true;
      confirm.hidden = true;
      message.hidden = false;
    };
    const closeModal = () => {
      modal.hidden = true;
      stopCamera();
      document.body.classList.remove('azul-selfie-open');
    };
    const openModal = async () => {
      resetCaptureView();
      error.hidden = true;
      error.textContent = '';
      fallback.hidden = true;
      modal.hidden = false;
      document.body.classList.add('azul-selfie-open');
      message.textContent = 'جارٍ تشغيل الكاميرا الأمامية…';
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('لا يدعم هذا المتصفح تشغيل الكاميرا المباشرة. يمكنك فتح كاميرا الجهاز بدلاً من ذلك.');
        }
        cameraStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'user' }, width: { ideal: 960 }, height: { ideal: 960 } }
        });
        video.controls = false;
        video.removeAttribute('controls');
        video.setAttribute('disablepictureinpicture', '');
        video.srcObject = cameraStream;
        await video.play();
        // Reveal the video only after the front camera has produced a real preview.
        if (video.readyState < 2) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('تعذر بدء معاينة الكاميرا. أعد المحاولة.')), 7000);
            video.addEventListener('loadeddata', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
        }
        video.hidden = false;
        stage.classList.add('camera-live');
        message.textContent = 'ضع وجهك داخل الإطار';
      } catch (err) {
        stopCamera();
        video.hidden = true;
        stage.classList.remove('camera-live');
        message.hidden = true;
        error.textContent = err && err.name === 'NotAllowedError'
          ? 'لم يتم السماح بالوصول إلى الكاميرا. اسمح للتطبيق باستخدام الكاميرا ثم أعد المحاولة.'
          : (err && err.message ? err.message : 'تعذر تشغيل الكاميرا.');
        error.hidden = false;
        fallback.hidden = false;
      }
    };

    if (status) status.hidden = true;
    btn.addEventListener('click', openModal);
    close.addEventListener('click', closeModal);
    modal.addEventListener('click', (event) => { if (event.target === modal) closeModal(); });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !modal.hidden) closeModal();
    });
    fallback.addEventListener('click', () => { closeModal(); input.click(); });

    capture.addEventListener('click', () => {
      if (!cameraStream || !video.videoWidth || !video.videoHeight) {
        error.textContent = 'انتظر حتى تظهر معاينة الكاميرا ثم حاول مجدداً.';
        error.hidden = false;
        return;
      }
      const canvas = document.createElement('canvas');
      const maxSide = 1440;
      const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      // Mirror the preview so the saved selfie feels natural to the user.
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (!blob) {
          error.textContent = 'تعذر تجهيز الصورة. حاول مرة أخرى.';
          error.hidden = false;
          return;
        }
        capturedBlob = blob;
        if (capturedUrl) URL.revokeObjectURL(capturedUrl);
        capturedUrl = URL.createObjectURL(blob);
        preview.src = capturedUrl;
        preview.hidden = false;
        video.hidden = true;
        stage.classList.remove('camera-live');
        message.hidden = true;
        capture.hidden = true;
        retake.hidden = false;
        confirm.hidden = false;
        error.hidden = true;
        stopCamera();
      }, 'image/jpeg', 0.9);
    });

    retake.addEventListener('click', async () => {
      resetCaptureView();
      await openModal();
    });
    confirm.addEventListener('click', () => {
      if (!capturedBlob) return;
      selfieFile = new File([capturedBlob], `azul-selfie-${Date.now()}.jpg`, { type: 'image/jpeg' });
      state.selfieVerified = true;
      if (status) {
        status.textContent = 'تم التقاط صورة السيلفي — جاهزة للإرسال الآمن';
        status.hidden = false;
      }
      closeModal();
      showToast('تم تجهيز صورة التحقق بنجاح');
    });

    input.addEventListener('change', (e) => {
      selfieFile = e.target.files && e.target.files[0] ? e.target.files[0] : null;
      state.selfieVerified = false;
      if (status && selfieFile) {
        status.textContent = 'تم اختيار صورة السيلفي — جاهزة للإرسال الآمن';
        status.hidden = false;
      } else if (status) status.hidden = true;
    });
  }

  function collectFormValues() {
    state.city = document.getElementById('ob-city-country')?.value || state.city;
    state.age = Number(document.getElementById('ob-age')?.value || state.age);
    state.profession = document.getElementById('ob-profession')?.value.trim() || '';
    state.maritalStatus = document.getElementById('ob-marital')?.value || state.maritalStatus;
    state.bio = document.getElementById('ob-bio')?.value.trim() || '';
    state.height = document.getElementById('ob-height')?.value || '';
    state.weight = document.getElementById('ob-weight')?.value || '';

    state.prefLocation = document.getElementById('ob-pref-location')?.value || state.prefLocation;
    state.prefEducation = document.getElementById('ob-pref-edu')?.value || state.prefEducation;
    state.prefMarital = document.getElementById('ob-pref-marital')?.value || state.prefMarital;
    state.prefReligion = document.getElementById('ob-pref-religion')?.value || state.prefReligion || 'لا يشترط';
    state.prefWork = document.getElementById('ob-pref-work')?.value || state.prefWork;
    state.prefSmoking = document.getElementById('ob-pref-smoking')?.value || state.prefSmoking;
    state.partnerNotes = document.getElementById('ob-partner-notes')?.value.trim() || '';

    state.blurPhotos = false;
    state.marriageTimeline = document.getElementById('ob-timeline')?.value || state.marriageTimeline;
    state.contactPreference = '';
    state.pledgeAccepted = Boolean(document.getElementById('ob-pledge-2')?.checked);
  }


  function bindProfilePickers() {
    const professionInput = document.getElementById('ob-profession');
    const maritalSelect = document.getElementById('ob-marital');
    if (!professionInput || !maritalSelect) return;

    const countryOptions = [{"ar": "آيسلندا", "en": "Iceland"}, {"ar": "أذربيجان", "en": "Azerbaijan"}, {"ar": "أرمينيا", "en": "Armenia"}, {"ar": "أروبا", "en": "Aruba"}, {"ar": "أستراليا", "en": "Australia"}, {"ar": "أفغانستان", "en": "Afghanistan"}, {"ar": "ألبانيا", "en": "Albania"}, {"ar": "ألمانيا", "en": "Germany"}, {"ar": "أنتاركتيكا", "en": "Antarctica"}, {"ar": "أنتيغوا وبربودا", "en": "Antigua and Barbuda"}, {"ar": "أندورا", "en": "Andorra"}, {"ar": "أنغولا", "en": "Angola"}, {"ar": "أنغويلا", "en": "Anguilla"}, {"ar": "أورغواي", "en": "Uruguay"}, {"ar": "أوزبكستان", "en": "Uzbekistan"}, {"ar": "أوغندا", "en": "Uganda"}, {"ar": "أوكرانيا", "en": "Ukraine"}, {"ar": "أيرلندا", "en": "Ireland"}, {"ar": "إثيوبيا", "en": "Ethiopia"}, {"ar": "إريتريا", "en": "Eritrea"}, {"ar": "إسبانيا", "en": "Spain"}, {"ar": "إستونيا", "en": "Estonia"}, {"ar": "إسواتيني", "en": "Eswatini"}, {"ar": "إندونيسيا", "en": "Indonesia"}, {"ar": "إيران", "en": "Iran, Islamic Republic of"}, {"ar": "إيطاليا", "en": "Italy"}, {"ar": "الأرجنتين", "en": "Argentina"}, {"ar": "الأردن", "en": "Jordan"}, {"ar": "الأقاليم الجنوبية الفرنسية", "en": "French Southern Territories"}, {"ar": "الإقليم البريطاني في المحيط الهندي", "en": "British Indian Ocean Territory"}, {"ar": "الإكوادور", "en": "Ecuador"}, {"ar": "الإمارات العربية المتحدة", "en": "United Arab Emirates"}, {"ar": "البحرين", "en": "Bahrain"}, {"ar": "البرازيل", "en": "Brazil"}, {"ar": "البرتغال", "en": "Portugal"}, {"ar": "البوسنة والهرسك", "en": "Bosnia and Herzegovina"}, {"ar": "التشيك", "en": "Czechia"}, {"ar": "الجبل الأسود", "en": "Montenegro"}, {"ar": "الجزائر", "en": "Algeria"}, {"ar": "الدانمرك", "en": "Denmark"}, {"ar": "الرأس الأخضر", "en": "Cabo Verde"}, {"ar": "السلفادور", "en": "El Salvador"}, {"ar": "السنغال", "en": "Senegal"}, {"ar": "السودان", "en": "Sudan"}, {"ar": "السويد", "en": "Sweden"}, {"ar": "الصحراء الغربية", "en": "Western Sahara"}, {"ar": "الصومال", "en": "Somalia"}, {"ar": "الصين", "en": "China"}, {"ar": "العراق", "en": "Iraq"}, {"ar": "الغابون", "en": "Gabon"}, {"ar": "الفاتيكان", "en": "Holy See (Vatican City State)"}, {"ar": "الفلبين", "en": "Philippines"}, {"ar": "الكاميرون", "en": "Cameroon"}, {"ar": "الكونغو - برازافيل", "en": "Congo"}, {"ar": "الكونغو - كينشاسا", "en": "Congo, The Democratic Republic of the"}, {"ar": "الكويت", "en": "Kuwait"}, {"ar": "المغرب", "en": "Morocco"}, {"ar": "المكسيك", "en": "Mexico"}, {"ar": "المملكة العربية السعودية", "en": "Saudi Arabia"}, {"ar": "المملكة المتحدة", "en": "United Kingdom"}, {"ar": "النرويج", "en": "Norway"}, {"ar": "النمسا", "en": "Austria"}, {"ar": "النيجر", "en": "Niger"}, {"ar": "الهند", "en": "India"}, {"ar": "الولايات المتحدة", "en": "United States"}, {"ar": "اليابان", "en": "Japan"}, {"ar": "اليمن", "en": "Yemen"}, {"ar": "اليونان", "en": "Greece"}, {"ar": "بابوا غينيا الجديدة", "en": "Papua New Guinea"}, {"ar": "باراغواي", "en": "Paraguay"}, {"ar": "باكستان", "en": "Pakistan"}, {"ar": "بالاو", "en": "Palau"}, {"ar": "بربادوس", "en": "Barbados"}, {"ar": "برمودا", "en": "Bermuda"}, {"ar": "بروناي", "en": "Brunei Darussalam"}, {"ar": "بلجيكا", "en": "Belgium"}, {"ar": "بلغاريا", "en": "Bulgaria"}, {"ar": "بليز", "en": "Belize"}, {"ar": "بنغلاديش", "en": "Bangladesh"}, {"ar": "بنما", "en": "Panama"}, {"ar": "بنين", "en": "Benin"}, {"ar": "بوتان", "en": "Bhutan"}, {"ar": "بوتسوانا", "en": "Botswana"}, {"ar": "بورتوريكو", "en": "Puerto Rico"}, {"ar": "بوركينا فاسو", "en": "Burkina Faso"}, {"ar": "بوروندي", "en": "Burundi"}, {"ar": "بولندا", "en": "Poland"}, {"ar": "بوليفيا", "en": "Bolivia, Plurinational State of"}, {"ar": "بولينيزيا الفرنسية", "en": "French Polynesia"}, {"ar": "بيرو", "en": "Peru"}, {"ar": "بيلاروس", "en": "Belarus"}, {"ar": "تايلاند", "en": "Thailand"}, {"ar": "تايوان", "en": "Taiwan, Province of China"}, {"ar": "تركمانستان", "en": "Turkmenistan"}, {"ar": "تركيا", "en": "Türkiye"}, {"ar": "ترينيداد وتوباغو", "en": "Trinidad and Tobago"}, {"ar": "تشاد", "en": "Chad"}, {"ar": "تشيلي", "en": "Chile"}, {"ar": "تنزانيا", "en": "Tanzania, United Republic of"}, {"ar": "توغو", "en": "Togo"}, {"ar": "توفالو", "en": "Tuvalu"}, {"ar": "توكيلاو", "en": "Tokelau"}, {"ar": "تونس", "en": "Tunisia"}, {"ar": "تونغا", "en": "Tonga"}, {"ar": "تيمور - ليشتي", "en": "Timor-Leste"}, {"ar": "جامايكا", "en": "Jamaica"}, {"ar": "جبل طارق", "en": "Gibraltar"}, {"ar": "جزر آلاند", "en": "Åland Islands"}, {"ar": "جزر البهاما", "en": "Bahamas"}, {"ar": "جزر القمر", "en": "Comoros"}, {"ar": "جزر المارتينيك", "en": "Martinique"}, {"ar": "جزر المالديف", "en": "Maldives"}, {"ar": "جزر الولايات المتحدة النائية", "en": "United States Minor Outlying Islands"}, {"ar": "جزر بيتكيرن", "en": "Pitcairn"}, {"ar": "جزر توركس وكايكوس", "en": "Turks and Caicos Islands"}, {"ar": "جزر سليمان", "en": "Solomon Islands"}, {"ar": "جزر فارو", "en": "Faroe Islands"}, {"ar": "جزر فوكلاند", "en": "Falkland Islands (Malvinas)"}, {"ar": "جزر فيرجن الأمريكية", "en": "Virgin Islands, U.S."}, {"ar": "جزر فيرجن البريطانية", "en": "Virgin Islands, British"}, {"ar": "جزر كايمان", "en": "Cayman Islands"}, {"ar": "جزر كوك", "en": "Cook Islands"}, {"ar": "جزر كوكوس (كيلينغ)", "en": "Cocos (Keeling) Islands"}, {"ar": "جزر مارشال", "en": "Marshall Islands"}, {"ar": "جزر ماريانا الشمالية", "en": "Northern Mariana Islands"}, {"ar": "جزر والس وفوتونا", "en": "Wallis and Futuna"}, {"ar": "جزيرة بوفيه", "en": "Bouvet Island"}, {"ar": "جزيرة كريسماس", "en": "Christmas Island"}, {"ar": "جزيرة مان", "en": "Isle of Man"}, {"ar": "جزيرة نورفولك", "en": "Norfolk Island"}, {"ar": "جزيرة هيرد وجزر ماكدونالد", "en": "Heard Island and McDonald Islands"}, {"ar": "جمهورية أفريقيا الوسطى", "en": "Central African Republic"}, {"ar": "جمهورية الدومينيكان", "en": "Dominican Republic"}, {"ar": "جنوب أفريقيا", "en": "South Africa"}, {"ar": "جنوب السودان", "en": "South Sudan"}, {"ar": "جورجيا", "en": "Georgia"}, {"ar": "جورجيا الجنوبية وجزر ساندويتش الجنوبية", "en": "South Georgia and the South Sandwich Islands"}, {"ar": "جيبوتي", "en": "Djibouti"}, {"ar": "جيرسي", "en": "Jersey"}, {"ar": "دومينيكا", "en": "Dominica"}, {"ar": "رواندا", "en": "Rwanda"}, {"ar": "روسيا", "en": "Russian Federation"}, {"ar": "رومانيا", "en": "Romania"}, {"ar": "روينيون", "en": "Réunion"}, {"ar": "زامبيا", "en": "Zambia"}, {"ar": "زيمبابوي", "en": "Zimbabwe"}, {"ar": "ساحل العاج", "en": "Côte d'Ivoire"}, {"ar": "ساموا", "en": "Samoa"}, {"ar": "ساموا الأمريكية", "en": "American Samoa"}, {"ar": "سان بارتليمي", "en": "Saint Barthélemy"}, {"ar": "سان بيير ومكويلون", "en": "Saint Pierre and Miquelon"}, {"ar": "سان مارتن", "en": "Saint Martin (French part)"}, {"ar": "سان مارينو", "en": "San Marino"}, {"ar": "سانت فنسنت وجزر غرينادين", "en": "Saint Vincent and the Grenadines"}, {"ar": "سانت كيتس ونيفيس", "en": "Saint Kitts and Nevis"}, {"ar": "سانت لوسيا", "en": "Saint Lucia"}, {"ar": "سانت مارتن", "en": "Sint Maarten (Dutch part)"}, {"ar": "سانت هيلينا", "en": "Saint Helena, Ascension and Tristan da Cunha"}, {"ar": "ساو تومي وبرينسيبي", "en": "Sao Tome and Principe"}, {"ar": "سريلانكا", "en": "Sri Lanka"}, {"ar": "سفالبارد وجان ماين", "en": "Svalbard and Jan Mayen"}, {"ar": "سلوفاكيا", "en": "Slovakia"}, {"ar": "سلوفينيا", "en": "Slovenia"}, {"ar": "سنغافورة", "en": "Singapore"}, {"ar": "سوريا", "en": "Syrian Arab Republic"}, {"ar": "سورينام", "en": "Suriname"}, {"ar": "سويسرا", "en": "Switzerland"}, {"ar": "سيراليون", "en": "Sierra Leone"}, {"ar": "سيشل", "en": "Seychelles"}, {"ar": "صربيا", "en": "Serbia"}, {"ar": "طاجيكستان", "en": "Tajikistan"}, {"ar": "عُمان", "en": "Oman"}, {"ar": "غامبيا", "en": "Gambia"}, {"ar": "غانا", "en": "Ghana"}, {"ar": "غرينادا", "en": "Grenada"}, {"ar": "غرينلاند", "en": "Greenland"}, {"ar": "غواتيمالا", "en": "Guatemala"}, {"ar": "غوادلوب", "en": "Guadeloupe"}, {"ar": "غوام", "en": "Guam"}, {"ar": "غويانا الفرنسية", "en": "French Guiana"}, {"ar": "غيانا", "en": "Guyana"}, {"ar": "غيرنزي", "en": "Guernsey"}, {"ar": "غينيا", "en": "Guinea"}, {"ar": "غينيا الاستوائية", "en": "Equatorial Guinea"}, {"ar": "غينيا بيساو", "en": "Guinea-Bissau"}, {"ar": "فانواتو", "en": "Vanuatu"}, {"ar": "فرنسا", "en": "France"}, {"ar": "فلسطين", "en": "Palestine, State of"}, {"ar": "فنزويلا", "en": "Venezuela, Bolivarian Republic of"}, {"ar": "فنلندا", "en": "Finland"}, {"ar": "فيتنام", "en": "Viet Nam"}, {"ar": "فيجي", "en": "Fiji"}, {"ar": "قبرص", "en": "Cyprus"}, {"ar": "قطر", "en": "Qatar"}, {"ar": "قيرغيزستان", "en": "Kyrgyzstan"}, {"ar": "كازاخستان", "en": "Kazakhstan"}, {"ar": "كاليدونيا الجديدة", "en": "New Caledonia"}, {"ar": "كرواتيا", "en": "Croatia"}, {"ar": "كمبوديا", "en": "Cambodia"}, {"ar": "كندا", "en": "Canada"}, {"ar": "كوبا", "en": "Cuba"}, {"ar": "كوراساو", "en": "Curaçao"}, {"ar": "كوريا الجنوبية", "en": "Korea, Republic of"}, {"ar": "كوريا الشمالية", "en": "Korea, Democratic People's Republic of"}, {"ar": "كوستاريكا", "en": "Costa Rica"}, {"ar": "كولومبيا", "en": "Colombia"}, {"ar": "كيريباتي", "en": "Kiribati"}, {"ar": "كينيا", "en": "Kenya"}, {"ar": "لاتفيا", "en": "Latvia"}, {"ar": "لاوس", "en": "Lao People's Democratic Republic"}, {"ar": "لبنان", "en": "Lebanon"}, {"ar": "لوكسمبورغ", "en": "Luxembourg"}, {"ar": "ليبيا", "en": "Libya"}, {"ar": "ليبيريا", "en": "Liberia"}, {"ar": "ليتوانيا", "en": "Lithuania"}, {"ar": "ليختنشتاين", "en": "Liechtenstein"}, {"ar": "ليسوتو", "en": "Lesotho"}, {"ar": "مالطا", "en": "Malta"}, {"ar": "مالي", "en": "Mali"}, {"ar": "ماليزيا", "en": "Malaysia"}, {"ar": "مايوت", "en": "Mayotte"}, {"ar": "مدغشقر", "en": "Madagascar"}, {"ar": "مصر", "en": "Egypt"}, {"ar": "مقدونيا الشمالية", "en": "North Macedonia"}, {"ar": "ملاوي", "en": "Malawi"}, {"ar": "منطقة ماكاو الإدارية الخاصة", "en": "Macao"}, {"ar": "منغوليا", "en": "Mongolia"}, {"ar": "موريتانيا", "en": "Mauritania"}, {"ar": "موريشيوس", "en": "Mauritius"}, {"ar": "موزمبيق", "en": "Mozambique"}, {"ar": "مولدوفا", "en": "Moldova, Republic of"}, {"ar": "موناكو", "en": "Monaco"}, {"ar": "مونتسرات", "en": "Montserrat"}, {"ar": "ميانمار (بورما)", "en": "Myanmar"}, {"ar": "ميكرونيزيا", "en": "Micronesia, Federated States of"}, {"ar": "ناميبيا", "en": "Namibia"}, {"ar": "ناورو", "en": "Nauru"}, {"ar": "نيبال", "en": "Nepal"}, {"ar": "نيجيريا", "en": "Nigeria"}, {"ar": "نيكاراغوا", "en": "Nicaragua"}, {"ar": "نيوزيلندا", "en": "New Zealand"}, {"ar": "نيوي", "en": "Niue"}, {"ar": "هايتي", "en": "Haiti"}, {"ar": "هندوراس", "en": "Honduras"}, {"ar": "هنغاريا", "en": "Hungary"}, {"ar": "هولندا", "en": "Netherlands"}, {"ar": "هولندا الكاريبية", "en": "Bonaire, Sint Eustatius and Saba"}, {"ar": "هونغ كونغ الصينية (منطقة إدارية خاصة)", "en": "Hong Kong"}];
    countryOptions.splice(0, countryOptions.length, ...countryOptions
      .filter((country) => !/israel|إسرائيل/i.test(`${country.ar} ${country.en}`))
      .sort((a, b) => a.ar.localeCompare(b.ar, 'ar')));
    const professionOptions = Array.from(document.querySelectorAll('#ob-profession-options option'))
      .map((option) => option.value).filter(Boolean);
    const professionWrap = professionInput.closest('.azul-ob-input-wrap');
    const selectIds = ['ob-marital', 'ob-age', 'ob-city-country', 'ob-pref-location', 'ob-pref-edu', 'ob-pref-marital', 'ob-pref-work', 'ob-pref-smoking'];
    const selects = selectIds.map((id) => document.getElementById(id)).filter(Boolean);
    if (!professionWrap || !selects.length) return;

    professionInput.readOnly = true;
    professionInput.setAttribute('aria-haspopup', 'dialog');
    professionInput.setAttribute('aria-label', 'اختر المهنة أو اكتب مهنة يدوياً');
    professionInput.placeholder = 'اختر مهنتك أو اكتبها يدوياً';
    professionInput.classList.add('azul-ob-picker-value');

    const triggers = new Map();
    selects.forEach((select) => {
      const wrap = select.closest('.azul-ob-select-wrap');
      if (!wrap) return;
      select.tabIndex = -1;
      select.setAttribute('aria-hidden', 'true');
      select.classList.add('azul-ob-native-hidden');
      const oldChevron = wrap.querySelector('.azul-ob-chev');
      if (oldChevron) oldChevron.hidden = true;
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'azul-ob-picker-trigger';
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.innerHTML = '<span class="azul-ob-picker-current"></span><span class="azul-ob-picker-chevron" aria-hidden="true"></span>';
      wrap.insertBefore(trigger, select);
      triggers.set(select.id, trigger);
    });

    const modal = document.createElement('div');
    modal.className = 'azul-ob-picker-overlay';
    modal.hidden = true;
    modal.innerHTML = `
      <div class="azul-ob-picker-backdrop" data-picker-close></div>
      <section class="azul-ob-picker-sheet" role="dialog" aria-modal="true" aria-labelledby="azul-ob-picker-title">
        <div class="azul-ob-picker-handle"></div>
        <div class="azul-ob-picker-heading">
          <div><span class="azul-ob-picker-kicker">AZUL</span><h2 id="azul-ob-picker-title"></h2></div>
          <button type="button" class="azul-ob-picker-close" aria-label="إغلاق" data-picker-close>×</button>
        </div>
        <div class="azul-ob-picker-search-wrap" hidden><span class="azul-ob-picker-search-icon">⌕</span><input class="azul-ob-picker-search" type="search" placeholder="ابحث هنا..." autocomplete="off" /></div>
        <div class="azul-ob-picker-list" role="listbox"></div>
        <div class="azul-ob-picker-custom" hidden><button type="button" class="azul-ob-picker-use-custom">استخدام هذه المهنة</button></div>
      </section>`;
    document.body.appendChild(modal);

    const title = modal.querySelector('#azul-ob-picker-title');
    const searchWrap = modal.querySelector('.azul-ob-picker-search-wrap');
    const search = modal.querySelector('.azul-ob-picker-search');
    const list = modal.querySelector('.azul-ob-picker-list');
    const customWrap = modal.querySelector('.azul-ob-picker-custom');
    const customButton = modal.querySelector('.azul-ob-picker-use-custom');
    let activeType = '';
    let activeSelect = null;
    let previousFocus = null;

    function syncSelectLabel(select) {
      const trigger = triggers.get(select.id);
      if (!trigger) return;
      const fullLabel = select.id === 'ob-age'
        ? String(select.value || select.options[select.selectedIndex]?.textContent || '26')
        : (select.options[select.selectedIndex]?.textContent || 'اختر');
      // Keep country names complete in the picker list and stored select value,
      // but show no more than the first two words in the compact field itself.
      const isCountryField = select.id === 'ob-city-country' || select.id === 'ob-pref-location';
      const fieldLabel = isCountryField
        ? fullLabel.trim().split(/\s+/).slice(0, 2).join(' ')
        : fullLabel;
      const current = trigger.querySelector('.azul-ob-picker-current');
      if (current) {
        current.textContent = fieldLabel;
        if (select.id === 'ob-age') {
          current.style.display = 'block';
          current.style.visibility = 'visible';
          current.style.opacity = '1';
          current.style.color = '#352346';
          current.style.fontWeight = '700';
          current.style.textAlign = 'center';
        }
      }
      trigger.setAttribute('aria-label', fullLabel);
      trigger.title = fullLabel;
    }
    selects.forEach(syncSelectLabel);
    const ageSelectForLabel = document.getElementById('ob-age');
    if (ageSelectForLabel) ageSelectForLabel.addEventListener('change', () => syncSelectLabel(ageSelectForLabel));

    function closePicker() {
      if (modal.hidden) return;
      modal.hidden = true;
      document.body.classList.remove('azul-ob-picker-open');
      search.value = '';
      if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus({ preventScroll: true });
    }

    function choose(value) {
      if (activeType === 'profession') {
        professionInput.value = value;
        professionInput.dispatchEvent(new Event('input', { bubbles: true }));
        professionInput.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (activeSelect) {
        let option = Array.from(activeSelect.options).find((item) => item.value === value);
        if (!option) {
          option = new Option(value, value, true, true);
          activeSelect.add(option);
        }
        activeSelect.value = value;
        activeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        syncSelectLabel(activeSelect);
      }
      closePicker();
    }

    function renderOptions(query = '') {
      const q = query.trim().toLocaleLowerCase();
      list.replaceChildren();
      let entries = [];
      if (activeType === 'profession') {
        entries = professionOptions.map((value) => ({ value, label: value, search: value }));
      } else if (activeType === 'country') {
        entries = countryOptions.map((country) => ({
            value: country.ar, label: country.ar, detail: country.en,
            search: `${country.ar} ${country.en}`
          }));
      } else {
        entries = Array.from(activeSelect.options).map((option) => ({
          value: option.value, label: option.textContent, search: `${option.value} ${option.textContent}`
        }));
      }
      const filtered = entries.filter((item) => !q || item.search.toLocaleLowerCase().includes(q));
      // Always bring the filtered matches to the top of the existing list.
      // Keep the sheet dimensions and screen position unchanged while typing.
      list.scrollTop = 0;
      filtered.forEach((item) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'azul-ob-picker-option';
        button.setAttribute('role', 'option');
        const label = document.createElement('span');
        label.textContent = item.label;
        button.appendChild(label);
        if (item.detail) {
          const detail = document.createElement('small');
          detail.textContent = item.detail;
          detail.style.cssText = 'display:block;opacity:.58;font-size:11px;margin-top:2px;font-weight:500';
          button.appendChild(detail);
        }
        const selected = activeType === 'profession'
          ? professionInput.value === item.value
          : activeType === 'country'
            ? (activeSelect.value === item.value)
            : activeSelect.value === item.value;
        button.setAttribute('aria-selected', selected ? 'true' : 'false');
        if (selected) button.classList.add('is-selected');
        button.addEventListener('click', () => choose(item.value));
        list.appendChild(button);
      });
      if (!filtered.length) {
        const empty = document.createElement('div');
        empty.className = 'azul-ob-picker-empty';
        empty.textContent = 'لا توجد نتائج مطابقة';
        list.appendChild(empty);
      }
      const customText = query.trim();
      customWrap.hidden = activeType !== 'profession' || !customText ||
        professionOptions.some((value) => value.toLocaleLowerCase() === customText.toLocaleLowerCase());
      customButton.textContent = customText ? `استخدام «${customText}»` : 'استخدام هذه المهنة';
    }

    function openPicker(type, trigger, select = null) {
      activeType = type;
      activeSelect = select;
      previousFocus = trigger;
      title.textContent = type === 'profession' ? 'اختر مهنتك' :
        type === 'country' ? (select?.id === 'ob-city-country' ? 'اختر الدولة' : 'اختر مكان الإقامة المفضل') :
        select?.id === 'ob-age' ? 'اختر العمر' :
        select?.id === 'ob-pref-edu' ? 'اختر المستوى التعليمي' :
        select?.id === 'ob-pref-marital' ? 'اختر الحالة الاجتماعية المفضلة' :
        select?.id === 'ob-pref-work' ? 'اختر عمل الشريك' :
        select?.id === 'ob-pref-smoking' ? 'اختر تفضيل التدخين' : 'اختر الحالة الاجتماعية';
      searchWrap.hidden = type !== 'profession' && type !== 'country';
      search.placeholder = type === 'country' ? 'ابحث عن الدولة بالعربية أو الإنجليزية' : 'ابحث عن مهنتك أو اكتبها';
      customWrap.hidden = type !== 'profession';
      modal.hidden = false;
      document.body.classList.add('azul-ob-picker-open');
      // Opening any picker must not summon the mobile keyboard.
      // The keyboard appears only after the user explicitly taps the search field.
      search.value = '';
      renderOptions('');
    }

    professionInput.addEventListener('click', () => openPicker('profession', professionInput));
    professionInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
        event.preventDefault(); openPicker('profession', professionInput);
      }
    });
    selects.forEach((select) => {
      const trigger = triggers.get(select.id);
      if (!trigger) return;
      trigger.addEventListener('click', () => openPicker(
        (select.id === 'ob-pref-location' || select.id === 'ob-city-country') ? 'country' : 'select', trigger, select
      ));
    });
    search.addEventListener('input', () => renderOptions(search.value));
    customButton.addEventListener('click', () => {
      const value = search.value.trim();
      if (value) choose(value);
    });
    modal.addEventListener('click', (event) => {
      if (event.target.closest('[data-picker-close]')) closePicker();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !modal.hidden) closePicker();
    });

    // V48 — Keep the picker sheet at its original size and position even when
    // the mobile keyboard opens. The keyboard may cover the lower portion;
    // filtered search matches are reset to the top of the list so the requested
    // country remains immediately visible without shrinking the sheet.
    const pickerLayoutHeight = Math.max(320, window.innerHeight || document.documentElement.clientHeight || 0);
    modal.style.setProperty('--azul-picker-layout-height', `${pickerLayoutHeight}px`);
    modal.style.setProperty('--azul-picker-sheet-max-height', `${Math.round(pickerLayoutHeight * 0.68)}px`);

  }
  function bindNavigation() {
    document.getElementById('azul-ob-top-back')?.addEventListener('click', () => {
      if (currentStep > 1) goToStep(currentStep - 1);
    });

    // Step 1: profile photos are mandatory (minimum 2, maximum 5).
    document.getElementById('ob-next-1')?.addEventListener('click', () => {
      collectFormValues();
      if (state.photoFiles.length < 2 || state.photoFiles.length > 5) {
        showToast('يرجى إضافة صورتين على الأقل وبحد أقصى 5 صور');
        return;
      }
      goToStep(2);
    });

    // Step 2: personal information.
    document.getElementById('ob-prev-2')?.addEventListener('click', () => goToStep(1));
    document.getElementById('ob-next-2')?.addEventListener('click', () => {
      collectFormValues();
      if (!state.profession) {
        showToast('يرجى إدخال العمل أو المهنة');
        document.getElementById('ob-profession')?.focus();
        return;
      }
      if (state.interests.length < 3) {
        showToast('يرجى اختيار 3 اهتمامات على الأقل');
        return;
      }
      goToStep(3);
    });

    // Step 3: partner preferences.
    document.getElementById('ob-prev-3')?.addEventListener('click', () => goToStep(2));
    document.getElementById('ob-next-3')?.addEventListener('click', () => {
      collectFormValues();
      goToStep(4);
    });

    // Step 4: lifestyle and qualities.
    document.getElementById('ob-prev-4')?.addEventListener('click', () => goToStep(3));
    document.getElementById('ob-next-4')?.addEventListener('click', () => {
      collectFormValues();
      if (state.partnerQualities.length < 3) {
        showToast('يرجى اختيار 3 صفات أساسية على الأقل');
        return;
      }
      goToStep(5);
    });

    // Step 5: verification and final save.
    document.getElementById('ob-prev-5')?.addEventListener('click', () => goToStep(4));
    document.getElementById('ob-finish-btn')?.addEventListener('click', async () => {
      collectFormValues();
      if (state.photoFiles.length < 2 || state.photoFiles.length > 5) {
        showToast('يجب إضافة صورتين على الأقل وبحد أقصى 5 صور');
        goToStep(1);
        return;
      }
      if (!state.pledgeAccepted) {
        showToast('يرجى الموافقة على ميثاق الجدية لإتمام التسجيل');
        return;
      }

      const finishButton = document.getElementById('ob-finish-btn');
      if (finishButton) finishButton.disabled = true;

      try {
        if (typeof window.azulApi !== 'function') {
          throw new Error('تعذر الاتصال بخادم AZUL');
        }

        if (!selfieFile) {
          throw new Error('يرجى اختيار صورة السيلفي لإتمام التحقق');
        }

        const galleryPhotoUrls = [];
        for (let index = 0; index < state.photoFiles.length; index++) {
          const photoItem = state.photoFiles[index];
          if (photoItem.uploadedUrl) {
            galleryPhotoUrls.push(photoItem.uploadedUrl);
            continue;
          }

          const photoFile = photoItem.file;
          const contentType = photoFile.type || 'image/jpeg';

          const upload = await window.azulApi('/api/me/photos/upload-url', {
            method: 'POST',
            body: JSON.stringify({ contentType, size: photoFile.size })
          });

          const putResult = await fetch(upload.uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: photoFile
          });
          if (!putResult.ok) throw new Error(`فشل رفع الصورة ${index + 1}`);

          const completed = await window.azulApi('/api/me/photos/complete', {
            method: 'POST',
            body: JSON.stringify({
              key: upload.key,
              contentType,
              size: photoFile.size
            })
          });

          const photoUrl = completed.photo?.url || upload.publicUrl || '';
          if (!photoUrl) throw new Error(`لم يرجع الخادم رابط الصورة ${index + 1}`);
          photoItem.uploadedUrl = photoUrl;
          galleryPhotoUrls.push(photoUrl);
          showToast(`تم رفع الصورة ${index + 1} من ${state.photoFiles.length}`);
        }

        const avatarUrl = galleryPhotoUrls[0] || '';
        state.galleryPhotoUrls = galleryPhotoUrls;

        const selfieType = selfieFile.type || 'image/jpeg';
        const selfieUpload = await window.azulApi('/api/me/verification/selfie-upload-url', {
          method: 'POST',
          body: JSON.stringify({ contentType: selfieType, size: selfieFile.size })
        });

        const selfiePut = await fetch(selfieUpload.uploadUrl, {
          method: 'PUT',
          headers: { 'Content-Type': selfieType },
          body: selfieFile
        });
        if (!selfiePut.ok) throw new Error('فشل رفع صورة السيلفي');

        await window.azulApi('/api/me/verification/selfie-complete', {
          method: 'POST',
          body: JSON.stringify({
            key: selfieUpload.key,
            contentType: selfieType,
            size: selfieFile.size
          })
        });

        const profilePayload = {
          bio: state.bio || '',
          city: state.city || ''
        };
        if (avatarUrl) profilePayload.avatarUrl = avatarUrl;

        await window.azulApi('/api/me/profile', {
          method: 'PATCH',
          body: JSON.stringify(profilePayload)
        });

        const existing = await window.azulApi('/api/me/settings');
        const savedState = { ...state };
        delete savedState.photoDataUrl;
        delete savedState.photoFiles;
        delete savedState.selfieVerified;

        const settings = {
          ...(existing.settings || {}),
          onboardingProfile: {
            ...savedState,
            galleryPhotoUrls,
            onboardingCompleted: true,
            selfieStatus: 'pending'
          }
        };

        await window.azulApi('/api/me/settings', {
          method: 'PUT',
          body: JSON.stringify({ settings })
        });

        const selfieStatusElement = document.getElementById('ob-verify-status');
        if (selfieStatusElement) selfieStatusElement.hidden = false;

        window.dispatchEvent(new CustomEvent('azul:onboardingComplete', {
          detail: { ...savedState, avatarUrl, galleryPhotoUrls }
        }));

        showToast('تم حفظ بياناتك وصورك بنجاح 🎉');

        if (typeof window.onAzulOnboardingComplete === 'function') {
          await window.onAzulOnboardingComplete({ ...savedState, avatarUrl, galleryPhotoUrls });
        }
      } catch (error) {
        console.error('AZUL onboarding save failed:', error);
        showToast(error.message || 'تعذر حفظ البيانات. حاول مرة أخرى');
      } finally {
        if (finishButton) finishButton.disabled = false;
      }
    });
  }

  // V62 — Focus writing mode: isolate the active text field above the native keyboard.
  // The original field remains in the form; a synchronized editing surface is shown
  // over a blurred backdrop so the rest of the page is not compressed or rearranged.
  function bindFocusedWritingMode() {
    const selector = 'textarea, input:not([type="hidden"]):not([type="file"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]), [contenteditable="true"]';
    let active = null;
    let surface = null;
    let mirror = null;
    let keyboardWasVisible = false;
    let initialViewportHeight = window.visualViewport?.height || window.innerHeight;
    let closing = false;

    const getFieldTitle = (field) => {
      const aria = field.getAttribute('aria-label');
      if (aria) return aria;
      const labelledBy = field.getAttribute('aria-labelledby');
      if (labelledBy) {
        const label = document.getElementById(labelledBy);
        if (label?.textContent?.trim()) return label.textContent.trim();
      }
      const wrap = field.closest('.azul-ob-input-wrap, .azul-ob-field, .form-group, .field, label') || field.parentElement;
      const label = wrap?.querySelector('label, .azul-ob-label, .field-label, .form-label');
      if (label?.textContent?.trim()) return label.textContent.trim();
      return field.getAttribute('placeholder') || 'اكتب هنا';
    };

    function dispatchToOriginal() {
      if (!active || !mirror) return;
      if (active.isContentEditable) {
        active.textContent = mirror.textContent;
      } else {
        active.value = mirror.value;
      }
      active.dispatchEvent(new Event('input', { bubbles: true }));
      active.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function closeSurface(restoreFocus = false) {
      if (!surface || closing) return;
      closing = true;
      const previous = active;
      dispatchToOriginal();
      mirror?.blur?.();
      surface.remove();
      document.body.classList.remove('azul-writing-mode-open');
      surface = null;
      mirror = null;
      active = null;
      keyboardWasVisible = false;
      closing = false;
      if (restoreFocus && previous?.isConnected) {
        // Restore caret access without reopening the writing overlay.
        previous.dataset.azulSkipWritingMode = '1';
        previous.focus({ preventScroll: true });
        setTimeout(() => { delete previous.dataset.azulSkipWritingMode; previous.blur(); }, 60);
      }
    }

    function openSurface(field) {
      if (!field || field.dataset.azulSkipWritingMode === '1' || field.closest('#azul-writing-mode')) return;
      if (surface) closeSurface(false);
      active = field;
      initialViewportHeight = window.visualViewport?.height || window.innerHeight;
      keyboardWasVisible = false;

      surface = document.createElement('div');
      surface.id = 'azul-writing-mode';
      surface.className = 'azul-writing-mode';
      surface.setAttribute('role', 'dialog');
      surface.setAttribute('aria-modal', 'true');
      surface.innerHTML = `
        <div class="azul-writing-mode__backdrop"></div>
        <section class="azul-writing-mode__panel">
          <div class="azul-writing-mode__top">
            <span class="azul-writing-mode__brand">A Z U L</span>
            <button type="button" class="azul-writing-mode__close" aria-label="إغلاق">×</button>
          </div>
          <div class="azul-writing-mode__title"></div>
          <div class="azul-writing-mode__field"></div>
          <div class="azul-writing-mode__hint">اكتب هنا، وستبقى بقية الصفحة محفوظة كما هي</div>
        </section>`;
      document.body.appendChild(surface);
      surface.querySelector('.azul-writing-mode__title').textContent = getFieldTitle(field);

      // A dedicated writing guide for the ideal-partner description field.
      if (field.id === 'ob-partner-notes') {
        const guide = document.createElement('div');
        guide.className = 'azul-writing-mode__partner-guide';
        guide.innerHTML = `
          <strong>ما الذي تبحث عنه في شريك حياتك؟</strong>
          <p>اكتب كلمات واضحة وصادقة عن الأمور التي تهمك فعلاً:</p>
          <div class="azul-writing-mode__guide-tags">
            <span>الأخلاق والاحترام</span><span>الصدق والثقة</span>
            <span>التفاهم والحوار</span><span>القيم والأهداف</span>
            <span>الاهتمام بالعائلة</span><span>الجدية والاستقرار</span>
          </div>
          <small>مثال: أبحث عن شريك صادق وحنون، يحترم الاختلاف، ويؤمن بالتفاهم وبناء حياة مستقرة معاً.</small>`;
        surface.querySelector('.azul-writing-mode__title').after(guide);
      }

      mirror = field.cloneNode(false);
      mirror.removeAttribute('id');
      mirror.removeAttribute('name');
      mirror.removeAttribute('required');
      mirror.removeAttribute('autofocus');
      mirror.classList.add('azul-writing-mode__editor');
      mirror.setAttribute('aria-label', getFieldTitle(field));
      if (field.isContentEditable) {
        mirror.setAttribute('contenteditable', 'true');
        mirror.textContent = field.textContent;
      } else {
        mirror.value = field.value;
      }
      if (field.id === 'ob-partner-notes') {
        mirror.placeholder = 'اكتب وصفك بصدق... (مثال: شريك صادق، محترم، متفهم ويقدّر العائلة)';
      }
      const computed = window.getComputedStyle(field);
      mirror.style.fontFamily = computed.fontFamily;
      mirror.style.fontSize = computed.fontSize;
      mirror.style.fontWeight = computed.fontWeight;
      mirror.style.lineHeight = computed.lineHeight;
      mirror.style.direction = computed.direction;
      mirror.style.textAlign = computed.textAlign;
      mirror.style.color = '#281638';
      mirror.style.caretColor = '#8738D8';
      surface.querySelector('.azul-writing-mode__field').appendChild(mirror);

      mirror.addEventListener('input', dispatchToOriginal);
      mirror.addEventListener('change', dispatchToOriginal);
      mirror.addEventListener('blur', dispatchToOriginal);
      surface.querySelector('.azul-writing-mode__close').addEventListener('click', () => closeSurface(false));
      surface.querySelector('.azul-writing-mode__backdrop').addEventListener('click', () => closeSurface(false));

      document.body.classList.add('azul-writing-mode-open');
      requestAnimationFrame(() => {
        if (!mirror) return;
        mirror.focus({ preventScroll: true });
        if (!field.isContentEditable && typeof mirror.setSelectionRange === 'function') {
          const end = mirror.value.length;
          try { mirror.setSelectionRange(end, end); } catch (_) {}
        }
      });
    }

    document.addEventListener('focusin', (event) => {
      const field = event.target;
      if (!field?.matches?.(selector) || field.closest('#azul-writing-mode')) return;
      if (field.dataset.azulSkipWritingMode === '1') return;
      openSurface(field);
    }, true);

    document.addEventListener('keydown', (event) => {
      if (!surface) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        closeSurface(false);
      }
    }, true);

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (!surface) return;
        const height = window.visualViewport.height;
        if (height < initialViewportHeight - 100) keyboardWasVisible = true;
        else if (keyboardWasVisible && height >= initialViewportHeight - 60) closeSurface(false);
      }, { passive: true });
    }

    // A tap outside the editor closes the focus layer; the native keyboard is dismissed by blur.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && surface) closeSurface(false);
    });
  }

  // V61 — Global keyboard policy for every screen, not only onboarding.
  // Capture the full app viewport once before the keyboard opens, then keep the
  // document and app shell at that size while the keyboard overlays the bottom.
  function bindGlobalKeyboardOverlay() {
    const editableSelector = 'input:not([type="hidden"]), textarea, [contenteditable="true"]';
    const initialHeight = Math.max(
      320,
      window.innerHeight || document.documentElement.clientHeight || window.screen?.height || 0
    );
    const stableHeight = `${initialHeight}px`;
    document.documentElement.style.setProperty('--azul-stable-viewport-height', stableHeight);
    document.body.style.setProperty('--azul-stable-viewport-height', stableHeight);

    let restoreTimer = null;
    const isEditable = (el) => !!(el && (
      el.matches?.(editableSelector) || el.closest?.('[contenteditable="true"]')
    ));

    const keepDocumentStill = () => {
      if (window.scrollY !== 0) window.scrollTo(0, 0);
      const app = document.getElementById('app-shell');
      if (app) {
        app.style.setProperty('height', stableHeight, 'important');
        app.style.setProperty('min-height', stableHeight, 'important');
        app.style.setProperty('max-height', stableHeight, 'important');
        app.style.setProperty('flex', `0 0 ${stableHeight}`, 'important');
      }
    };

    const syncKeyboardState = () => {
      const open = isEditable(document.activeElement);
      document.body.classList.toggle('azul-keyboard-overlay-open', open);
      if (open) {
        clearTimeout(restoreTimer);
        keepDocumentStill();
        requestAnimationFrame(keepDocumentStill);
        restoreTimer = setTimeout(keepDocumentStill, 120);
      } else {
        clearTimeout(restoreTimer);
        // Keep the same full-screen dimensions after keyboard dismissal too.
        keepDocumentStill();
      }
    };

    document.addEventListener('focusin', (event) => {
      if (isEditable(event.target)) syncKeyboardState();
    }, true);
    document.addEventListener('focusout', () => {
      setTimeout(syncKeyboardState, 220);
    }, true);

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', () => {
        if (isEditable(document.activeElement)) keepDocumentStill();
      }, { passive: true });
      window.visualViewport.addEventListener('scroll', () => {
        if (isEditable(document.activeElement)) keepDocumentStill();
      }, { passive: true });
    }

    window.addEventListener('resize', () => {
      // Ignore keyboard-driven resize events: never recalculate the app's scale.
      if (isEditable(document.activeElement)) keepDocumentStill();
    }, { passive: true });

    syncKeyboardState();
  }

  // Keep all five onboarding screens stationary while the mobile keyboard is open.
  // The initial viewport height is captured once; keyboard resize events never resize or scroll the form.
  function bindKeyboardViewport() {
    const root = document.getElementById('azul-onboarding-overlay');
    if (!root) return;

    const initialHeight = Math.max(320, window.innerHeight || document.documentElement.clientHeight || 0);
    root.style.setProperty('--azul-onboarding-fixed-height', `${initialHeight}px`);
    let focusTimer = null;

    function isEditable(el) {
      return !!(el && (el.matches('input:not([type="hidden"]), textarea, [contenteditable="true"]') || el.closest('[contenteditable="true"]')));
    }

    function keepPageStill() {
      // Do not call scrollIntoView, scrollBy, or change the fixed header position.
      if (root.scrollTop !== 0) root.scrollTop = 0;
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    }

    function updateKeyboardState() {
      const focused = isEditable(document.activeElement) && root.contains(document.activeElement);
      root.classList.toggle('is-keyboard-open', focused);
      document.body.classList.toggle('azul-ob-keyboard-lock', focused);
      if (focused) {
        keepPageStill();
        clearTimeout(focusTimer);
        focusTimer = setTimeout(keepPageStill, 80);
      } else {
        clearTimeout(focusTimer);
      }
    }

    root.addEventListener('focusin', (event) => {
      if (isEditable(event.target)) updateKeyboardState();
    });
    root.addEventListener('focusout', () => setTimeout(updateKeyboardState, 180));
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', keepPageStill);
      window.visualViewport.addEventListener('scroll', keepPageStill);
    }
    window.addEventListener('resize', () => {
      // Ignore keyboard-driven resizes; refresh only when no field is focused.
      if (!isEditable(document.activeElement)) {
        const h = Math.max(320, window.innerHeight || document.documentElement.clientHeight || 0);
        root.style.setProperty('--azul-onboarding-fixed-height', `${h}px`);
      }
      keepPageStill();
    });
    updateKeyboardState();
  }

  window.openAzulOnboarding = function () {
    const root = document.getElementById('azul-onboarding-overlay');
    if (root) root.classList.remove('is-hidden');
    goToStep(1);
  };

  window.closeAzulOnboarding = function () {
    const root = document.getElementById('azul-onboarding-overlay');
    if (root) root.classList.add('is-hidden');
    document.body.classList.remove('azul-ob-step-one-lock');
    document.body.classList.remove('azul-ob-step-two-lock');
    document.body.classList.remove('azul-ob-step-four-lock');
  };

  document.addEventListener('DOMContentLoaded', () => {
    populateAges();
    // Country-only picker replaces the old city/GPS geocoder on step one.
    bindPhotoUpload();
    bindToggleGroups();
    bindChips('ob-interests-chips', 'interests');
    bindChips('ob-qualities-chips', 'partnerQualities');
    bindCounters();
    bindProfilePickers();
    bindPartnerAgeRange();
    bindVerification();
    bindMarriageTimelinePicker();
    bindNavigation();
    bindFocusedWritingMode();
    bindGlobalKeyboardOverlay();
    bindKeyboardViewport();
  });
})();
