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
    city: 'الجزائر، العاصمة',
    age: 26,
    profession: '',
    maritalStatus: 'أعزب / لم يسبق لي الزواج',
    bio: '',
    interests: ['السفر', 'القراءة', 'العائلة'],
    partnerAgeMin: 22,
    partnerAgeMax: 32,
    prefLocation: 'الجزائر (أو أي ولاية)',
    prefEducation: 'جامعي فما فوق',
    prefMarital: 'أعزب / لم يسبق له الزواج',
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
      onboardingRoot.scrollTop = 0;
    }
    document.body.classList.toggle('azul-ob-step-one-lock', currentStep === 1 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
    document.body.classList.toggle('azul-ob-step-two-lock', currentStep === 2 && onboardingRoot && !onboardingRoot.classList.contains('is-hidden'));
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
    if (!minEl || !maxEl) return;

    function updateRange() {
      let minVal = Number(minEl.value);
      let maxVal = Number(maxEl.value);
      if (minVal > maxVal - 1) {
        minVal = maxVal - 1;
        minEl.value = minVal;
      }
      state.partnerAgeMin = minVal;
      state.partnerAgeMax = maxVal;
      if (labelEl) labelEl.textContent = `${minVal} - ${maxVal} سنة`;
      if (fillEl) {
        const minPct = ((minVal - 18) / (60 - 18)) * 100;
        const maxPct = ((maxVal - 18) / (60 - 18)) * 100;
        fillEl.style.left = `calc(14px + ${(minPct / 100) * 100}% * 0.9)`;
        fillEl.style.width = `${Math.max(4, maxPct - minPct)}%`;
      }
    }

    minEl.addEventListener('input', updateRange);
    maxEl.addEventListener('input', updateRange);
    updateRange();
  }

  function bindVerification() {
    const btn = document.getElementById('ob-start-verify');
    const input = document.getElementById('ob-selfie-input');
    const status = document.getElementById('ob-verify-status');
    if (!btn || !input) return;

    if (status) status.hidden = true;
    btn.addEventListener('click', () => input.click());
    input.addEventListener('change', (e) => {
      selfieFile = e.target.files && e.target.files[0] ? e.target.files[0] : null;
      state.selfieVerified = false;
      if (status) status.hidden = true;
    });
  }

  function collectFormValues() {
    state.city = document.getElementById('ob-city')?.value || state.city;
    state.age = Number(document.getElementById('ob-age')?.value || state.age);
    state.profession = document.getElementById('ob-profession')?.value.trim() || '';
    state.maritalStatus = document.getElementById('ob-marital')?.value || state.maritalStatus;
    state.bio = document.getElementById('ob-bio')?.value.trim() || '';

    state.prefLocation = document.getElementById('ob-pref-location')?.value || state.prefLocation;
    state.prefEducation = document.getElementById('ob-pref-edu')?.value || state.prefEducation;
    state.prefMarital = document.getElementById('ob-pref-marital')?.value || state.prefMarital;
    state.prefReligion = document.getElementById('ob-pref-religion')?.value || state.prefReligion;
    state.prefWork = document.getElementById('ob-pref-work')?.value || state.prefWork;
    state.prefSmoking = document.getElementById('ob-pref-smoking')?.value || state.prefSmoking;
    state.partnerNotes = document.getElementById('ob-partner-notes')?.value.trim() || '';

    state.blurPhotos = Boolean(document.getElementById('ob-blur-photos')?.checked);
    state.marriageTimeline = document.getElementById('ob-timeline')?.value || state.marriageTimeline;
    state.contactPreference = document.getElementById('ob-contact-pref')?.value || state.contactPreference;
    state.pledgeAccepted = Boolean(
      document.getElementById('ob-pledge-1')?.checked &&
      document.getElementById('ob-pledge-2')?.checked
    );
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
  };

  document.addEventListener('DOMContentLoaded', () => {
    populateAges();
    bindPhotoUpload();
    bindToggleGroups();
    bindChips('ob-interests-chips', 'interests');
    bindChips('ob-qualities-chips', 'partnerQualities');
    bindCounters();
    bindPartnerAgeRange();
    bindVerification();
    bindNavigation();
  });
})();
