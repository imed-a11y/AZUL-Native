(function () {
  const STEP_META = {
    1: { counter: 'الخطوة 1 من 5', tag: 'البيانات الأساسية' },
    2: { counter: 'الخطوة 2 من 5', tag: 'تفاصيل الملف الشخصي' },
    3: { counter: 'الخطوة 3 من 5', tag: 'مواصفات شريك الحياة' },
    4: { counter: 'الخطوة 4 من 5', tag: 'نمط الحياة والصفات' },
    5: { counter: 'الخطوة 5 من 5', tag: 'التحقق وتأكيد الجدية' }
  };

  let currentStep = 1;
  let selfieFile = null;
  const state = {
    photoDataUrl: '',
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
    if (counterEl) counterEl.textContent = STEP_META[currentStep].counter;
    if (tagEl) tagEl.textContent = STEP_META[currentStep].tag;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function bindPhotoUpload() {
    const input = document.getElementById('ob-photo-input');
    const img = document.getElementById('ob-photo-img');
    const placeholder = document.getElementById('ob-photo-placeholder');
    if (!input) return;

    input.addEventListener('change', (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        state.photoDataUrl = reader.result;
        img.src = reader.result;
        img.hidden = false;
        placeholder.hidden = true;
        showToast('تم رفع الصورة الشخصية بنجاح ✨');
      };
      reader.readAsDataURL(file);
    });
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

    document.getElementById('ob-next-1')?.addEventListener('click', () => {
      collectFormValues();
      goToStep(2);
    });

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

    document.getElementById('ob-prev-3')?.addEventListener('click', () => goToStep(2));
    document.getElementById('ob-next-3')?.addEventListener('click', () => {
      collectFormValues();
      goToStep(4);
    });

    document.getElementById('ob-prev-4')?.addEventListener('click', () => goToStep(3));
    document.getElementById('ob-next-4')?.addEventListener('click', () => {
      collectFormValues();
      if (state.partnerQualities.length < 3) {
        showToast('يرجى اختيار 3 صفات أساسية على الأقل');
        return;
      }
      goToStep(5);
    });

    document.getElementById('ob-prev-5')?.addEventListener('click', () => goToStep(4));

    document.getElementById('ob-finish-btn')?.addEventListener('click', async () => {
      collectFormValues();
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

        let avatarUrl = '';
        if (state.photoDataUrl) {
          const photoBlob = await fetch(state.photoDataUrl).then(r => r.blob());
          const contentType = photoBlob.type || 'image/jpeg';
          const upload = await window.azulApi('/api/me/photos/upload-url', {
            method: 'POST',
            body: JSON.stringify({ contentType, size: photoBlob.size })
          });
          const putResult = await fetch(upload.uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Type': contentType },
            body: photoBlob
          });
          if (!putResult.ok) throw new Error('فشل رفع الصورة الشخصية');
          const completed = await window.azulApi('/api/me/photos/complete', {
            method: 'POST',
            body: JSON.stringify({ key: upload.key, contentType, size: photoBlob.size })
          });
          avatarUrl = completed.photo?.url || upload.publicUrl || '';
        }

        if (!selfieFile) throw new Error('يرجى اختيار صورة السيلفي لإتمام التحقق');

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

        const profilePayload = { bio: state.bio || '', city: state.city || '', age: Number(state.age), gender: state.gender };
        if (avatarUrl) profilePayload.avatarUrl = avatarUrl;
        await window.azulApi('/api/me/profile', {
          method: 'PATCH',
          body: JSON.stringify(profilePayload)
        });

        const existing = await window.azulApi('/api/me/settings');
        const savedState = { ...state };
        delete savedState.photoDataUrl;
        delete savedState.selfieVerified;
        const settings = {
          ...(existing.settings || {}),
          onboardingProfile: {
            ...savedState,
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
          detail: { ...savedState, avatarUrl }
        }));
        showToast('تم حفظ بياناتك بنجاح 🎉');
        if (typeof window.onAzulOnboardingComplete === 'function') {
          await window.onAzulOnboardingComplete({ ...savedState, avatarUrl });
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
