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
    country: '',
    city: '',
    age: 26,
    profession: '',
    religion: '',
    maritalStatus: 'أعزب / لم يسبق لي الزواج',
    bio: '',
    height: '',
    weight: '',
    interests: ['السفر', 'القراءة', 'العائلة'],
    partnerAgeMin: 22,
    partnerAgeMax: 32,
    prefLocation: '',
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
    toast.textContent = obTranslateValue(msg, obLanguage());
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
    // Re-apply the selected language whenever a step is rendered/shown.
    if (typeof obApplyLanguage === 'function') obApplyLanguage();
    // Keep the underlying registration page stationary; only reset the onboarding panel.
  }

  function bindPhotoUpload() {
    const mainPreview = document.getElementById('ob-photo-preview-box');
    const mainImage = document.getElementById('ob-photo-img');
    const mainPlaceholder = document.getElementById('ob-photo-placeholder');
    const manager = document.getElementById('azul-photo-manager');
    const gallery = document.getElementById('ob-photo-gallery');
    const input = document.getElementById('ob-photo-gallery-input');
    // Android WebView must expose the complete multi-selection FileList.
    if (input) {
      input.multiple = true;
      input.setAttribute('multiple', 'multiple');
      input.setAttribute('accept', 'image/jpeg,image/jpg,image/png,image/webp,.jpg,.jpeg,.png,.webp');
    }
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

    // Signup photo previews use the same display-only composition as the Marriage hero.
    // The original File remains untouched; the 7% blend is a separate overlay layer.
    function applySignupPhotoComposition(container, image) {
      if (!container || !image) return;
      container.style.position = 'relative';
      container.style.overflow = 'hidden';
      image.style.objectFit = 'cover';
      // Until server face metadata is available, reserve a lower composition
      // position in the preview. The saved original image is never rewritten.
      image.style.objectPosition = '50% 32%';
      image.style.transformOrigin = '50% 50%';
      let shade = container.querySelector(':scope > .azul-signup-photo-shade');
      if (!shade) {
        shade = document.createElement('span');
        shade.className = 'azul-signup-photo-shade';
        shade.setAttribute('aria-hidden', 'true');
        shade.style.cssText = 'position:absolute;inset:0;z-index:2;pointer-events:none;background:rgba(0,0,0,0.07);';
        container.appendChild(shade);
      }
    }

    function updateMainPreview() {
      const first = state.photoFiles[0];
      if (first) {
        mainImage.src = first.previewUrl;
        applySignupPhotoComposition(mainPreview, mainImage);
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
          image.alt = index === 0 ? 'Main photo' : `Photo ${index + 1}`;
          tile.appendChild(image);
          applySignupPhotoComposition(tile, image);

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
          remove.setAttribute('aria-label', 'Remove photo');
          remove.textContent = '×';
          tile.appendChild(remove);

          const replace = document.createElement('button');
          replace.type = 'button';
          replace.className = 'azul-photo-replace';
          replace.dataset.photoReplace = String(index);
          replace.textContent = 'Replace';
          tile.appendChild(replace);

          wrap.appendChild(tile);
        } else {
          const add = document.createElement('button');
          add.type = 'button';
          add.className = 'azul-photo-slot';
          add.dataset.photoAdd = String(index);
          add.setAttribute('aria-label', index === 0 ? 'Add main photo' : `Add photo ${index + 1}`);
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
      guidelines.dir = 'ltr';
      guidelines.innerHTML = '<span class="azul-photo-guidelines-icon">i</span><strong>Photo<br>Guidelines</strong><span>Add at least 2 photos and up to 5 photos.</span>';
      gallery.appendChild(guidelines);

      if (hint) {
        hint.textContent = state.photoFiles.length < 2
          ? `Add at least ${2 - state.photoFiles.length} more photo(s).`
          : `${state.photoFiles.length} photos selected. You can add up to 5 photos.`;
      }
    }

    function chooseAt(index) {
      if (index >= MAX_PHOTOS) return;
      if (index >= state.photoFiles.length && state.photoFiles.length >= MAX_PHOTOS) {
        showToast('You can add up to 5 photos.');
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

        // Some Android gallery providers return an empty or non-standard MIME type.
        // Resolve the real image type from the filename before rejecting the file.
        const fileName = String(file.name || '').toLowerCase();
        let contentType = String(file.type || '').toLowerCase();
        if (contentType === 'image/jpg') contentType = 'image/jpeg';
        if (!contentType || contentType === 'application/octet-stream') {
          if (fileName.endsWith('.jpg') || fileName.endsWith('.jpeg')) contentType = 'image/jpeg';
          else if (fileName.endsWith('.png')) contentType = 'image/png';
          else if (fileName.endsWith('.webp')) contentType = 'image/webp';
        }
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
          invalidType = true;
          return;
        }
        if (file.size > MAX_FILE_SIZE) {
          oversized = true;
          return;
        }

        // Preserve the original bytes and attach the normalized MIME type for upload.
        const uploadFile = file.type === contentType ? file : new File([file], file.name || `photo-${Date.now()}.jpg`, {
          type: contentType,
          lastModified: file.lastModified || Date.now()
        });
        const previewUrl = URL.createObjectURL(uploadFile);
        const previous = state.photoFiles[cursor];
        if (previous?.previewUrl) URL.revokeObjectURL(previous.previewUrl);
        const photoItem = { file: uploadFile, previewUrl, uploadedUrl: '', moderationStatus: 'approved' };
        state.photoFiles[cursor] = photoItem;
        cursor += 1;
        added += 1;
        // Generate a small UI-only thumbnail; keep the original File untouched for moderation and upload.
        if (typeof createImageBitmap === 'function') {
          createImageBitmap(file, { resizeWidth: 480 }).then(bitmap => {
            if (!state.photoFiles.includes(photoItem)) { bitmap.close?.(); return; }
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 480 / bitmap.width);
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            const context = canvas.getContext('2d');
            if (!context) { bitmap.close?.(); return; }
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            bitmap.close?.();
            canvas.toBlob(blob => {
              if (!blob || !state.photoFiles.includes(photoItem)) return;
              const thumbnailUrl = URL.createObjectURL(blob);
              const oldPreview = photoItem.previewUrl;
              photoItem.previewUrl = thumbnailUrl;
              if (oldPreview) URL.revokeObjectURL(oldPreview);
              renderGallery();
              updateMainPreview();
            }, 'image/jpeg', 0.78);
          }).catch(() => {});
        }
        photoItem.moderationStatus = 'approved';
      });

      state.photoFiles = state.photoFiles.filter(Boolean).slice(0, MAX_PHOTOS);
      renderGallery();
      input.value = '';

      if (limitReached) showToast('You can add up to 5 photos.');
      else if (invalidType) showToast('Unsupported file skipped. Supported formats: JPG, PNG, and WEBP.');
      else if (oversized) showToast('A photo larger than 12 MB was skipped.');
      else if (added > 1) showToast(`${added} photo(s) selected successfully.`);
    });

    back?.addEventListener('click', closeManager);
    save?.addEventListener('click', async () => {
      collectFormValues();
      if (save.disabled) return;
      if (state.photoFiles.length < 2 || state.photoFiles.length > MAX_PHOTOS) {
        showToast('Please add at least 2 and no more than 5 photos.');
        return;
      }
      // Save the selected photos and return to step 1 without opening the location picker.
      // The user advances to step 2 by pressing the step-1 Save button again.
      closeManager();
      goToStep(1);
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
      if (labelEl) labelEl.textContent = `${minVal} - ${maxVal} ${obLanguage() === 'en' ? 'years' : 'سنة'}`;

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
    const applyDirection = () => {
      const isEnglish = obLanguage() === 'en';
      const sheet = modal.querySelector('.azul-ob-timeline-sheet');
      [sheet, optionsHost].filter(Boolean).forEach((el) => {
        el.setAttribute('dir', isEnglish ? 'ltr' : 'rtl');
        el.style.textAlign = isEnglish ? 'left' : '';
      });
      modal.querySelectorAll('.azul-ob-timeline-head h3, .azul-ob-timeline-option, .azul-ob-timeline-option-text').forEach((el) => {
        el.setAttribute('dir', isEnglish ? 'ltr' : 'rtl');
        el.style.textAlign = isEnglish ? 'left' : '';
      });
    };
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
    applyDirection();
    trigger.addEventListener('click', () => {
      applyDirection(); sync(); modal.hidden = false;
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
    applyDirection();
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
    const hourglass = document.getElementById('ob-selfie-hourglass');
    const captureVisual = document.getElementById('ob-selfie-capture-visual');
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
      if (captureVisual) captureVisual.hidden = true;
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
      if (hourglass) hourglass.hidden = false;
      document.body.classList.add('azul-selfie-open');
      message.textContent = 'جارٍ تشغيل الكاميرا الأمامية…';
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('لا يدعم هذا المتصفح تشغيل الكاميرا المباشرة. يمكنك فتح كاميرا الجهاز بدلاً من ذلك.');
        }
        // Prepare the video element before requesting the camera so the first-frame
        // event cannot be missed on slower Android WebView devices.
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.controls = false;
        video.removeAttribute('controls');
        video.setAttribute('disablepictureinpicture', '');

        cameraStream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'user' },
            // Lightweight live preview for mid-range Android phones.
            // Keep the selfie sharp enough for identity matching while
            // reducing camera decode, rendering, and battery load.
            width: { ideal: 480, max: 640 },
            height: { ideal: 640, max: 640 },
            frameRate: { ideal: 15, max: 15 }
          }
        });

        // Reveal the preview as soon as the camera stream is acquired.
        // Do not block the modal on a loadeddata/first-frame timeout: some
        // Android WebViews dispatch that event late even while the stream is live.
        video.srcObject = cameraStream;
        video.hidden = false;
        stage.classList.add('camera-live');
        message.textContent = 'جارٍ تجهيز معاينة الكاميرا…';
        const playPromise = video.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {
            message.textContent = 'اضغط مرة أخرى للسماح بتشغيل معاينة الكاميرا';
          });
        }
        const onPreviewReady = () => {
          if (hourglass) hourglass.hidden = true;
          message.textContent = obTranslateValue('ضع وجهك داخل الإطار', obLanguage());
          video.removeEventListener('playing', onPreviewReady);
        };
        video.addEventListener('playing', onPreviewReady, { once: true });
        if (video.readyState >= 2) onPreviewReady();
      } catch (err) {
        if (hourglass) hourglass.hidden = true;
        stopCamera();
        video.hidden = true;
        stage.classList.remove('camera-live');
        message.hidden = true;
        const selfieCameraPermissionMessages = {
          ar: 'لم يتم السماح بالوصول إلى الكاميرا. اسمح للتطبيق باستخدام الكاميرا ثم أعد المحاولة.',
          en: 'Camera access is not allowed. Allow the app to use your camera, then try again.',
          ms: 'Akses kamera tidak dibenarkan. Benarkan aplikasi menggunakan kamera anda, kemudian cuba lagi.',
          id: 'Akses kamera tidak diizinkan. Izinkan aplikasi menggunakan kamera Anda, lalu coba lagi.'
        };
        const selfieCameraLanguage = String(document.documentElement.lang || 'ar').toLowerCase().split('-')[0];
        error.textContent = err && err.name === 'NotAllowedError'
          ? (selfieCameraPermissionMessages[selfieCameraLanguage] || selfieCameraPermissionMessages.en)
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
        const selfiePreviewWaitMessages = {
          ar: 'انتظر حتى تظهر معاينة الكاميرا ثم حاول مجدداً.',
          en: 'Please wait until the camera preview appears, then try again.',
          ms: 'Sila tunggu sehingga pratonton kamera muncul, kemudian cuba lagi.',
          id: 'Harap tunggu hingga pratinjau kamera muncul, lalu coba lagi.'
        };
        const selfiePreviewLanguage = String(document.documentElement.lang || 'ar').toLowerCase().split('-')[0];
        error.textContent = selfiePreviewWaitMessages[selfiePreviewLanguage] || selfiePreviewWaitMessages.en;
        error.hidden = false;
        return;
      }
      // Freeze the live frame immediately. The user sees the captured image at
      // once while JPEG encoding runs asynchronously in the background.
      video.pause();
      capture.hidden = true;
      stage.classList.remove('camera-live');
      message.hidden = false;
      message.textContent = 'تم التقاط الصورة، جارٍ تجهيزها…';
      if (captureVisual) captureVisual.hidden = false;
      retake.hidden = true;
      confirm.hidden = true;
      error.hidden = true;

      const canvas = document.createElement('canvas');
      const maxSide = 1440; // Preserve the existing selfie resolution limit.
      const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        error.textContent = 'تعذر تجهيز الصورة. حاول مرة أخرى.';
        error.hidden = false;
        capture.hidden = false;
        message.textContent = 'ضع وجهك داخل الإطار';
        video.play().catch(() => {});
        stage.classList.add('camera-live');
        return;
      }
      // Keep the same mirrored selfie output and JPEG quality as before.
      ctx.translate(canvas.width, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      canvas.toBlob((blob) => {
        stopCamera();
        if (captureVisual) captureVisual.hidden = true;
        if (!blob) {
          error.textContent = 'تعذر تجهيز الصورة. حاول مرة أخرى.';
          error.hidden = false;
          message.hidden = true;
          capture.hidden = false;
          return;
        }
        capturedBlob = blob;
        if (captureVisual) captureVisual.hidden = true;
        if (capturedUrl) URL.revokeObjectURL(capturedUrl);
        capturedUrl = URL.createObjectURL(blob);
        preview.src = capturedUrl;
        preview.hidden = false;
        video.hidden = true;
        message.hidden = true;
        retake.hidden = false;
        confirm.hidden = false;
        error.hidden = true;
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
        status.textContent = obLanguage()==='ar' ? 'تم التقاط صورة السيلفي — جاهزة للإرسال الآمن' : 'Selfie captured — ready for secure upload.';
        status.hidden = false;
      }
      closeModal();
      showToast('تم تجهيز صورة التحقق بنجاح');
    });

    input.addEventListener('change', (e) => {
      selfieFile = e.target.files && e.target.files[0] ? e.target.files[0] : null;
      state.selfieVerified = false;
      if (status && selfieFile) {
        status.textContent = obLanguage()==='ar' ? 'تم اختيار صورة السيلفي — جاهزة للإرسال الآمن' : 'Selfie selected — ready for secure upload.';
        status.hidden = false;
      } else if (status) status.hidden = true;
    });
  }

  function collectFormValues() {
    state.country = document.getElementById('ob-city-country')?.value || state.country;
    state.city = document.getElementById('ob-city-input')?.value.trim() || state.city || '';
    state.age = Number(document.getElementById('ob-age')?.value || state.age);
    state.profession = document.getElementById('ob-profession')?.value.trim() || '';
    state.religion = document.getElementById('ob-religion')?.value || '';
    state.maritalStatus = document.getElementById('ob-marital')?.value || state.maritalStatus;
    state.bio = document.getElementById('ob-bio')?.value.trim() || '';
    state.height = document.getElementById('ob-height')?.value || '';
    state.weight = document.getElementById('ob-weight')?.value || '';

    state.prefLocation = document.getElementById('ob-pref-location')?.value || '';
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
      .sort((a, b) => a.en.localeCompare(b.en, 'en')));
    const professionOptions = Array.from(document.querySelectorAll('#ob-profession-options option'))
      .map((option) => option.value).filter(Boolean);
    const professionWrap = professionInput.closest('.azul-ob-input-wrap');
    const selectIds = ['ob-marital', 'ob-religion', 'ob-age', 'ob-city-country', 'ob-pref-location', 'ob-pref-edu', 'ob-pref-marital', 'ob-pref-work', 'ob-pref-smoking'];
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
      if (activeSelect?.id === 'ob-city-country' && activeType === 'country') {
        let option = Array.from(activeSelect.options).find((item) => item.value === value);
        if (!option) {
          option = new Option(value, value, true, true);
          activeSelect.add(option);
        }
        activeSelect.value = value;
        activeSelect.dispatchEvent(new Event('change', { bubbles: true }));
        state.country = value;
        state.city = '';
        const cityInput = document.getElementById('ob-city-input');
        if (cityInput) cityInput.value = '';
        activeType = 'city';
        title.textContent = 'Select Your City';
        searchWrap.hidden = false;
        search.placeholder = 'Search cities in English';
        search.value = '';
        renderOptions('');
        search.focus({ preventScroll: true });
        return;
      }
      if (activeType === 'city' && activeSelect?.id === 'ob-city-country') {
        const cityInput = document.getElementById('ob-city-input');
        if (cityInput) cityInput.value = value;
        state.city = value;
        const trigger = triggers.get('ob-city-country');
        const current = trigger?.querySelector('.azul-ob-picker-current');
        if (current) current.textContent = value + '، ' + (state.country || activeSelect.value);
        if (trigger) trigger.setAttribute('aria-label', value + '، ' + (state.country || activeSelect.value));
        closePicker();
        return;
      }
      if (activeType === 'profession') {
        professionInput.value = obLanguage() === 'en' ? obTranslateValue(value, 'en') : value;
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

    async function renderCityOptions(query = '') {
      list.replaceChildren();
      const q = query.trim().toLocaleLowerCase();
      const selectedCountry = countryOptions.find(item => item.en === (state.country || activeSelect?.value || '') || item.ar === (state.country || activeSelect?.value || ''));
      const countryName = selectedCountry?.en || state.country || activeSelect?.value || '';
      if (!countryName) {
        const empty = document.createElement('div');
        empty.className = 'azul-ob-picker-empty';
        empty.textContent = 'Select a country first.';
        list.appendChild(empty);
        return;
      }
      const loading = document.createElement('div');
      loading.className = 'azul-ob-picker-empty';
      loading.textContent = 'Loading states / provinces…';
      list.appendChild(loading);
      try {
        // Use the exact administrative-division dataset and localized labels
        // already used by the profile-edit state/province picker.
        const all = await azulEditLoadAdminDivisions();
        const code = azulEditCountryCode(countryName);
        const rows = all
          .filter(item => item.c === code)
          .map(item => ({ value: item.n, label: azulEditLocalizedDivision(item) }))
          .sort((a, b) => a.label.localeCompare(b.label));
        if (activeType !== 'city' || search.value.trim().toLocaleLowerCase() !== q ||
            (countryOptions.find(item => item.en === (state.country || activeSelect?.value || '') || item.ar === (state.country || activeSelect?.value || ''))?.en || state.country) !== countryName) return;
        list.replaceChildren();
        const filtered = rows.filter(item =>
          !q || item.label.toLocaleLowerCase().includes(q) || item.value.toLocaleLowerCase().includes(q)
        );
        filtered.forEach(item => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'azul-ob-picker-option';
          button.setAttribute('role', 'option');
          const label = document.createElement('span');
          label.textContent = item.label;
          button.appendChild(label);
          button.addEventListener('click', () => choose(item.value));
          list.appendChild(button);
        });
        if (!filtered.length) {
          const empty = document.createElement('div');
          empty.className = 'azul-ob-picker-empty';
          empty.textContent = q ? 'No matching states / provinces found in this country.' : 'No states / provinces are currently listed for this country.';
          list.appendChild(empty);
        }
      } catch (error) {
        if (activeType !== 'city' || search.value.trim().toLocaleLowerCase() !== q) return;
        list.replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'azul-ob-picker-empty';
        empty.textContent = 'Could not load states / provinces. Check your connection and try again.';
        list.appendChild(empty);
      }
    }

    function renderOptions(query = '') {
      if (activeType === 'city') {
        renderCityOptions(query);
        return;
      }
      const q = query.trim().toLocaleLowerCase();
      list.replaceChildren();
      let entries = [];
      if (activeType === 'profession') {
        entries = professionOptions.map((value) => ({ value, label: obTranslateValue(value, obLanguage()), search: `${value} ${obTranslateValue(value, obLanguage())}` }));
      } else if (activeType === 'country') {
        entries = countryOptions.map((country) => ({
            value: country.en, label: country.en, detail: '',
            search: country.en
          }));
      } else {
        entries = Array.from(activeSelect.options).map((option) => ({
          value: option.value, label: obTranslateValue(option.textContent, obLanguage()), search: `${option.value} ${option.textContent} ${obTranslateValue(option.textContent, obLanguage())}`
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
        empty.textContent = obLanguage() === 'en' ? 'No matching results.' : 'لا توجد نتائج مطابقة';
        list.appendChild(empty);
      }
      const customText = query.trim();
      customWrap.hidden = activeType !== 'profession' || !customText ||
        professionOptions.some((value) => value.toLocaleLowerCase() === customText.toLocaleLowerCase());
      customButton.textContent = obLanguage() === 'en' ? (customText ? `Use “${customText}”` : 'Use this occupation') : (customText ? `استخدام «${customText}»` : 'استخدام هذه المهنة');
    }

    function openPicker(type, trigger, select = null) {
      activeType = type;
      activeSelect = select;
      modal.classList.remove('azul-ob-picker-left');
      modal.classList.toggle('azul-ob-picker-age', select?.id === 'ob-age');
      modal.classList.toggle('azul-ob-picker-left-step1', ['ob-age', 'ob-city-country'].includes(select?.id));
      modal.classList.toggle('azul-ob-picker-left-step2', type === 'profession' || ['ob-marital', 'ob-religion'].includes(select?.id));
      modal.classList.toggle('azul-ob-picker-left-step3', ['ob-pref-location','ob-pref-edu','ob-pref-marital'].includes(select?.id));
      modal.classList.toggle('azul-ob-picker-left-step4', ['ob-pref-work','ob-pref-smoking'].includes(select?.id));
      previousFocus = trigger;
      title.textContent = type === 'profession' ? 'Select your occupation' :
        type === 'country' ? (select?.id === 'ob-city-country' ? 'Select country' : 'Select preferred location') :
        select?.id === 'ob-age' ? (obLanguage()==='en'?'Select age':'اختر العمر') :
        select?.id === 'ob-pref-edu' ? (obLanguage()==='en'?'Select education level':'اختر المستوى التعليمي') :
        select?.id === 'ob-pref-marital' ? (obLanguage()==='en'?'Select preferred marital status':'اختر الحالة الاجتماعية المفضلة') :
        select?.id === 'ob-pref-work' ? (obLanguage()==='en'?'Select partner employment':'اختر عمل الشريك') :
        select?.id === 'ob-pref-smoking' ? (obLanguage()==='en'?'Select smoking preference':'اختر تفضيل التدخين') :
        select?.id === 'ob-religion' ? (obLanguage()==='en'?'Select religion':'اختر ديانتك') : (obLanguage()==='en'?'Select marital status':'اختر الحالة الاجتماعية');
      searchWrap.hidden = type !== 'profession' && type !== 'country';
      const isEnglish = obLanguage() === 'en';
      search.placeholder = type === 'country'
        ? (isEnglish ? 'Search countries in English' : 'ابحث عن دولة')
        : type === 'profession'
          ? (isEnglish ? 'Search for or enter your occupation' : 'ابحث عن مهنتك أو اكتبها')
          : select?.id === 'ob-religion'
            ? (isEnglish ? 'Search religions' : 'ابحث عن الديانة')
            : select?.id === 'ob-marital'
              ? (isEnglish ? 'Search marital statuses' : 'ابحث عن الحالة الاجتماعية')
              : select?.id === 'ob-pref-edu'
                ? (isEnglish ? 'Search education levels' : 'ابحث عن المستوى التعليمي')
                : select?.id === 'ob-pref-marital'
                  ? (isEnglish ? 'Search marital statuses' : 'ابحث عن الحالة الاجتماعية')
                  : select?.id === 'ob-pref-work'
                    ? (isEnglish ? 'Search occupations' : 'ابحث عن المهن')
                    : select?.id === 'ob-pref-smoking'
                      ? (isEnglish ? 'Search options' : 'ابحث عن الخيارات')
                      : (isEnglish ? 'Search options' : 'ابحث عن الخيارات');
      if (obLanguage() === 'en') { modal.querySelector('.azul-ob-picker-close')?.setAttribute('aria-label','Close'); }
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

    // Step 1: first open photo manager when fewer than two photos are selected.
    // After photo save returns here, the same button advances to step 2.
    document.getElementById('ob-next-1')?.addEventListener('click', () => {
      collectFormValues();
      if (state.photoFiles.length < 2) {
        const manager = document.getElementById('azul-photo-manager');
        if (!manager) {
          showToast('تعذر فتح صفحة الصور. أعد المحاولة.');
          return;
        }
        manager.classList.add('is-open');
        manager.setAttribute('aria-hidden', 'false');
        document.body.classList.add('azul-photo-manager-open');
        return;
      }

      if (!state.country || state.country.trim().length < 2) {
        showToast('يرجى اختيار الدولة');
        return;
      }
      if (!state.city || state.city.trim().length < 2) {
        showToast('يرجى اختيار المدينة من القائمة');
        document.querySelector('#ob-city-country')?.closest('.azul-ob-select-wrap')?.querySelector('.azul-ob-picker-trigger')?.click();
        return;
      }
      goToStep(2);
    });

    // Step 2: personal information.
    document.getElementById('ob-prev-2')?.addEventListener('click', () => goToStep(1));
    document.getElementById('ob-next-2')?.addEventListener('click', () => {
      collectFormValues();

      const profession = document.getElementById('ob-profession');
      const marital = document.getElementById('ob-marital');
      const religion = document.getElementById('ob-religion');
      const bio = document.getElementById('ob-bio');
      const height = document.getElementById('ob-height');
      const weight = document.getElementById('ob-weight');

      if (!profession?.value.trim()) {
        showToast('يرجى إدخال العمل أو المهنة');
        profession?.focus();
        return;
      }
      if (!marital?.value) {
        showToast('يرجى اختيار الحالة الاجتماعية');
        marital?.focus();
        return;
      }
      if (!religion?.value) {
        showToast('يرجى اختيار الدين');
        triggers.get('ob-religion')?.focus();
        return;
      }
      if (!bio?.value.trim()) {
        showToast('يرجى كتابة نبذة تعريفية عنك');
        bio?.focus();
        return;
      }
      if (!height?.value || Number(height.value) < 100 || Number(height.value) > 250) {
        showToast('يرجى إدخال الطول بشكل صحيح (100 إلى 250 سم)');
        height?.focus();
        return;
      }
      if (!weight?.value || Number(weight.value) < 30 || Number(weight.value) > 300) {
        showToast('يرجى إدخال الوزن بشكل صحيح (30 إلى 300 كغ)');
        weight?.focus();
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

      const ageMin = document.getElementById('ob-age-min');
      const ageMax = document.getElementById('ob-age-max');
      const location = document.getElementById('ob-pref-location');
      const education = document.getElementById('ob-pref-edu');
      const marital = document.getElementById('ob-pref-marital');

      if (!ageMin?.value || !ageMax?.value ||
          Number(ageMin.value) < 18 || Number(ageMax.value) > 70 ||
          Number(ageMin.value) >= Number(ageMax.value)) {
        showToast('يرجى تحديد نطاق عمر صحيح للشريك');
        ageMin?.focus();
        return;
      }
      if (!education?.value) {
        showToast('يرجى اختيار المستوى التعليمي المفضل');
        education?.focus();
        return;
      }
      if (!marital?.value) {
        showToast('يرجى اختيار الحالة الاجتماعية المفضلة');
        marital?.focus();
        return;
      }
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

        if (state.photoFiles.some(photo => photo.moderationStatus !== 'approved')) {
          throw new Error('يرجى حذف الصور المرفوضة وانتظار اكتمال فحص جميع الصور.');
        }

        // Full-screen progress indicator: keep users informed during the complete
        // upload/save workflow instead of showing transient photo-upload toasts.
        const progressOverlay = document.createElement('div');
        progressOverlay.id = 'azul-onboarding-save-progress';
        progressOverlay.setAttribute('role', 'status');
        progressOverlay.setAttribute('aria-live', 'polite');
        progressOverlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(19,7,35,.78);backdrop-filter:blur(5px);-webkit-backdrop-filter:blur(5px);';
        progressOverlay.innerHTML = '<div style="width:min(100%,340px);padding:30px 22px;border-radius:24px;background:#fff;text-align:center;box-shadow:0 18px 55px rgba(0,0,0,.28)"><div style="width:58px;height:58px;margin:0 auto 20px;border:5px solid #eadcff;border-top-color:#8425df;border-radius:50%;animation:azulOnboardingSpin .8s linear infinite"></div><div id="azul-onboarding-progress-text" style="color:#28133e;font-size:18px;font-weight:700;line-height:1.6">جارٍ رفع الصور وحفظ معلومات حسابك…</div><div style="margin-top:10px;color:#806b91;font-size:13px">يرجى عدم إغلاق التطبيق</div></div>';
        if (!document.getElementById('azul-onboarding-progress-style')) {
          const progressStyle = document.createElement('style');
          progressStyle.id = 'azul-onboarding-progress-style';
          progressStyle.textContent = '@keyframes azulOnboardingSpin{to{transform:rotate(360deg)}}';
          document.head.appendChild(progressStyle);
        }
        document.body.appendChild(progressOverlay);
        const setProgressText = (value) => {
          const label = document.getElementById('azul-onboarding-progress-text');
          if (label) label.textContent = value;
        };

        // Upload gallery photos concurrently (maximum 3 at once) so the
        // app does not wait for each photo's three network requests in sequence.
        const galleryPhotoUrls = new Array(state.photoFiles.length);
        let nextPhotoIndex = 0;
        let completedPhotoCount = 0;
        const uploadOnePhoto = async (index) => {
          const photoItem = state.photoFiles[index];
          if (photoItem.uploadedUrl) {
            galleryPhotoUrls[index] = photoItem.uploadedUrl;
            completedPhotoCount += 1;
            setProgressText(`جارٍ رفع الصور… ${completedPhotoCount} من ${state.photoFiles.length}`);
            return;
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
            body: JSON.stringify({ key: upload.key, contentType, size: photoFile.size })
          });
          const photoUrl = completed.photo?.url || upload.publicUrl || '';
          if (!photoUrl) throw new Error(`لم يرجع الخادم رابط الصورة ${index + 1}`);
          photoItem.uploadedUrl = photoUrl;
          galleryPhotoUrls[index] = photoUrl;
          completedPhotoCount += 1;
          setProgressText(`جارٍ رفع الصور… ${completedPhotoCount} من ${state.photoFiles.length}`);
        };
        const galleryWorker = async () => {
          while (true) {
            const index = nextPhotoIndex++;
            if (index >= state.photoFiles.length) return;
            await uploadOnePhoto(index);
          }
        };

        // Upload the selfie while the gallery photos are being transferred.
        const selfieUploadTask = (async () => {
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
            body: JSON.stringify({ key: selfieUpload.key, contentType: selfieType, size: selfieFile.size })
          });
        })();

        await Promise.all([
          ...Array.from({ length: Math.min(3, state.photoFiles.length) }, () => galleryWorker()),
          selfieUploadTask
        ]);

        const avatarUrl = galleryPhotoUrls[0] || '';
        state.galleryPhotoUrls = galleryPhotoUrls;

        setProgressText('جارٍ حفظ معلومات ملفك الشخصي…');
        const profilePayload = {
          bio: state.bio || '',
          country: state.country || '',
          city: state.city || '',
          age: Number(state.age),
          gender: state.gender
        };
        if (avatarUrl) profilePayload.avatarUrl = avatarUrl;

        setProgressText('جارٍ إنهاء إعداد حسابك…');
        const [profileResult, existing] = await Promise.all([
          window.azulApi('/api/me/profile', {
            method: 'PATCH',
            body: JSON.stringify(profilePayload)
          }),
          window.azulApi('/api/me/settings')
        ]);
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
        const finalized = await window.azulApi('/api/auth/complete-registration', { method: 'POST', body: JSON.stringify({}) });
        if (!finalized?.registrationCompleted || !finalized?.token) throw new Error('REGISTRATION_FINALIZATION_FAILED');
        try { sessionStorage.setItem('azul_session_token', finalized.token); } catch (_) {}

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
        document.getElementById('azul-onboarding-save-progress')?.remove();
        if (finishButton) finishButton.disabled = false;
      }
    });
  }

  // Global keyboard locking was removed. Keyboard handling remains scoped to the
  // five onboarding information screens in bindKeyboardViewport() below.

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

  window.setAzulOnboardingGender = function (gender) {
    const normalized = String(gender || '').trim().toLowerCase();
    if (!['male', 'female'].includes(normalized)) return;
    state.gender = normalized;
    document.querySelectorAll('[data-gender]').forEach((btn) => {
      const selected = btn.dataset.gender === normalized;
      btn.classList.toggle('is-selected', selected);
      const dot = btn.querySelector('.azul-ob-radio-dot');
      if (dot) dot.textContent = selected ? '✓' : '';
    });
  };

  window.openAzulOnboarding = function () {
    const root = document.getElementById('azul-onboarding-overlay');
    if (root) root.classList.remove('is-hidden');
    goToStep(1);
    if (typeof obApplyLanguage === 'function') obApplyLanguage();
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
    bindKeyboardViewport();
  });

  // Bilingual onboarding: English is the default; Arabic switches the entire
  // five-step flow to RTL. Stored form values remain unchanged for API compatibility.
  const OB_EN = {
    "طالب / طالبة":"Student",
    "موظف / موظفة":"Employee",
    "مهندس / مهندسة":"Engineer",
    "مهندس برمجيات":"Software Engineer",
    "طبيب / طبيبة":"Doctor",
    "طبيب أسنان":"Dentist",
    "ممرض / ممرضة":"Nurse",
    "صيدلي / صيدلانية":"Pharmacist",
    "أستاذ / أستاذة":"Professor",
    "معلم / معلمة":"Teacher",
    "محامٍ / محامية":"Lawyer",
    "محاسب / محاسبة":"Accountant",
    "مدير / مديرة":"Manager",
    "رائد أعمال":"Entrepreneur",
    "صاحب عمل":"Business Owner",
    "تاجر / تاجرة":"Trader",
    "موظف حكومي":"Government Employee",
    "موظف بنك":"Bank Employee",
    "مصمم / مصممة":"Designer",
    "مبرمج / مبرمجة":"Programmer",
    "تقني معلومات":"IT Specialist",
    "مسوق / مسوقة":"Marketing Specialist",
    "صحفي / صحفية":"Journalist",
    "كاتب / كاتبة":"Writer",
    "مترجم / مترجمة":"Translator",
    "باحث / باحثة":"Researcher",
    "مهندس معماري":"Architect",
    "مهندس مدني":"Civil Engineer",
    "فني / فنية":"Technician",
    "عامل / عاملة":"Worker",
    "حرفي / حرفية":"Craftsperson",
    "كهربائي":"Electrician",
    "ميكانيكي":"Mechanic",
    "سائق / سائقة":"Driver",
    "طيار / طيارة":"Pilot",
    "عسكري / عسكرية":"Military Personnel",
    "شرطي / شرطية":"Police Officer",
    "مزارع / مزارعة":"Farmer",
    "طباخ / طباخة":"Chef",
    "صاحب مطعم أو مقهى":"Restaurant or Café Owner",
    "فنان / فنانة":"Artist",
    "مصور / مصورة":"Photographer",
    "رياضي / رياضية":"Athlete",
    "مدرب / مدربة":"Trainer",
    "عمل حر":"Freelancer",
    "بدون عمل حالياً":"Currently Unemployed",
    "متقاعد / متقاعدة":"Retired",

    "العمل / المهنة":"Occupation",
    "اختر مهنتك أو اكتبها يدوياً":"Select your occupation",
    "اختر المهنة أو اكتب مهنة يدوياً":"Select your occupation or enter it manually",
    "الحالة الاجتماعية":"Marital Status",
    "أعزب / عزباء — لم يسبق لي الزواج":"Single / Never married",
    "أعزب / لم يسبق لي الزواج":"Single / Never married",
    "متزوج / متزوجة":"Married",
    "مطلق / مطلقة — بدون أطفال":"Divorced, no children",
    "مطلق / مطلقة بدون أطفال":"Divorced, no children",
    "مطلق / مطلقة — مع أطفال":"Divorced, with children",
    "مطلق / مطلقة مع أطفال":"Divorced, with children",
    "أرمل / أرملة — بدون أطفال":"Widowed, no children",
    "أرمل / أرملة بدون أطفال":"Widowed, no children",
    "أرمل / أرملة — مع أطفال":"Widowed, with children",
    "أرمل / أرملة مع أطفال":"Widowed, with children",
    "منفصل / منفصلة":"Separated",
    "نبذة عنك":"About Me",
    "نبذة تعريفية قصيرة":"A short introduction",
    "الدين":"Religion",
    "اختر الديانة":"Select religion",
    "الإسلام":"Islam",
    "المسيحية":"Christianity",
    "اليهودية":"Judaism",
    "الهندوسية":"Hinduism",
    "البوذية":"Buddhism",
    "السيخية":"Sikhism",
    "الجاينية":"Jainism",
    "البهائية":"Baháʼí Faith",
    "الزرادشتية":"Zoroastrianism",
    "ديانة تقليدية أو أخرى":"Traditional or other religion",
    "لا أتبع ديانة":"No religion",
    "أفضل عدم الإفصاح":"Prefer not to say",
    "اكتب نبذة عن شخصيتك وتطلعاتك لشريك الحياة... (مثال: إنسان طموح، محب للعائلة...)":"Describe your personality and what you seek in a partner...",
    "📏 الطول":"📏 Height",
    "الطول (سم)":"Height (cm)",
    "الطول بالسنتيمتر":"Height in centimeters",
    "سم":"cm",
    "⚖️ الوزن":"⚖️ Weight",
    "الوزن (كغ)":"Weight (kg)",
    "الوزن بالكيلوغرام":"Weight in kilograms",
    "كغ":"kg",
    "الاهتمامات والهوايات":"Interests & Hobbies",
    "اختر 3 اهتمامات على الأقل":"Choose at least 3 interests",
    "السفر":"Travel",
    "القراءة":"Reading",
    "العائلة":"Family",
    "الرياضة":"Sports",
    "الطهي":"Cooking",
    "القهوة المختصة":"Specialty Coffee",
    "التطوير الذاتي":"Personal Growth",
    "العمل التطوعي":"Volunteering",
    "الثقافة والفن":"Arts & Culture",
    "السابق":"Back",
    "حفظ ومتابعة":"Save & Continue",
    "يمكنك تعديل معلوماتك لاحقاً من الإعدادات":"You can update your details later in Settings.",
    "جميع معلوماتك مشفرة ومحفوظة وفق شروط الخصوصية":"Your information is encrypted and protected by our Privacy Policy",
    "يرجى إدخال العمل أو المهنة":"Please enter your occupation.",
    "يرجى اختيار الحالة الاجتماعية":"Please select your marital status.",
    "يرجى اختيار الدين":"Please select your religion.",
    "يرجى كتابة نبذة تعريفية عنك":"Please write a short introduction.",
    "يرجى إدخال الطول بشكل صحيح (100 إلى 250 سم)":"Enter a valid height (100–250 cm).",
    "يرجى إدخال الوزن بشكل صحيح (30 إلى 300 كغ)":"Enter a valid weight (30–300 kg).",
    "يرجى اختيار 3 اهتمامات على الأقل":"Please select at least 3 interests.",
    "لا توجد نتائج مطابقة":"No matching results.",
    "إغلاق":"Close",
    "ابحث هنا...":"Search here...",
    "استخدام هذه المهنة":"Use this occupation",
    "اختر العمر":"Select age",
    "اختر المستوى التعليمي":"Select education level",
    "اختر الحالة الاجتماعية المفضلة":"Select preferred marital status",
    "اختر عمل الشريك":"Select partner employment",
    "اختر تفضيل التدخين":"Select smoking preference",
    "اختر ديانتك":"Select religion",
    'الخطوة 1 من 5':'Step 1 of 5','الخطوة 2 من 5':'Step 2 of 5','الخطوة 3 من 5':'Step 3 of 5','الخطوة 4 من 5':'Step 4 of 5','الخطوة 5 من 5':'Step 5 of 5',
    'البيانات الأساسية':'Basic Details','معلوماتك الشخصية':'About You','مواصفات شريك الحياة':'Partner Preferences','نمط الحياة والصفات':'Lifestyle & Values','التحقق والجدية':'Verification',
    'لنكمل بناء ملفك الشخصي ✨':'Let’s build your profile ✨',
    'تزيد الصورة الواضحة من فرص التوافق بنسبة %85':'A clear photo can improve your chances of a match by 85%.',
    'تزيد الصورة الواضحة من فرص التوافق بنسبة 85%':'A clear photo can improve your chances of a match by 85%.','أخبرنا عن نفسك لمساعدتنا في العثور على الشريك الأنسب لك':'Tell us about yourself so we can find a compatible partner.',
    'أضف صورك الشخصية':'Add Your Photos','الصورة الشخصية':'Profile Photo','الصورة الرئيسية':'Main Photo','أضف صورتين على الأقل':'Add at least 2 photos','صورتك الواضحة تزيد من فرص التوافق بنسبة 85%':'A clear photo can improve your chances of a match by 85%.',
    'ذكر':'Male','أنثى':'Female','العمر':'Age','الدولة والمدينة':'Country & City','اختر الدولة':'Select country','اختر المدينة':'Select city','ابحث عن الدولة أو المدينة':'Search for a country or city',
    'يمكنك تعديل هذه البيانات لاحقاً من الإعدادات':'You can update these details later in Settings.','حفظ ومتابعة':'Save & Continue','السابق':'Back',
    'معلوماتك الشخصية':'About You','عرّف بنفسك وباهتماماتك لتسهيل التوافق':'Tell us about yourself and your interests.','الاسم الكامل':'Full Name','المهنة':'Occupation','الحالة الاجتماعية':'Marital Status','الطول':'Height','الوزن':'Weight','نبذة عنك':'About Me','اكتب نبذة قصيرة عن نفسك':'Write a short introduction.',
    'الاهتمامات والهوايات':'Interests & Hobbies','اختر اهتماماتك':'Choose your interests','السفر':'Travel','القراءة':'Reading','العائلة':'Family','الرياضة':'Sports','الطهي':'Cooking','القهوة المختصة':'Specialty Coffee','التطوير الذاتي':'Personal Growth','العمل التطوعي':'Volunteering','الثقافة والفن':'Arts & Culture',
    'تفضيلات شريك الحياة':'Partner Preferences','حدّد العمر والموقع والمستوى التعليمي المناسب لك':'Choose your preferred age range, location and education.','العمر المفضل للشريك':'Preferred Partner Age','سنة':'years','مكان الإقامة المفضل':'Preferred Location','المستوى التعليمي':'Education','لا يشترط مستوى محدد':'No preference','جامعي فما فوق':'University or higher','دراسات عليا (ماستر / دكتوراه)':'Postgraduate (Master’s / PhD)','ثانوي أو مهني':'Secondary or vocational','الحالة الاجتماعية المفضلة':'Preferred Marital Status','لا مانع':'No preference','أعزب / لم يسبق لي الزواج':'Single / Never married','أعزب أو مطلق بدون أطفال':'Single or divorced, no children',
    'أعزب / لم يسبق له الزواج':'Single / Never married','اختر الدولة':'Select country',
    'اختر ما يناسب تطلعاتك للحياة المشتركة':'Choose what best matches your vision for married life.',
    'عمل الشريك':'Partner’s Employment','لا مانع / شريك عامل':'No preference / Employed','يفضل أن يعمل':'Preferably employed','يفضل التفرغ للأسرة':'Preferably family-focused','التدخين':'Smoking','غير مدخن':'Non-smoker','الصفات الأكثر أهمية (اختر 3 صفات)':'Most Important Qualities (Choose 3)','اختر 3 صفات أهمية على الأقل':'Select at least 3 qualities','الصدق والأمانة':'Honesty & Integrity','الاحترام المتبادل':'Mutual Respect','حب العائلة والترابط':'Family-Oriented','التفاهم الفكري':'Intellectual Compatibility','الطموح والمسؤولية':'Ambition & Responsibility','الالتزام الديني':'Faith & Values','البساطة والمرح':'Simplicity & Joy','الكرم والتقدير':'Kindness & Appreciation',
    'كلمات إضافية عن شريك حياتك المنشود':'A Few More Words About Your Ideal Partner','صف شريك حياتك بكلماتك الخاصة':'Describe your ideal partner in your own words.','ما هي الصفات أو الأخلاق التي تعتبرها جوهرية في شريك حياتك؟...':'What qualities matter most to you in a life partner?',
    'التحقق والجدية':'Verification & Commitment','وثّق حسابك وحدد توقعاتك بوضوح':'Verify your account and share your intentions.','التحقق من الهوية':'Identity Verification','التقط صورة سيلفي حية للتوثيق':'Take a live selfie for verification','لمطابقة هويتك والحصول على شارة التوثيق الزرقاء':'To verify your identity and receive the blue verification badge','(لن تُنشر صورتك الشخصية للعامة)':'(Your selfie will never be public)','بدء التحقق السريع ⚡':'Start Verification ⚡','قيد المراجعة':'Under Review',
    'الجدية وتوقعات الزواج':'Marriage Intentions','متى تأمل في إتمام الزواج؟':'When do you hope to get married?','خلال 6 أشهر إلى سنة':'Within 6–12 months','في أقرب وقت (أقل من 6 أشهر)':'As soon as possible (under 6 months)','خلال سنة إلى سنتين':'Within 1–2 years','بعد التعارف والتوافق الجاد':'After getting to know each other',
    'اختر موعد الزواج':'Choose Your Timeline','ميثاق Azul للزواج الجاد':'AZUL Commitment','أوافق على ميثاق الجدية':'I agree to AZUL’s commitment guidelines','إتمام وتفعيل الحساب 🎉':'Complete Registration 🎉','بإتمام التسجيل، أنت توافق على شروط الاستخدام وسياسة الخصوصية':'By registering, you agree to the Terms of Use and Privacy Policy','جميع بياناتك مشفرة ومحمية وفق شروط الخصوصية':'Your data is encrypted and protected under our Privacy Policy','جميع معلوماتك مشفرة ومحفوظة وفق شروط الخصوصية':'Your information is encrypted and protected under our Privacy Policy','تفضيلاتك تساعدنا في اقتراح الشريك الأنسب':'Your preferences help us suggest compatible partners.',
    'إغلاق':'Close','التحقق بصورة سيلفي':'Selfie Verification','ضع وجهك داخل الإطار والتقط صورة واضحة للتحقق من هويتك.':'Position your face inside the frame and take a clear selfie to verify your identity.','جارٍ تجهيز الكاميرا':'Preparing camera…','معاينة صورة السيلفي':'Selfie preview','التقط صورة':'Capture Photo','التقاط الصورة':'Capture Photo','إعادة الالتقاط':'Retake Photo','تأكيد الصورة ومتابعة':'Confirm & Continue','فتح كاميرا الجهاز':'Open Device Camera','ضع وجهك داخل الإطار':'Position your face inside the frame','✓ إضاءة أمامية جيدة':'✓ Use good front lighting','✓ انظر مباشرة إلى الكاميرا':'✓ Look directly at the camera','✓ أزل النظارات الشمسية':'✓ Remove your sunglasses','إضاءة أمامية جيدة':'Use good front lighting','انظر مباشرة إلى الكاميرا':'Look directly at the camera','أزل النظارات الشمسية':'Remove sunglasses','صورتك مخصصة للتحقق من الهوية ولا تظهر للعامة.':'Your photo is used only to verify your identity and will never be visible to the public.',
    'تم اختيار الموقع بنجاح':'Location selected.','لم نعثر على مكان مطابق. جرّب كتابة الاسم بشكل مختلف.':'No matching place found. Try another search.','تعذر البحث الآن. تحقق من اتصال الإنترنت وحاول مجدداً.':'Search unavailable. Check your connection and try again.','جارٍ البحث عن الأماكن…':'Searching places…','اختر المكان الصحيح من النتائج لإضافته.':'Select the correct location from the results.','اكتب حرفاً إضافياً للبحث.':'Enter one more character to search.','اكتب اسم الدولة أو المدينة للبحث.':'Search for a country or city.','تعذر الاتصال بخدمة البحث':'Could not connect to location search.',
    'يجب إضافة صورتين على الأقل وبحد أقصى 5 صور':'Add at least 2 photos and no more than 5.','يرجى الموافقة على ميثاق الجدية لإتمام التسجيل':'Please accept the commitment guidelines to continue.','تعذر الاتصال بخادم AZUL':'Could not connect to the AZUL server.','يرجى اختيار صورة السيلفي لإتمام التحقق':'Please take a selfie to complete verification.','يرجى حذف الصور المرفوضة وانتظار اكتمال فحص جميع الصور.':'Remove rejected photos and wait for all photo checks to finish.','جارٍ رفع الصور وحفظ معلومات حسابك…':'Uploading photos and saving your account…','يرجى عدم إغلاق التطبيق':'Please keep the app open.','جارٍ حفظ معلومات ملفك الشخصي…':'Saving your profile…','جارٍ إنهاء إعداد حسابك…':'Finalizing your account…','تم حفظ بياناتك وصورك بنجاح 🎉':'Your details and photos were saved successfully 🎉','تعذر حفظ البيانات. حاول مرة أخرى':'Could not save your details. Please try again.'
  };
  function obLanguage(){return 'en';}
  function obTranslateValue(value, lang){
    if(lang==='ar') return value;
    const raw=String(value??'');
    const trimmed=raw.trim();
    if(!trimmed) return value;
    if(OB_EN[trimmed]) return raw.replace(trimmed,OB_EN[trimmed]);
    return value;
  }
  function obApplyLanguage(){
    const root=document.getElementById('azul-onboarding-overlay');
    if(!root) return;
    const lang=obLanguage(), rtl=lang==='ar';
    root.setAttribute('dir',rtl?'rtl':'ltr');
    root.setAttribute('lang',lang);
    root.querySelectorAll('[data-ob-original]').forEach(el=>{
      const original=el.getAttribute('data-ob-original');
      if(el.tagName==='OPTION') el.textContent=lang==='ar'?original:(OB_EN[original]||original);
      else el.textContent=lang==='ar'?original:(OB_EN[original]||original);
    });
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    const nodes=[]; while(walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(node=>{
      if(!node.parentElement || node.parentElement.closest('script,style,svg,[data-ob-no-translate]')) return;
      if(!node.__obOriginal) node.__obOriginal=node.nodeValue;
      node.nodeValue=obTranslateValue(node.__obOriginal,lang);
    });
    // Explicitly refresh interest chip labels after each language change; keep Arabic data-val values for saved profile compatibility.
    root.querySelectorAll('#ob-interests-chips .azul-ob-chip').forEach(button=>{
      const value=button.getAttribute('data-val')||'';
      const icons={'السفر':'✈️ ','القراءة':'📚 ','العائلة':'🏡 ','الرياضة':'🏃🏻 ','الطهي':'🍳 ','القهوة المختصة':'☕ ','التطوير الذاتي':'🌱 ','العمل التطوعي':'🤝 ','الثقافة والفن':'🎨 '};
      const labelNode=Array.from(button.childNodes).find(child=>child.nodeType===Node.TEXT_NODE);
      if(labelNode) labelNode.nodeValue=(icons[value]||'')+(lang==='ar'?value:(OB_EN[value]||value))+' ';
    });
    // Translate Step 4 quality chips explicitly; their emoji prefix prevents exact text-node dictionary matching.
    root.querySelectorAll('#ob-qualities-chips .azul-ob-chip').forEach(button=>{
      const value=button.getAttribute('data-val')||'';
      const labelNode=Array.from(button.childNodes).find(child=>child.nodeType===Node.TEXT_NODE);
      if(labelNode) labelNode.nodeValue=(obLanguage()==='ar'?value:(OB_EN[value]||value))+' ';
    });
    // The selfie camera message is updated dynamically after the modal opens,
    // so translate it explicitly instead of relying only on the initial text-node pass.
    const selfieCameraMessage=root.querySelector('#ob-selfie-camera-message');
    if(selfieCameraMessage){
      const cameraText=selfieCameraMessage.textContent.trim();
      if(cameraText==='ضع وجهك داخل الإطار'||cameraText==='Position your face inside the frame'){
        selfieCameraMessage.textContent=obTranslateValue('ضع وجهك داخل الإطار',lang);
      }
    }
    // The privacy note starts with a lock emoji, so exact dictionary matching
    // cannot translate the full text node; set the complete localized sentence.
    const selfiePrivacy=root.querySelector('.azul-selfie-privacy');
    if(selfiePrivacy){
      selfiePrivacy.textContent=lang==='ar'
        ? '🔒 صورتك مخصصة للتحقق من الهوية ولا تظهر للعامة.'
        : '🔒 Your photo is used only to verify your identity and will never be visible to the public.';
    }
    const selfiePreview=root.querySelector('#ob-selfie-preview');
    if(selfiePreview){
      if(!selfiePreview.hasAttribute('data-ob-alt')) selfiePreview.setAttribute('data-ob-alt',selfiePreview.getAttribute('alt')||'');
      selfiePreview.setAttribute('alt',obTranslateValue(selfiePreview.getAttribute('data-ob-alt'),lang));
    }
    root.querySelectorAll('input[placeholder],textarea[placeholder],[aria-label],[title]').forEach(el=>{
      ['placeholder','aria-label','title'].forEach(attr=>{
        if(!el.hasAttribute(attr)) return;
        const key='data-ob-'+attr;
        if(!el.hasAttribute(key)) el.setAttribute(key,el.getAttribute(attr));
        el.setAttribute(attr,obTranslateValue(el.getAttribute(key),lang));
      });
    });
    root.querySelectorAll('select option').forEach(option=>{
      if(!option.hasAttribute('data-ob-original')) option.setAttribute('data-ob-original',option.textContent.trim());
      const original=option.getAttribute('data-ob-original');
      option.textContent=lang==='ar'?original:(OB_EN[original]||original);
    });
    // Step 3 age-range suffix is embedded in a dynamic text node, so translate it separately.
    const ageRangeLabel=root.querySelector('#ob-partner-age-label');
    if(ageRangeLabel && !rtl) ageRangeLabel.textContent=ageRangeLabel.textContent.replace(/\s*سنة\s*$/,' years');
    // Step 5 only: correct the English back label without changing shared labels on other steps.
    const stepFiveBack=root.querySelector('#ob-prev-5 span:first-child');
    if(stepFiveBack) stepFiveBack.textContent=lang==='ar'?'السابق':'Back';
    const meta=STEP_META[currentStep];
    const counter=root.querySelector('#azul-ob-step-counter'), tag=root.querySelector('#azul-ob-step-tag');
    if(counter) counter.textContent=lang==='ar'?meta.counter:OB_EN[meta.counter]||meta.counter;
    if(tag) tag.textContent=lang==='ar'?meta.tag:OB_EN[meta.tag]||meta.tag;
  }
  const obLangObserver=new MutationObserver(()=>obApplyLanguage());
  obLangObserver.observe(document.documentElement,{attributes:true,attributeFilter:['lang','dir']});
  document.addEventListener('DOMContentLoaded',()=>{obApplyLanguage();});
  window.addEventListener('storage',event=>{if(event.key==='azul_app_language') obApplyLanguage();});

})();
