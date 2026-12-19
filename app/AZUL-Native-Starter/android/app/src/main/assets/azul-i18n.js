
      const AZUL_LANGUAGES = [
        ['ar','العربية','Arabic'],['en','English','English'],['en-GB','English (UK)','English (United Kingdom)'],
        ['fr','Français','French'],['de','Deutsch','German'],['es','Español','Spanish'],['tr','Türkçe','Turkish'],
        ['ru','Русский','Russian'],['ms','Melayu','Malay'],['id','Indonesia','Indonesian'],['it','Italiano','Italian'],
        ['nl','Nederlands','Dutch'],['ur','اردو','Urdu'],['fa','فارسی','Persian'],['hi','हिन्दी','Hindi'],['bn','বাংলা','Bangla']
      ];
      const AZUL_RTL = ['ar','ur','fa'];
      const AZUL_TEXT = {
        'en': {
          'منصة الزواج الجاد والتواصل الراقي 🛡️':'A platform for serious marriage and meaningful connections 🛡️','':'Welcome to Azul','':'Create a new account','تسجيل الدخول':'Log in','الاسم الكامل':'Full name','العمر':'Age','الجنس':'Gender','ذكر 👨🏻':'Male 👨🏻','أنثى 🧕🏻':'Female 🧕🏻','المدينة / الدولة':'City / Country','البريد الإلكتروني أو رقم الهاتف':'Email or phone number','كلمة المرور':'Password','إتمام التسجيل والدخول للتطبيق 💜':'Sign up and enter the app 💜','تسجيل الدخول 🔓':'Log in 🔓','المحادثات':'Chats','الزواج':'Marriage','الأصدقاء':'Friends','جماعة':'Community','من Azul':'From Azul','منشور جديد':'New post','استكشف':'Explore','القائمة':'Menu','متصلة الآن':'Online now','تعديل الملف ✏️':'Edit profile ✏️','مشاركة 🔗':'Share 🔗','الباقة الذهبية':'Basic plan','ترقية الآن':'Upgrade now','إعجاب بك':'Likes','مجاملات (+3)':'Compliments (+3)','الخصوصية والتحكم الكامل':'Privacy & controls','التصفح الخفي (Private Mode)':'Private browsing','تعتيم الصور الشخصية':'Blur profile photos','الإشعارات الفورية':'Push notifications','تسجيل الخروج والعودة لشاشة التسجيل':'Log out','إغلاق':'Close','إلغاء':'Cancel','حفظ التغييرات وتحديث الملف':'Save changes','رفع صورة جديدة':'Upload a new photo','تعديل الملف الشخصي ✍️':'Edit profile ✍️','فلاتر البحث المتقدمة 🎯':'Advanced search filters 🎯','تطبيق الفلاتر':'Apply filters','مسح':'Clear','السفر حول العالم 🌍':'Travel around the world 🌍','نشر في مجتمع جماعة':'Post to the community','إرسال':'Send','ابدأ المحادثة الآن 💬':'Start chatting now 💬','متصل الآن 🟢':'Online 🟢','بالقرب منك 📍':'Nearby 📍','الكل':'All','المدينة أو الدولة':'City or country','العمر الأقصى':'Maximum age','اللغة':'Language','🌐 لغة التطبيق':'🌐 App language'
        },
        'fr': {
          'منصة الزواج الجاد والتواصل الراقي 🛡️':'Plateforme de rencontres sérieuses et de mariage 🛡️','':'Bienvenue sur Azul','':'Créer un compte','تسجيل الدخول':'Se connecter','الاسم الكامل':'Nom complet','العمر':'Âge','الجنس':'Genre','ذكر 👨🏻':'Homme 👨🏻','أنثى 🧕🏻':'Femme 🧕🏻','المدينة / الدولة':'Ville / Pays','البريد الإلكتروني أو رقم الهاتف':'E-mail ou téléphone','كلمة المرور':'Mot de passe','إتمام التسجيل والدخول للتطبيق 💜':'Créer un compte et entrer 💜','تسجيل الدخول 🔓':'Se connecter 🔓','المحادثات':'Messages','الزواج':'Mariage','الأصدقاء':'Amis','جماعة':'Communauté','من Azul':'De Azul','منشور جديد':'Nouvelle publication','استكشف':'Découvrir','القائمة':'Menu','متصلة الآن':'En ligne','تعديل الملف ✏️':'Modifier le profil ✏️','مشاركة 🔗':'Partager 🔗','الباقة الذهبية':'Offre de base','ترقية الآن':'Mettre à niveau','إعجاب بك':'Mentions J’aime','مجاملات (+3)':'Compliments (+3)','الخصوصية والتحكم الكامل':'Confidentialité et contrôle','التصفح الخفي (Private Mode)':'Navigation privée','تعتيم الصور الشخصية':'Flouter les photos','الإشعارات الفورية':'Notifications push','تسجيل الخروج والعودة لشاشة التسجيل':'Se déconnecter','إغلاق':'Fermer','إلغاء':'Annuler','حفظ التغييرات وتحديث الملف':'Enregistrer les modifications','رفع صورة جديدة':'Téléverser une photo','تعديل الملف الشخصي ✍️':'Modifier le profil ✍️','فلاتر البحث المتقدمة 🎯':'Filtres de recherche avancés 🎯','تطبيق الفلاتر':'Appliquer les filtres','مسح':'Effacer','السفر حول العالم 🌍':'Voyager dans le monde 🌍','نشر في مجتمع جماعة':'Publier dans la communauté','إرسال':'Envoyer','ابدأ المحادثة الآن 💬':'Commencer à discuter 💬','متصل الآن 🟢':'En ligne 🟢','بالقرب منك 📍':'À proximité 📍','الكل':'Tout','المدينة أو الدولة':'Ville ou pays','العمر الأقصى':'Âge maximum','🌐 لغة التطبيق':'🌐 Langue de l’application'
        },
        'de': {
          '':'Willkommen bei Azul','':'Neues Konto erstellen','تسجيل الدخول':'Anmelden','الاسم الكامل':'Vollständiger Name','العمر':'Alter','الجنس':'Geschlecht','ذكر 👨🏻':'Männlich 👨🏻','أنثى 🧕🏻':'Weiblich 🧕🏻','المدينة / الدولة':'Stadt / Land','البريد الإلكتروني أو رقم الهاتف':'E-Mail oder Telefonnummer','كلمة المرور':'Passwort','المحادثات':'Chats','الزواج':'Ehe','الأصدقاء':'Freunde','جماعة':'Community','منشور جديد':'Neuer Beitrag','استكشف':'Entdecken','القائمة':'Menü','متصلة الآن':'Jetzt online','تعديل الملف ✏️':'Profil bearbeiten ✏️','مشاركة 🔗':'Teilen 🔗','الباقة الذهبية':'Basisplan','ترقية الآن':'Jetzt upgraden','إغلاق':'Schließen','إلغاء':'Abbrechen','إرسال':'Senden','الكل':'Alle','العمر الأقصى':'Höchstalter','تطبيق الفلاتر':'Filter anwenden','مسح':'Löschen','حفظ التغييرات وتحديث الملف':'Änderungen speichern'
        },
        'es': {
          '':'Te damos la bienvenida a Azul','':'Crear una cuenta','تسجيل الدخول':'Iniciar sesión','الاسم الكامل':'Nombre completo','العمر':'Edad','الجنس':'Género','ذكر 👨🏻':'Hombre 👨🏻','أنثى 🧕🏻':'Mujer 🧕🏻','المدينة / الدولة':'Ciudad / País','البريد الإلكتروني أو رقم الهاتف':'Correo o teléfono','كلمة المرور':'Contraseña','المحادثات':'Chats','الزواج':'Matrimonio','الأصدقاء':'Amigos','جماعة':'Comunidad','منشور جديد':'Nueva publicación','استكشف':'Explorar','القائمة':'Menú','متصلة الآن':'En línea','تعديل الملف ✏️':'Editar perfil ✏️','مشاركة 🔗':'Compartir 🔗','الباقة الذهبية':'Plan básico','ترقية الآن':'Mejorar plan','إغلاق':'Cerrar','إلغاء':'Cancelar','إرسال':'Enviar','الكل':'Todos','العمر الأقصى':'Edad máxima','تطبيق الفلاتر':'Aplicar filtros','مسح':'Borrar','حفظ التغييرات وتحديث الملف':'Guardar cambios'
        },
        'tr': {
          '':'Azul’ya hoş geldiniz','':'Yeni hesap oluştur','تسجيل الدخول':'Giriş yap','الاسم الكامل':'Ad soyad','العمر':'Yaş','الجنس':'Cinsiyet','ذكر 👨🏻':'Erkek 👨🏻','أنثى 🧕🏻':'Kadın 🧕🏻','المدينة / الدولة':'Şehir / Ülke','البريد الإلكتروني أو رقم الهاتف':'E-posta veya telefon','كلمة المرور':'Şifre','المحادثات':'Sohbetler','الزواج':'Evlilik','الأصدقاء':'Arkadaşlar','جماعة':'Topluluk','منشور جديد':'Yeni gönderi','استكشف':'Keşfet','القائمة':'Menü','متصلة الآن':'Şu anda çevrimiçi','تعديل الملف ✏️':'Profili düzenle ✏️','مشاركة 🔗':'Paylaş 🔗','الباقة الذهبية':'Temel paket','ترقية الآن':'Yükselt','إغلاق':'Kapat','إلغاء':'İptal','إرسال':'Gönder','الكل':'Tümü','العمر الأقصى':'Maksimum yaş','تطبيق الفلاتر':'Filtreleri uygula','مسح':'Temizle','حفظ التغييرات وتحديث الملف':'Değişiklikleri kaydet'
        },
        'ru': {
          '':'Добро пожаловать в Azul','':'Создать аккаунт','تسجيل الدخول':'Войти','الاسم الكامل':'Полное имя','العمر':'Возраст','الجنس':'Пол','ذكر 👨🏻':'Мужчина 👨🏻','أنثى 🧕🏻':'Женщина 🧕🏻','المدينة / الدولة':'Город / Страна','البريد الإلكتروني أو رقم الهاتف':'Эл. почта или телефон','كلمة المرور':'Пароль','المحادثات':'Чаты','الزواج':'Брак','الأصدقاء':'Друзья','جماعة':'Сообщество','منشور جديد':'Новая публикация','استكشف':'Обзор','القائمة':'Меню','متصلة الآن':'Сейчас в сети','تعديل الملف ✏️':'Изменить профиль ✏️','مشاركة 🔗':'Поделиться 🔗','الباقة الذهبية':'Базовый план','ترقية الآن':'Улучшить','إغلاق':'Закрыть','إلغاء':'Отмена','إرسال':'Отправить','الكل':'Все','العمر الأقصى':'Максимальный возраст','تطبيق الفلاتر':'Применить фильтры','مسح':'Очистить','حفظ التغييرات وتحديث الملف':'Сохранить изменения'
        },
        'ms': {
          '':'Selamat datang ke Azul','':'Cipta akaun baharu','تسجيل الدخول':'Log masuk','الاسم الكامل':'Nama penuh','العمر':'Umur','الجنس':'Jantina','ذكر 👨🏻':'Lelaki 👨🏻','أنثى 🧕🏻':'Perempuan 🧕🏻','المدينة / الدولة':'Bandar / Negara','البريد الإلكتروني أو رقم الهاتف':'E-mel atau nombor telefon','كلمة المرور':'Kata laluan','المحادثات':'Sembang','الزواج':'Perkahwinan','الأصدقاء':'Rakan','جماعة':'Komuniti','منشور جديد':'Catatan baharu','استكشف':'Teroka','القائمة':'Menu','متصلة الآن':'Dalam talian','تعديل الملف ✏️':'Edit profil ✏️','مشاركة 🔗':'Kongsi 🔗','الباقة الذهبية':'Pelan asas','ترقية الآن':'Naik taraf','إغلاق':'Tutup','إلغاء':'Batal','إرسال':'Hantar','الكل':'Semua','العمر الأقصى':'Umur maksimum','تطبيق الفلاتر':'Gunakan penapis','مسح':'Kosongkan','حفظ التغييرات وتحديث الملف':'Simpan perubahan'
        },
        'id': {
          '':'Selamat datang di Azul','':'Buat akun baru','تسجيل الدخول':'Masuk','الاسم الكامل':'Nama lengkap','العمر':'Usia','الجنس':'Jenis kelamin','ذكر 👨🏻':'Pria 👨🏻','أنثى 🧕🏻':'Wanita 🧕🏻','المدينة / الدولة':'Kota / Negara','البريد الإلكتروني أو رقم الهاتف':'Email atau nomor telepon','كلمة المرور':'Kata sandi','المحادثات':'Obrolan','الزواج':'Pernikahan','الأصدقاء':'Teman','جماعة':'Komunitas','منشور جديد':'Postingan baru','استكشف':'Jelajahi','القائمة':'Menu','متصلة الآن':'Sedang online','تعديل الملف ✏️':'Edit profil ✏️','مشاركة 🔗':'Bagikan 🔗','الباقة الذهبية':'Paket dasar','ترقية الآن':'Tingkatkan','إغلاق':'Tutup','إلغاء':'Batal','إرسال':'Kirim','الكل':'Semua','العمر الأقصى':'Usia maksimum','تطبيق الفلاتر':'Terapkan filter','مسح':'Hapus','حفظ التغييرات وتحديث الملف':'Simpan perubahan'
        },
        'it': {
          '':'Benvenuto su Azul','':'Crea un account','تسجيل الدخول':'Accedi','الاسم الكامل':'Nome completo','العمر':'Età','الجنس':'Genere','ذكر 👨🏻':'Uomo 👨🏻','أنثى 🧕🏻':'Donna 🧕🏻','المدينة / الدولة':'Città / Paese','البريد الإلكتروني أو رقم الهاتف':'Email o telefono','كلمة المرور':'Password','المحادثات':'Chat','الزواج':'Matrimonio','الأصدقاء':'Amici','جماعة':'Community','منشور جديد':'Nuovo post','استكشف':'Esplora','القائمة':'Menu','متصلة الآن':'Online','تعديل الملف ✏️':'Modifica profilo ✏️','مشاركة 🔗':'Condividi 🔗','الباقة الذهبية':'Piano base','ترقية الآن':'Passa a un piano superiore','إغلاق':'Chiudi','إلغاء':'Annulla','إرسال':'Invia','الكل':'Tutti','العمر الأقصى':'Età massima','تطبيق الفلاتر':'Applica filtri','مسح':'Cancella','حفظ التغييرات وتحديث الملف':'Salva modifiche'
        },
        'nl': {
          '':'Welkom bij Azul','':'Account aanmaken','تسجيل الدخول':'Inloggen','الاسم الكامل':'Volledige naam','العمر':'Leeftijd','الجنس':'Geslacht','ذكر 👨🏻':'Man 👨🏻','أنثى 🧕🏻':'Vrouw 🧕🏻','المدينة / الدولة':'Stad / Land','البريد الإلكتروني أو رقم الهاتف':'E-mail of telefoonnummer','كلمة المرور':'Wachtwoord','المحادثات':'Chats','الزواج':'Huwelijk','الأصدقاء':'Vrienden','جماعة':'Community','منشور جديد':'Nieuw bericht','استكشف':'Ontdekken','القائمة':'Menu','متصلة الآن':'Nu online','تعديل الملف ✏️':'Profiel bewerken ✏️','مشاركة 🔗':'Delen 🔗','الباقة الذهبية':'Basisabonnement','ترقية الآن':'Upgraden','إغلاق':'Sluiten','إلغاء':'Annuleren','إرسال':'Verzenden','الكل':'Alles','العمر الأقصى':'Maximumleeftijd','تطبيق الفلاتر':'Filters toepassen','مسح':'Wissen','حفظ التغييرات وتحديث الملف':'Wijzigingen opslaan'
        },
        'ur': {
          '':'Azul میں خوش آمدید','':'نیا اکاؤنٹ بنائیں','تسجيل الدخول':'لاگ اِن','الاسم الكامل':'پورا نام','العمر':'عمر','الجنس':'جنس','ذكر 👨🏻':'مرد 👨🏻','أنثى 🧕🏻':'عورت 🧕🏻','المدينة / الدولة':'شہر / ملک','البريد الإلكتروني أو رقم الهاتف':'ای میل یا فون نمبر','كلمة المرور':'پاس ورڈ','المحادثات':'چیٹس','الزواج':'شادی','الأصدقاء':'دوست','جماعة':'کمیونٹی','منشور جديد':'نئی پوسٹ','استكشف':'دریافت کریں','القائمة':'مینو','متصلة الآن':'ابھی آن لائن','تعديل الملف ✏️':'پروفائل میں ترمیم ✏️','مشاركة 🔗':'شیئر کریں 🔗','الباقة الذهبية':'بنیادی پلان','ترقية الآن':'اپ گریڈ کریں','إغلاق':'بند کریں','إلغاء':'منسوخ کریں','إرسال':'بھیجیں','الكل':'سب','العمر الأقصى':'زیادہ سے زیادہ عمر','تطبيق الفلاتر':'فلٹر لگائیں','مسح':'صاف کریں','حفظ التغييرات وتحديث الملف':'تبدیلیاں محفوظ کریں'
        },
        'fa': {
          '':'به Azul خوش آمدید','':'ایجاد حساب جدید','تسجيل الدخول':'ورود','الاسم الكامل':'نام کامل','العمر':'سن','الجنس':'جنسیت','ذكر 👨🏻':'مرد 👨🏻','أنثى 🧕🏻':'زن 🧕🏻','المدينة / الدولة':'شهر / کشور','البريد الإلكتروني أو رقم الهاتف':'ایمیل یا شماره تلفن','كلمة المرور':'گذرواژه','المحادثات':'گفتگوها','الزواج':'ازدواج','الأصدقاء':'دوستان','جماعة':'انجمن','منشور جديد':'پست جدید','استكشف':'کاوش','القائمة':'منو','متصلة الآن':'آنلاین','تعديل الملف ✏️':'ویرایش نمایه ✏️','مشاركة 🔗':'اشتراک‌گذاری 🔗','الباقة الذهبية':'طرح پایه','ترقية الآن':'ارتقا','إغلاق':'بستن','إلغاء':'لغو','إرسال':'ارسال','الكل':'همه','العمر الأقصى':'حداکثر سن','تطبيق الفلاتر':'اعمال فیلترها','مسح':'پاک کردن','حفظ التغييرات وتحديث الملف':'ذخیره تغییرات'
        },
        'hi': {
          '':'Azul में आपका स्वागत है','':'नया खाता बनाएँ','تسجيل الدخول':'लॉग इन करें','الاسم الكامل':'पूरा नाम','العمر':'उम्र','الجنس':'लिंग','ذكر 👨🏻':'पुरुष 👨🏻','أنثى 🧕🏻':'महिला 🧕🏻','المدينة / الدولة':'शहर / देश','البريد الإلكتروني أو رقم الهاتف':'ईमेल या फ़ोन नंबर','كلمة المرور':'पासवर्ड','المحادثات':'चैट','الزواج':'विवाह','الأصدقاء':'मित्र','جماعة':'समुदाय','منشور جديد':'नई पोस्ट','استكشف':'खोजें','القائمة':'मेनू','متصلة الآن':'अभी ऑनलाइन','تعديل الملف ✏️':'प्रोफ़ाइल संपादित करें ✏️','مشاركة 🔗':'शेयर करें 🔗','الباقة الذهبية':'बेसिक प्लान','ترقية الآن':'अपग्रेड करें','إغلاق':'बंद करें','إلغاء':'रद्द करें','إرسال':'भेजें','الكل':'सभी','العمر الأقصى':'अधिकतम आयु','تطبيق الفلاتر':'फ़िल्टर लागू करें','مسح':'साफ़ करें','حفظ التغييرات وتحديث الملف':'बदलाव सहेजें'
        },
        'bn': {
          '':'Azul-তে স্বাগতম','':'নতুন অ্যাকাউন্ট তৈরি করুন','تسجيل الدخول':'লগ ইন','الاسم الكامل':'পূর্ণ নাম','العمر':'বয়স','الجنس':'লিঙ্গ','ذكر 👨🏻':'পুরুষ 👨🏻','أنثى 🧕🏻':'নারী 🧕🏻','المدينة / الدولة':'শহর / দেশ','البريد الإلكتروني أو رقم الهاتف':'ইমেইল বা ফোন নম্বর','كلمة المرور':'পাসওয়ার্ড','المحادثات':'চ্যাট','الزواج':'বিবাহ','الأصدقاء':'বন্ধু','جماعة':'কমিউনিটি','منشور جديد':'নতুন পোস্ট','استكشف':'অন্বেষণ','القائمة':'মেনু','متصلة الآن':'এখন অনলাইনে','تعديل الملف ✏️':'প্রোফাইল সম্পাদনা ✏️','مشاركة 🔗':'শেয়ার 🔗','الباقة الذهبية':'বেসিক প্ল্যান','ترقية الآن':'আপগ্রেড','إغلاق':'বন্ধ করুন','إلغاء':'বাতিল','إرسال':'পাঠান','الكل':'সব','العمر الأقصى':'সর্বোচ্চ বয়স','تطبيق الفلاتر':'ফিল্টার প্রয়োগ করুন','مسح':'মুছুন','حفظ التغييرات وتحديث الملف':'পরিবর্তন সংরক্ষণ করুন'
        }
      };
      // Expanded English UI coverage for all primary app screens and common dynamic UI labels.
      Object.assign(AZUL_TEXT.en, {
        'استكشف المعجبين':'Discover your admirers','استكشف المعجبين ✨':'Discover your admirers ✨','استكشف المعجبين الآن':'Discover your admirers now',
        'أعجبوا بك':'People who liked you','أعجبوا بك (':'People who liked you (','زاروا ملفك':'Viewed your profile','زاروا ملفك (':'Viewed your profile (',
        'شخصاً معجبون بملفك الشخصي':'people liked your profile','شخصاً معجبون بملفك الشخصي!':'people liked your profile!',
        'انقر هنا لكشف صورهم والتطابق معهم فوراً':'Tap here to reveal their photos and match instantly','معجب بملفك':'Liked your profile','معجب بملفك الشخصي':'Liked your profile',
        'معجب بملفك':'Someone likes your profile','انقر للكشف':'Tap to reveal','تطابق فوري':'Instant match','تطابق فوري 💗':'Instant match 💗',
        'أعجبني ملفك الشخصي':'I like your profile','أعجبني ملفك الشخصي كثيراً':'I really like your profile','كل':'All','الكل':'All','متصل':'Online','متصلة':'Online','بالقرب منك':'Nearby',
        'المحادثات':'Chats','المحادثات النشطة':'Active chats','التطابقات الجديدة':'New matches','اسحب لليمين':'Swipe right','اسحب لليسار':'Swipe left',
        'سحب لليمين':'Swipe right','توسيع المقاعد':'Expand chat slots','مقعد محادثة متاح — اختر تطابقاً':'Available chat slot — choose a match',
        'اختر تطابقاً':'Choose a match','الأصدقاء':'Friends','الزواج':'Marriage','اسحب لليمين':'Swipe right','اسحب لليسار':'Swipe left',
        'جماعة':'Community','من Azul':'From Azul','منشور جديد':'New post','+ New post':'New post','استطلاعات الرأي':'Polls','استطلاع رأي':'Poll',
        'استطلاع رأي 📊':'Poll 📊','استطلاعات الرأي 📊':'Polls 📊','أعجب بـ 5 منشورات للبدء':'Like 5 posts to get started','كلما تفاعلت أكثر، أصبحت اقتراحات المجتمع أدق وأقرب لاهتماماتك.':'The more you interact, the more relevant community suggestions become.',
        'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟':'What is the ideal period for getting to know someone seriously before an official engagement?',
        'شاركونا آراءكم!':'Share your thoughts!','من شهر إلى 3 أشهر':'1 to 3 months','من 3 إلى 6 أشهر':'3 to 6 months','أكثر من 6 أشهر':'More than 6 months',
        'صوت مشارك':'votes','صوت مشاركاً':'votes','صوت مشاركاً':'votes','صوت مشارك':'votes','اسحب لليمين':'Swipe right',
        'سحب لليمين':'Swipe right','سحب لليسار':'Swipe left','سحب':'Swipe','المدينة / الدولة':'City / Country','القاهرة، مصر':'Cairo, Egypt',
        'طبيبة أطفال':'Pediatrician','أحب عملي في طب الأطفال وأؤمن أن اللطف والرحمة هما أساس كل بيت ناجح.':'I love my work in pediatrics and believe kindness and compassion are the foundation of every happy home.',
        'ملتزمة • تصلي دائماً':'Practicing • Prays regularly','محافظة • تصلي دائماً':'Conservative • Prays regularly','جامعة القاهرة':'Cairo University',
        'أحب القراءة والهدوء والتطوير المستمر':'I love reading, quiet moments, and continuous self-improvement','تصلي دائماً':'Prays regularly',
        'اسحب لليمين':'Swipe right','إرسال المجاملة الفورية':'Send an instant compliment','إرسال مجاملة فورية':'Send an instant compliment',
        'إرسال مجاملة فورية 💌':'Send an instant compliment 💌','مجاملة فورية':'Instant compliment','إعجاب':'Like','إعجاب 💜':'Like 💜',
        'إلغاء':'Cancel','إغلاق':'Close','حفظ':'Save','إرسال':'Send','نشر':'Publish','تعليق':'Comment','اكتب تعليقك هنا...':'Write your comment here...',
        'اكتب رسالتك هنا...':'Write your message here...','اكتب محتوى المنشور أولاً ✍️':'Please write your post first ✍️',
        'مبروك!':'Congratulations!','عضوية Azul VIP':'Azul VIP Membership','عضو VIP 💜':'VIP Member 💜','عضو موثّق':'Verified member',
        'الخصوصية والتحكم الكامل':'Privacy & full control','تعديل الملف الشخصي':'Edit profile','نبذة عني':'About me','الاهتمامات والهوايات':'Interests & hobbies',
        'الحالة الاجتماعية':'Marital status','التعليم':'Education','الطول':'Height','المدينة':'City','الدولة':'Country','الاسم والعمر':'Name & age',
        'التقاط الصورة وتوثيق الحساب':'Take a photo and verify your account','الإشعارات الفورية':'Push notifications','تسجيل الخروج':'Log out',
        'أهلاً بك':'Welcome','مرحباً':'Hello','السلام عليكم':'Hello','السلام عليكم 🌸':'Hello 🌸','متصل الآن':'Online now','متصلة الآن':'Online now',
        'اسحب لليمين':'Swipe right','لا توجد ملفات مطابقة حالياً في Azul':'No matching profiles are available on Azul right now',
        'لا يوجد ملف سابق للتراجع عنه':'There is no previous profile to undo','يرجى كتابة رسالة المجاملة أولاً ✍️':'Please write your compliment first ✍️',
        'نفد رصيد المجاملات الفورية':'You have run out of instant compliments','مسح الفلاتر':'Clear filters','تطبيق الفلاتر':'Apply filters',
        'فلاتر البحث المتقدمة':'Advanced search filters','متصل الآن 🟢':'Online now 🟢','بالقرب منك 📍':'Nearby 📍','الكل':'All'
      });
      // Expanded offline English UI coverage for all current screens and UI prompts.
      Object.assign(AZUL_TEXT.en, {"سجّل حسابك الآن للوصول إلى الملفات الموثّقة، المحادثات، ومجتمع جماعة.": "Create an account to access verified profiles, chats, and the community.", "أتعهد بالجدية والالتزام بضوابط الزواج الشرعي والاحترام في Azul": "I agree to use Azul seriously and respectfully and to follow its marriage guidelines.", "جميع الملفات تخضع للمراجعة والتوثيق لحماية خصوصية الأعضاء 🔒": "All profiles are reviewed and verified to protect members’ privacy 🔒", "استكشف المعجبين ✨": "Discover admirers ✨", "تفعيل Azul VIP": "Activate Azul VIP", "أعجبوا بك (19)": "People who liked you (19)", "زاروا ملفك (42)": "Profile visitors (42)", "التطابقات الجديدة (": "New matches (", "اسحب لليمين": "Swipe right", "المحادثات النشطة (": "Active chats (", "توسيع المقاعد": "Add chat slots", "تُضاف تطابقاتك إلى محادثاتك النشطة عند تبادل الرسائل بينكما. يمكنك التحدث مع 5 أشخاص في وقت واحد.": "Your matches appear in active chats when you exchange messages. You can chat with up to 5 people at once.", "محادثات الأصدقاء من جماعة": "Community friend chats", "ستظهر جميع طلبات الدردشة الواردة من مجتمع جماعة هنا.": "Incoming chat requests from the community will appear here.", "الانتقال إلى جماعة": "Go to Community", "لك ✨": "For you ✨", "استطلاعات الرأي 📊": "Polls 📊", "أعجب بـ 5 منشورات للبدء 💜": "Like 5 posts to get started 💜", "كلما تفاعلت أكثر، أصبحت اقتراحات المجتمع أدق وأقرب لاهتماماتك.": "The more you interact, the more relevant community recommendations become.", "وضع الزواج": "Marriage mode", "حساب موثّق ✓": "Verified account ✓", "مهندس برمجيات أول • الجزائر العاصمة 🇩🇿": "Senior software engineer • Algiers 🇩🇿", "احصل على إعجابات غير محدودة، تراجع فوري، وكشف المعجبين.": "Get unlimited likes, instant undo, and reveal your admirers.", "تعزيز 3 ساعات": "3-hour profile boost", "تصفح الملفات دون أن يراك إلا من أعجبت بهم": "Browse profiles privately; only people you like can see you.", "إظهار صورك فقط للتطابقات التي توافق عليها": "Show your photos only to matches you approve.", "تنبيهات الرسائل والتطابقات الجديدة": "Alerts for new messages and matches.", "تسجيل الخروج والعودة لشاشة التسجيل": "Log out and return to the sign-in screen", "أهلاً بك": "Welcome", "مرحباً": "Hello", "نور الهدى": "Noor Al Huda", "متصلة الآن": "Online now", "السلام عليكم 🌸": "Hello 🌸", "أولوياتك في الزواج 💍": "Your marriage priorities 💍", "هواياتك المفضلة ✨": "Your favorite hobbies ✨", "جارٍ التسجيل الصوتي...": "Recording audio...", "إرسال 🎤": "Send 🎤", "تطابق جديد في Azul 💜": "A new match on Azul 💜", "تهانينا! إنه تطابق": "Congratulations! It’s a match", "أنت وسارة أعجبتما ببعضكما البعض.": "You and Sara liked each other.", "ابدأ المحادثة الآن 💬": "Start chatting now 💬", "متابعة التصفح": "Continue browsing", "اكشف جميع المعجبين بك، تراجع عن التمرير، وتحدث بلا حدود.": "Reveal everyone who likes you, undo swipes, and chat without limits.", "شهر واحد": "1 month", "تجربة سريعة": "A quick trial", "3 أشهر": "3 months", "الأكثر طلباً": "Most popular", "وفّر 25% شهرياً": "Save 25% per month", "6 أشهر": "6 months", "أفضل قيمة للزواج الجاد": "Best value for serious marriage", "تفعيل 3 أشهر — 3,499.00 د.ج": "Activate 3 months — DZD 3,499.00", "إرسال مجاملة فورية 💌": "Send an instant compliment 💌", "لفت انتباهها برسالة مميزة تصلها مباشرة قبل التطابق!": "Get her attention with a special message delivered before you match!", "أعجبني طموحك 🌸": "I admire your ambition 🌸", "تعارف جاد 💍": "Serious introduction 💍", "إرسال المجاملة الفورية ✈️": "Send instant compliment ✈️", "20 - 35 سنة": "20–35 years", "جميع المدن والدول العربية": "All Arab cities and countries", "الالتزام الديني": "Religious commitment", "محافظة": "Conservative", "ملتزمة": "Practising", "الحسابات الموثّقة بالهوية فقط ☑": "Identity-verified accounts only ☑", "تصفّح الملفات الشخصية وكن مرئياً في أي مدينة تختارها لمدة 24 ساعة:": "Browse profiles and be visible in any city you choose for 24 hours:", "الجزائر 🇩🇿": "Algeria 🇩🇿", "السعودية 🇸🇦": "Saudi Arabia 🇸🇦", "الإمارات 🇦🇪": "United Arab Emirates 🇦🇪", "مصر 🇪🇬": "Egypt 🇪🇬", "الجزائر العاصمة 🇩🇿": "Algiers 🇩🇿", "الرياض 🇸🇦": "Riyadh 🇸🇦", "دبي 🇦🇪": "Dubai 🇦🇪", "القاهرة 🇪🇬": "Cairo 🇪🇬", "الدار البيضاء 🇲🇦": "Casablanca 🇲🇦", "باريس 🇫🇷": "Paris 🇫🇷", "منشور جديد في جماعة 💜": "New community post 💜", "نقاش الزواج": "Marriage discussion", "نصائح وتجارب": "Tips and experiences", "استطلاع رأي 📊": "Poll 📊", "+ إضافة خيارات تصويت (استطلاع رأي)": " + Add poll options", "نشر في مجتمع جماعة": "Publish to the community", "الصورة الشخصية الرئيسية": "Main profile photo", "اختر صورة واضحة من جهازك وسيتم حفظها تلقائياً": "Choose a clear photo from your device. It will be saved automatically.", "رفع صورة جديدة": "Upload a new photo", "الاسم والعمر": "Name and age", "المهنة والمدينة": "Occupation and city", "نبذة تعريفية للزواج": "Marriage introduction", "حفظ التغييرات وتحديث الملف": "Save changes and update profile", "توثيق الهوية بالصورة الحية": "Verify identity with a live photo", "التقط صورة سيلفي سريعة لمطابقتها مع صور ملفك الشخصي والحصول على شارة التوثيق الرسمية في Azul.": "Take a quick selfie to match against your profile photos and receive the official Azul verification badge.", "ضع وجهك داخل الإطار واضغط على زر التحقق الفوري": "Place your face inside the frame and tap the instant verification button.", "التقاط الصورة وتوثيق الحساب ✓": "Take photo and verify account ✓", "مكالمة صوتية مشفرة 🛡️": "Encrypted voice call 🛡️", "جارٍ الاتصال... 00:00": "Connecting... 00:00", "خيارات الأمان والمحادثة": "Safety and chat options", "دعوة ولي الأمر / وسيط الزواج للمحادثة": "Invite a guardian / marriage mediator to the chat", "إلغاء التطابق وحذف المحادثة ✕": "Unmatch and delete chat ✕", "مثال: عماد": "Example: Imad", "أدخل بريدك أو رقم هاتفك": "Enter your email or phone number", "السفر حول العالم": "Travel around the world", "تعزيز الظهور": "Boost visibility", "فلاتر البحث": "Search filters", "تراجع": "Undo", "تخطي": "Skip", "إغلاق": "Close", "إلغاء": "Cancel", "إرسال": "Send", "حفظ": "Save", "نشر": "Publish", "تعليق": "Comment", "اكتب تعليقك هنا...": "Write your comment here...", "اكتب رسالتك هنا...": "Write your message here...", "اكتب محتوى المنشور أولاً ✍️": "Write your post first ✍️", "الاسم الكامل": "Full name", "العمر": "Age", "الجنس": "Gender", "ذكر 👨🏻": "Male 👨🏻", "أنثى 🧕🏻": "Female 🧕🏻", "المدينة / الدولة": "City / Country", "البريد الإلكتروني أو رقم الهاتف": "Email or phone number", "كلمة المرور": "Password", "العمر الأقصى": "Maximum age", "المدينة أو الدولة": "City or country", "تطبيق الفلاتر": "Apply filters", "مسح": "Clear", "الكل": "All", "متصل الآن 🟢": "Online now 🟢", "بالقرب منك 📍": "Nearby 📍", "المحادثات": "Chats", "الزواج": "Marriage", "الأصدقاء": "Friends", "جماعة": "Community", "من Azul": "From Azul", "منشور جديد": "New post", "استكشف": "Explore", "القائمة": "Menu", "تعديل الملف ✏️": "Edit profile ✏️", "مشاركة 🔗": "Share 🔗", "الباقة الذهبية": "Basic plan", "ترقية الآن": "Upgrade now", "إعجاب بك": "Likes", "مجاملات (+3)": "Compliments (+3)", "الخصوصية والتحكم الكامل": "Privacy and full control", "التصفح الخفي (Private Mode)": "Private browsing (Private Mode)", "تعتيم الصور الشخصية": "Blur profile photos", "الإشعارات الفورية": "Push notifications", "منصة الزواج الجاد والتواصل الراقي 🛡️": "A platform for serious marriage and meaningful connections 🛡️", "": "Welcome to Azul", "": "Create a new account", "تسجيل الدخول": "Log in", "إتمام التسجيل والدخول للتطبيق 💜": "Complete registration and enter the app 💜", "تسجيل الدخول 🔓": "Log in 🔓", "🌐 لغة التطبيق": "🌐 App language", "اللغة": "Language"});
      // Regional English and Arabic remain distinct selections but share their base wording.
      // Profile-field translations: translate member-provided descriptive fields, never member names.
      Object.assign(AZUL_TEXT.en, {
        'دكتورة صيدلانية':'Pharmacist',
        'الجزائر العاصمة':'Algiers',
        'جامعة الجزائر 1':'University of Algiers 1',
        'محافظة • تصلي دائماً':'Conservative • Prays regularly',
        'إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'I am a calm and ambitious person who loves specialty coffee, literature, history, and travelling to discover new cultures. I am looking for an honest, kind life partner who values communication and family affection.',
        'على بعد 3 كم':'3 km away',
        'لم يسبق لها الزواج':'Never married',
        'تبحث عن الزواج خلال سنة':'Looking to get married within a year',
        'الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Honesty, kindness, and responsibility, with a cheerful spirit that makes life brighter.',
        'أهم صفة أبحث عنها في شريك حياتي...':'The most important quality I seek in a life partner...',
        'عطلة نهاية الأسبوع المثالية بالنسبة لي...':'My ideal weekend...',
        'جلسة عائلية دافئة أو نزهة هادئة على شاطئ البحر وقت الغروب.':'A warm family gathering or a peaceful walk by the sea at sunset.',
        'إنسانة هادئة وطموحة':'A calm and ambitious person',
        'القهوة المختصة':'Specialty coffee',
        'القراءة':'Reading',
        'السفر':'Travel',
        'الفن':'Art',
        'الطبيعة':'Nature'
      });
      // Multilingual profile fields: translate profile descriptions in all supported languages,
      // while preserving the member's display name (rendered separately by the profile template).
      const AZUL_PROFILE_TRANSLATIONS = {
        fr: {'دكتورة صيدلانية':'Pharmacienne','الجزائر العاصمة':'Alger','جامعة الجزائر 1':'Université d’Alger 1','محافظة • تصلي دائماً':'Conservatrice • Prie régulièrement','على بعد 3 كم':'À 3 km','لم يسبق لها الزواج':'Célibataire, jamais mariée','تبحث عن الزواج خلال سنة':'Souhaite se marier dans l’année','القهوة المختصة':'Café de spécialité','القراءة':'Lecture','السفر':'Voyage','الفن':'Art','الطبيعة':'Nature','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Je suis une personne calme et ambitieuse. J’aime le café de spécialité, la littérature, l’histoire et les voyages. Je cherche un partenaire honnête et bienveillant qui valorise le dialogue et la famille.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'L’honnêteté, la gentillesse et le sens des responsabilités, avec un esprit joyeux.'},
        de: {'دكتورة صيدلانية':'Apothekerin','الجزائر العاصمة':'Algier','جامعة الجزائر 1':'Universität Algier 1','محافظة • تصلي دائماً':'Konservativ • Betet regelmäßig','على بعد 3 كم':'3 km entfernt','لم يسبق لها الزواج':'Noch nie verheiratet','تبحث عن الزواج خلال سنة':'Möchte innerhalb eines Jahres heiraten','القهوة المختصة':'Spezialitätenkaffee','القراءة':'Lesen','السفر':'Reisen','الفن':'Kunst','الطبيعة':'Natur','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Ich bin ruhig und ehrgeizig. Ich liebe Spezialitätenkaffee, Literatur, Geschichte und Reisen. Ich suche einen ehrlichen, freundlichen Lebenspartner, der Gespräche und Familie schätzt.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Ehrlichkeit, Freundlichkeit und Verantwortungsbewusstsein mit einer fröhlichen Art.'},
        es: {'دكتورة صيدلانية':'Farmacéutica','الجزائر العاصمة':'Argel','جامعة الجزائر 1':'Universidad de Argel 1','محافظة • تصلي دائماً':'Conservadora • Reza habitualmente','على بعد 3 كم':'A 3 km','لم يسبق لها الزواج':'Nunca se ha casado','تبحث عن الزواج خلال سنة':'Busca casarse en el próximo año','القهوة المختصة':'Café de especialidad','القراءة':'Lectura','السفر':'Viajar','الفن':'Arte','الطبيعة':'Naturaleza','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Soy una persona tranquila y ambiciosa. Me encantan el café de especialidad, la literatura, la historia y viajar. Busco una pareja sincera y amable que valore el diálogo y la familia.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'La sinceridad, la amabilidad y la responsabilidad, con un espíritu alegre.'},
        tr: {'دكتورة صيدلانية':'Eczacı','الجزائر العاصمة':'Cezayir','جامعة الجزائر 1':'Cezayir 1 Üniversitesi','محافظة • تصلي دائماً':'Muhafazakâr • Düzenli namaz kılar','على بعد 3 كم':'3 km uzakta','لم يسبق لها الزواج':'Daha önce evlenmemiş','تبحث عن الزواج خلال سنة':'Bir yıl içinde evlenmek istiyor','القهوة المختصة':'Nitelikli kahve','القراءة':'Okumak','السفر':'Seyahat','الفن':'Sanat','الطبيعة':'Doğa','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Sakin ve hırslı biriyim. Nitelikli kahveyi, edebiyatı, tarihi ve yeni kültürler keşfetmek için seyahat etmeyi severim. İletişime ve aile sevgisine değer veren dürüst, nazik bir hayat arkadaşı arıyorum.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Dürüstlük, nezaket ve sorumluluk; ayrıca neşeli bir ruh.'},
        ru: {'دكتورة صيدلانية':'Фармацевт','الجزائر العاصمة':'Алжир','جامعة الجزائر 1':'Алжирский университет 1','محافظة • تصلي دائماً':'Консервативная • Регулярно молится','على بعد 3 كم':'В 3 км','لم يسبق لها الزواج':'Никогда не была замужем','تبحث عن الزواج خلال سنة':'Планирует выйти замуж в течение года','القهوة المختصة':'Спешелти-кофе','القراءة':'Чтение','السفر':'Путешествия','الفن':'Искусство','الطبيعة':'Природа','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Я спокойная и целеустремлённая. Люблю спешелти-кофе, литературу, историю и путешествия. Ищу честного и доброго спутника жизни, который ценит общение и семейную теплоту.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Честность, доброта и ответственность в сочетании с жизнерадостностью.'},
        ms: {'دكتورة صيدلانية':'Ahli farmasi','الجزائر العاصمة':'Algiers','جامعة الجزائر 1':'Universiti Algiers 1','محافظة • تصلي دائماً':'Konservatif • Solat secara tetap','على بعد 3 كم':'3 km jauhnya','لم يسبق لها الزواج':'Belum pernah berkahwin','تبحث عن الزواج خلال سنة':'Berhasrat berkahwin dalam masa setahun','القهوة المختصة':'Kopi istimewa','القراءة':'Membaca','السفر':'Mengembara','الفن':'Seni','الطبيعة':'Alam semula jadi','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Saya seorang yang tenang dan bercita-cita tinggi. Saya suka kopi istimewa, sastera, sejarah dan mengembara. Saya mencari pasangan yang jujur dan baik serta menghargai komunikasi dan kasih sayang keluarga.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Kejujuran, kebaikan dan tanggungjawab dengan semangat yang ceria.'},
        id: {'دكتورة صيدلانية':'Apoteker','الجزائر العاصمة':'Aljir','جامعة الجزائر 1':'Universitas Aljir 1','محافظة • تصلي دائماً':'Konservatif • Rutin salat','على بعد 3 كم':'3 km jauhnya','لم يسبق لها الزواج':'Belum pernah menikah','تبحث عن الزواج خلال سنة':'Ingin menikah dalam satu tahun','القهوة المختصة':'Kopi spesialti','القراءة':'Membaca','السفر':'Bepergian','الفن':'Seni','الطبيعة':'Alam','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Saya pribadi yang tenang dan ambisius. Saya menyukai kopi spesialti, sastra, sejarah, dan bepergian. Saya mencari pasangan hidup yang jujur dan baik serta menghargai komunikasi dan kasih sayang keluarga.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Kejujuran, kebaikan, dan tanggung jawab dengan jiwa yang ceria.'},
        it: {'دكتورة صيدلانية':'Farmacista','الجزائر العاصمة':'Algeri','جامعة الجزائر 1':'Università di Algeri 1','محافظة • تصلي دائماً':'Conservatrice • Prega regolarmente','على بعد 3 كم':'A 3 km','لم يسبق لها الزواج':'Mai stata sposata','تبحث عن الزواج خلال سنة':'Vorrebbe sposarsi entro un anno','القهوة المختصة':'Caffè specialty','القراءة':'Lettura','السفر':'Viaggi','الفن':'Arte','الطبيعة':'Natura','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Sono una persona tranquilla e ambiziosa. Amo il caffè specialty, la letteratura, la storia e i viaggi. Cerco un partner sincero e gentile che apprezzi il dialogo e l’affetto familiare.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Onestà, gentilezza e responsabilità, con uno spirito allegro.'},
        nl: {'دكتورة صيدلانية':'Apotheker','الجزائر العاصمة':'Algiers','جامعة الجزائر 1':'Universiteit van Algiers 1','محافظة • تصلي دائماً':'Conservatief • Bidt regelmatig','على بعد 3 كم':'3 km verderop','لم يسبق لها الزواج':'Nooit getrouwd','تبحث عن الزواج خلال سنة':'Wil binnen een jaar trouwen','القهوة المختصة':'Specialtykoffie','القراءة':'Lezen','السفر':'Reizen','الفن':'Kunst','الطبيعة':'Natuur','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'Ik ben rustig en ambitieus. Ik houd van specialtykoffie, literatuur, geschiedenis en reizen. Ik zoek een eerlijke, vriendelijke partner die communicatie en familiebanden waardeert.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'Eerlijkheid, vriendelijkheid en verantwoordelijkheid, met een vrolijke geest.'},
        ur: {'دكتورة صيدلانية':'فارماسسٹ','الجزائر العاصمة':'الجزائر شہر','جامعة الجزائر 1':'جامعہ الجزائر 1','محافظة • تصلي دائماً':'قدامت پسند • باقاعدگی سے نماز پڑھتی ہیں','على بعد 3 كم':'3 کلومیٹر دور','لم يسبق لها الزواج':'پہلے کبھی شادی نہیں ہوئی','تبحث عن الزواج خلال سنة':'ایک سال کے اندر شادی کی خواہش','القهوة المختصة':'خصوصی کافی','القراءة':'مطالعہ','السفر':'سفر','الفن':'فن','الطبيعة':'قدرت','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'میں ایک پُرسکون اور پُرعزم شخصیت ہوں۔ مجھے خاص کافی، ادب، تاریخ اور نئی ثقافتیں دریافت کرنے کے لیے سفر پسند ہے۔ میں ایک سچے اور خوش اخلاق شریکِ حیات کی تلاش میں ہوں جو گفتگو اور خاندانی محبت کو اہمیت دے۔','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'سچائی، نرمی اور ذمہ داری کے ساتھ خوش مزاج طبیعت۔'},
        fa: {'دكتورة صيدلانية':'داروساز','الجزائر العاصمة':'الجزیره','جامعة الجزائر 1':'دانشگاه الجزیره ۱','محافظة • تصلي دائماً':'پایبند به سنت • مرتب نماز می‌خواند','على بعد 3 كم':'۳ کیلومتر فاصله','لم يسبق لها الزواج':'هرگز ازدواج نکرده است','تبحث عن الزواج خلال سنة':'قصد ازدواج در یک سال آینده دارد','القهوة المختصة':'قهوه تخصصی','القراءة':'مطالعه','السفر':'سفر','الفن':'هنر','الطبيعة':'طبیعت','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'من فردی آرام و بلندپرواز هستم. قهوه تخصصی، ادبیات، تاریخ و سفر برای کشف فرهنگ‌های تازه را دوست دارم. به دنبال همراهی صادق و خوش‌اخلاق هستم که برای گفتگو و محبت خانوادگی ارزش قائل باشد.','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'صداقت، مهربانی و مسئولیت‌پذیری همراه با روحیه‌ای شاد.'},
        hi: {'دكتورة صيدلانية':'फार्मासिस्ट','الجزائر العاصمة':'अल्जीयर्स','جامعة الجزائر 1':'अल्जीयर्स विश्वविद्यालय 1','محافظة • تصلي دائماً':'परंपरावादी • नियमित प्रार्थना करती हैं','على بعد 3 كم':'3 किमी दूर','لم يسبق لها الزواج':'पहले कभी शादी नहीं हुई','تبحث عن الزواج خلال سنة':'एक वर्ष के भीतर विवाह करना चाहती हैं','القهوة المختصة':'स्पेशल्टी कॉफी','القراءة':'पढ़ना','السفر':'यात्रा','الفن':'कला','الطبيعة':'प्रकृति','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'मैं शांत और महत्वाकांक्षी स्वभाव की हूँ। मुझे स्पेशल्टी कॉफी, साहित्य, इतिहास और नई संस्कृतियों की खोज के लिए यात्रा करना पसंद है। मैं एक ईमानदार और नेक जीवनसाथी चाहती हूँ जो संवाद और पारिवारिक स्नेह को महत्व दे।','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'ईमानदारी, दयालुता और जिम्मेदारी के साथ खुशमिजाज स्वभाव।'},
        bn: {'دكتورة صيدلانية':'ফার্মাসিস্ট','الجزائر العاصمة':'আলজিয়ার্স','جامعة الجزائر 1':'আলজিয়ার্স বিশ্ববিদ্যালয় ১','محافظة • تصلي دائماً':'রক্ষণশীল • নিয়মিত নামাজ পড়েন','على بعد 3 كم':'৩ কিমি দূরে','لم يسبق لها الزواج':'আগে কখনও বিয়ে করেননি','تبحث عن الزواج خلال سنة':'এক বছরের মধ্যে বিয়ে করতে চান','القهوة المختصة':'স্পেশালটি কফি','القراءة':'পড়া','السفر':'ভ্রমণ','الفن':'শিল্প','الطبيعة':'প্রকৃতি','إنسانة هادئة وطموحة، أعشق القهوة المختصة، القراءة في الأدب والتاريخ، والسفر لاكتشاف ثقافات جديدة. أبحث عن شريك حياة صادق، خلوق، يقدّر الحوار والمودة الأسرية.':'আমি শান্ত ও উচ্চাকাঙ্ক্ষী একজন মানুষ। স্পেশালটি কফি, সাহিত্য, ইতিহাস এবং নতুন সংস্কৃতি আবিষ্কারের জন্য ভ্রমণ করতে ভালোবাসি। এমন একজন সৎ ও সদয় জীবনসঙ্গী খুঁজি, যিনি কথোপকথন ও পারিবারিক ভালোবাসাকে মূল্য দেন।','الصدق، اللطف، وتحمل المسؤولية مع روح مرحة تجعل الحياة أجمل.':'সততা, দয়া ও দায়িত্ববোধের সঙ্গে হাসিখুশি মনোভাব।'}
      };
      // Offline translations for the built-in community feed and common profile values.
      // Free-form member text is translated only when an exact local phrase exists.
      const AZUL_LOCAL_CONTENT = {
        en: {
          'استطلاع رأي':'Poll','نقاش الزواج':'Marriage discussion','منذ ساعتين':'2 hours ago','منذ 5 ساعات':'5 hours ago',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'What is the ideal period for getting to know someone seriously before a formal engagement? 💍 Share your thoughts!',
          'من شهر إلى 3 أشهر':'1 to 3 months','من 3 إلى 6 أشهر':'3 to 6 months','أكثر من 6 أشهر':'More than 6 months',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Three months is enough if both people are clear and serious.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'The best advice for serious dating: be clear from the start about priorities, work, and living arrangements. It saves a lot of time ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Absolutely true. Honesty is the foundation of a successful relationship.',
          'صوت مشارك':'votes','إعجاب':'likes','تعليقات':'comments','تعليق':'Comment','اكتب تعليقك هنا...':'Write your comment here...'
        },
        fr: {
          'استطلاع رأي':'Sondage','نقاش الزواج':'Discussion sur le mariage','منذ ساعتين':'Il y a 2 heures','منذ 5 ساعات':'Il y a 5 heures',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Quelle est la durée idéale pour apprendre à se connaître sérieusement avant des fiançailles officielles ? 💍 Donnez votre avis !',
          'من شهر إلى 3 أشهر':'De 1 à 3 mois','من 3 إلى 6 أشهر':'De 3 à 6 mois','أكثر من 6 أشهر':'Plus de 6 mois',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Trois mois suffisent si les deux personnes sont claires et sérieuses.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Le meilleur conseil : être clair dès le début sur les priorités, le travail et le logement fait gagner beaucoup de temps ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Tout à fait. L’honnêteté est la base d’une relation réussie.',
          'صوت مشارك':'votes','إعجاب':'J’aime','تعليقات':'commentaires','تعليق':'Commenter','اكتب تعليقك هنا...':'Écrivez votre commentaire...'
        },
        de: {
          'استطلاع رأي':'Umfrage','نقاش الزواج':'Ehe-Diskussion','منذ ساعتين':'vor 2 Stunden','منذ 5 ساعات':'vor 5 Stunden',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Wie lange sollte man sich ernsthaft kennenlernen, bevor man sich offiziell verlobt? 💍 Teile deine Meinung!',
          'من شهر إلى 3 أشهر':'1 bis 3 Monate','من 3 إلى 6 أشهر':'3 bis 6 Monate','أكثر من 6 أشهر':'Mehr als 6 Monate',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Drei Monate reichen aus, wenn beide offen und ernsthaft sind.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Der wichtigste Tipp: Von Anfang an Klarheit über Prioritäten, Arbeit und Wohnort schaffen ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Absolut richtig. Ehrlichkeit ist die Grundlage einer guten Beziehung.',
          'صوت مشارك':'Stimmen','إعجاب':'Gefällt mir','تعليقات':'Kommentare','تعليق':'Kommentieren','اكتب تعليقك هنا...':'Kommentar schreiben...'
        },
        es: {
          'استطلاع رأي':'Encuesta','نقاش الزواج':'Debate sobre el matrimonio','منذ ساعتين':'Hace 2 horas','منذ 5 ساعات':'Hace 5 horas',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'¿Cuál es el tiempo ideal para conocerse seriamente antes de comprometerse oficialmente? 💍 ¡Comparte tu opinión!',
          'من شهر إلى 3 أشهر':'De 1 a 3 meses','من 3 إلى 6 أشهر':'De 3 a 6 meses','أكثر من 6 أشهر':'Más de 6 meses',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Tres meses son suficientes si ambas personas son claras y serias.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'El mejor consejo: hablar claramente desde el principio sobre prioridades, trabajo y vivienda ahorra mucho tiempo ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Totalmente cierto. La sinceridad es la base de una buena relación.',
          'صوت مشارك':'votos','إعجاب':'Me gusta','تعليقات':'comentarios','تعليق':'Comentar','اكتب تعليقك هنا...':'Escribe tu comentario...'
        },
        tr: {
          'استطلاع رأي':'Anket','نقاش الزواج':'Evlilik tartışması','منذ ساعتين':'2 saat önce','منذ 5 ساعات':'5 saat önce',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Resmî nişandan önce ciddi şekilde tanışmak için ideal süre nedir? 💍 Fikirlerinizi paylaşın!',
          'من شهر إلى 3 أشهر':'1–3 ay','من 3 إلى 6 أشهر':'3–6 ay','أكثر من 6 أشهر':'6 aydan fazla',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Her iki taraf da açık ve ciddiyse üç ay yeterlidir.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'En önemli tavsiye: Öncelikler, iş ve yaşam düzeni hakkında baştan açık olmak zaman kazandırır ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Kesinlikle doğru. Dürüstlük, başarılı bir ilişkinin temelidir.',
          'صوت مشارك':'oy','إعجاب':'Beğeni','تعليقات':'yorum','تعليق':'Yorum yap','اكتب تعليقك هنا...':'Yorumunuzu yazın...'
        },
        ru: {
          'استطلاع رأي':'Опрос','نقاش الزواج':'Обсуждение брака','منذ ساعتين':'2 часа назад','منذ 5 ساعات':'5 часов назад',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Сколько времени идеально узнавать друг друга до официальной помолвки? 💍 Поделитесь мнением!',
          'من شهر إلى 3 أشهر':'От 1 до 3 месяцев','من 3 إلى 6 أشهر':'От 3 до 6 месяцев','أكثر من 6 أشهر':'Более 6 месяцев',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Трёх месяцев достаточно, если оба настроены серьёзно и открыты.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Главный совет: с самого начала обсудите приоритеты, работу и место жительства ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Полностью согласен. Честность — основа крепких отношений.',
          'صوت مشارك':'голосов','إعجاب':'Нравится','تعليقات':'комментариев','تعليق':'Комментировать','اكتب تعليقك هنا...':'Напишите комментарий...'
        },
        ms: {
          'استطلاع رأي':'Tinjauan pendapat','نقاش الزواج':'Perbincangan perkahwinan','منذ ساعتين':'2 jam lalu','منذ 5 ساعات':'5 jam lalu',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Berapa tempoh ideal untuk berkenalan secara serius sebelum bertunang secara rasmi? 💍 Kongsikan pendapat anda!',
          'من شهر إلى 3 أشهر':'1 hingga 3 bulan','من 3 إلى 6 أشهر':'3 hingga 6 bulan','أكثر من 6 أشهر':'Lebih 6 bulan',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Tiga bulan sudah memadai jika kedua-duanya jelas dan serius.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Nasihat utama: berterus terang sejak awal tentang keutamaan, kerja dan tempat tinggal ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Betul. Kejujuran ialah asas hubungan yang berjaya.',
          'صوت مشارك':'undi','إعجاب':'Suka','تعليقات':'komen','تعليق':'Komen','اكتب تعليقك هنا...':'Tulis komen anda...'
        },
        id: {
          'استطلاع رأي':'Jajak pendapat','نقاش الزواج':'Diskusi pernikahan','منذ ساعتين':'2 jam lalu','منذ 5 ساعات':'5 jam lalu',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Berapa lama waktu ideal untuk saling mengenal dengan serius sebelum bertunangan secara resmi? 💍 Bagikan pendapat Anda!',
          'من شهر إلى 3 أشهر':'1 sampai 3 bulan','من 3 إلى 6 أشهر':'3 sampai 6 bulan','أكثر من 6 أشهر':'Lebih dari 6 bulan',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Tiga bulan cukup jika kedua pihak terbuka dan serius.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Saran utama: jelaskan prioritas, pekerjaan, dan tempat tinggal sejak awal agar menghemat waktu ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Benar sekali. Kejujuran adalah dasar hubungan yang baik.',
          'صوت مشارك':'suara','إعجاب':'Suka','تعليقات':'komentar','تعليق':'Komentar','اكتب تعليقك هنا...':'Tulis komentar...'
        },
        it: {
          'استطلاع رأي':'Sondaggio','نقاش الزواج':'Discussione sul matrimonio','منذ ساعتين':'2 ore fa','منذ 5 ساعات':'5 ore fa',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Qual è il periodo ideale per conoscersi seriamente prima del fidanzamento ufficiale? 💍 Dicci la tua!',
          'من شهر إلى 3 أشهر':'Da 1 a 3 mesi','من 3 إلى 6 أشهر':'Da 3 a 6 mesi','أكثر من 6 أشهر':'Più di 6 mesi',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Tre mesi sono sufficienti se entrambi sono chiari e seri.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'Il consiglio migliore: chiarire fin dall’inizio priorità, lavoro e abitazione fa risparmiare tempo ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Verissimo. La sincerità è la base di una relazione riuscita.',
          'صوت مشارك':'voti','إعجاب':'Mi piace','تعليقات':'commenti','تعليق':'Commenta','اكتب تعليقك هنا...':'Scrivi un commento...'
        },
        nl: {
          'استطلاع رأي':'Peiling','نقاش الزواج':'Gesprek over het huwelijk','منذ ساعتين':'2 uur geleden','منذ 5 ساعات':'5 uur geleden',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'Wat is de ideale periode om elkaar serieus te leren kennen vóór een officiële verloving? 💍 Deel je mening!',
          'من شهر إلى 3 أشهر':'1 tot 3 maanden','من 3 إلى 6 أشهر':'3 tot 6 maanden','أكثر من 6 أشهر':'Meer dan 6 maanden',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'Drie maanden is voldoende als beide personen duidelijk en serieus zijn.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'De beste tip: wees vanaf het begin duidelijk over prioriteiten, werk en wonen ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'Helemaal waar. Eerlijkheid is de basis van een goede relatie.',
          'صوت مشارك':'stemmen','إعجاب':'Vind ik leuk','تعليقات':'reacties','تعليق':'Reageren','اكتب تعليقك هنا...':'Schrijf je reactie...'
        },
        ur: {
          'استطلاع رأي':'رائے شماری','نقاش الزواج':'شادی پر گفتگو','منذ ساعتين':'2 گھنٹے پہلے','منذ 5 ساعات':'5 گھنٹے پہلے',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'باضابطہ منگنی سے پہلے سنجیدگی سے ایک دوسرے کو جاننے کا بہترین دورانیہ کیا ہے؟ 💍 اپنی رائے دیں!',
          'من شهر إلى 3 أشهر':'1 سے 3 ماہ','من 3 إلى 6 أشهر':'3 سے 6 ماہ','أكثر من 6 أشهر':'6 ماہ سے زیادہ',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'اگر دونوں واضح اور سنجیدہ ہوں تو تین ماہ کافی ہیں۔',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'اہم مشورہ: ترجیحات، کام اور رہائش کے بارے میں ابتدا ہی سے واضح رہیں ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'بالکل درست، سچائی کامیاب رشتے کی بنیاد ہے۔',
          'صوت مشارك':'ووٹ','إعجاب':'پسند','تعليقات':'تبصرے','تعليق':'تبصرہ','اكتب تعليقك هنا...':'اپنا تبصرہ لکھیں...'
        },
        fa: {
          'استطلاع رأي':'نظرسنجی','نقاش الزواج':'گفت‌وگو درباره ازدواج','منذ ساعتين':'۲ ساعت پیش','منذ 5 ساعات':'۵ ساعت پیش',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'مدت مناسب برای آشنایی جدی پیش از نامزدی رسمی چقدر است؟ 💍 نظر خود را بنویسید!',
          'من شهر إلى 3 أشهر':'۱ تا ۳ ماه','من 3 إلى 6 أشهر':'۳ تا ۶ ماه','أكثر من 6 أشهر':'بیش از ۶ ماه',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'اگر هر دو طرف شفاف و جدی باشند، سه ماه کافی است.',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'بهترین توصیه: از ابتدا درباره اولویت‌ها، کار و محل زندگی شفاف باشید ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'کاملاً درست است؛ صداقت پایه یک رابطه موفق است.',
          'صوت مشارك':'رأی','إعجاب':'پسند','تعليقات':'نظر','تعليق':'نظر دادن','اكتب تعليقك هنا...':'نظر خود را بنویسید...'
        },
        hi: {
          'استطلاع رأي':'जनमत सर्वेक्षण','نقاش الزواج':'विवाह पर चर्चा','منذ ساعتين':'2 घंटे पहले','منذ 5 ساعات':'5 घंटे पहले',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'औपचारिक सगाई से पहले एक-दूसरे को गंभीरता से जानने का सही समय कितना होना चाहिए? 💍 अपनी राय दें!',
          'من شهر إلى 3 أشهر':'1 से 3 महीने','من 3 إلى 6 أشهر':'3 से 6 महीने','أكثر من 6 أشهر':'6 महीने से अधिक',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'यदि दोनों स्पष्ट और गंभीर हैं, तो तीन महीने पर्याप्त हैं।',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'सबसे अच्छी सलाह: प्राथमिकताओं, काम और रहने की व्यवस्था पर शुरुआत से स्पष्ट रहें ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'बिल्कुल सही। ईमानदारी अच्छे रिश्ते की नींव है।',
          'صوت مشارك':'वोट','إعجاب':'पसंद','تعليقات':'टिप्पणियाँ','تعليق':'टिप्पणी','اكتب تعليقك هنا...':'अपनी टिप्पणी लिखें...'
        },
        bn: {
          'استطلاع رأي':'মতামত জরিপ','نقاش الزواج':'বিয়ে নিয়ে আলোচনা','منذ ساعتين':'২ ঘণ্টা আগে','منذ 5 ساعات':'৫ ঘণ্টা আগে',
          'ما هي المدة المثالية للتعارف الجاد قبل التقدم للخطوبة الرسمية؟ 💍 شاركونا آراءكم!':'আনুষ্ঠানিক বাগদানের আগে একে অপরকে ভালোভাবে জানার আদর্শ সময় কত? 💍 আপনার মতামত জানান!',
          'من شهر إلى 3 أشهر':'১ থেকে ৩ মাস','من 3 إلى 6 أشهر':'৩ থেকে ৬ মাস','أكثر من 6 أشهر':'৬ মাসের বেশি',
          '3 أشهر كافية جداً إذا كان هناك وضوح وجدية من الطرفين.':'দুই পক্ষ স্পষ্ট ও আন্তরিক হলে তিন মাস যথেষ্ট।',
          'أهم نصيحة للتعارف الجاد: الوضوح منذ البداية حول الأولويات والعمل والسكن يوفر الكثير من الوقت ❤️✨':'সেরা পরামর্শ: শুরু থেকেই অগ্রাধিকার, কাজ ও বাসস্থান নিয়ে স্পষ্ট থাকুন ❤️✨',
          'كلام سليم 100%، الصراحة أساس التوفيق.':'একদম ঠিক। সততাই সফল সম্পর্কের ভিত্তি।',
          'صوت مشارك':'ভোট','إعجاب':'লাইক','تعليقات':'মন্তব্য','تعليق':'মন্তব্য করুন','اكتب تعليقك هنا...':'আপনার মন্তব্য লিখুন...'
        }
      };
      Object.entries(AZUL_LOCAL_CONTENT).forEach(([lang, dict]) => Object.assign(AZUL_TEXT[lang] || (AZUL_TEXT[lang] = {}), dict));

      // Common profile fields used by live and demo profiles (offline coverage).
      const AZUL_COMMON_PROFILE_FIELDS = {
        en: {'مهندسة معمارية':'Architect','محجبة':'Wears hijab','جامعة الملك سعود':'King Saud University','الرياض، السعودية':'Riyadh, Saudi Arabia'},
        fr: {'مهندسة معمارية':'Architecte','محجبة':'Porte le hijab','جامعة الملك سعود':'Université du roi Saoud','الرياض، السعودية':'Riyad, Arabie saoudite'},
        de: {'مهندسة معمارية':'Architektin','محجبة':'Trägt Hijab','جامعة الملك سعود':'König-Saud-Universität','الرياض، السعودية':'Riad, Saudi-Arabien'},
        es: {'مهندسة معمارية':'Arquitecta','محجبة':'Usa hiyab','جامعة الملك سعود':'Universidad Rey Saud','الرياض، السعودية':'Riad, Arabia Saudí'},
        tr: {'مهندسة معمارية':'Mimar','محجبة':'Başörtülü','جامعة الملك سعود':'Kral Suud Üniversitesi','الرياض، السعودية':'Riyad, Suudi Arabistan'},
        ms: {'مهندسة معمارية':'Arkitek','محجبة':'Memakai hijab','جامعة الملك سعود':'Universiti Raja Saud','الرياض، السعودية':'Riyadh, Arab Saudi'},
        id: {'مهندسة معمارية':'Arsitek','محجبة':'Mengenakan hijab','جامعة الملك سعود':'Universitas Raja Saud','الرياض، السعودية':'Riyadh, Arab Saudi'},
        it: {'مهندسة معمارية':'Architetta','محجبة':'Indossa l’hijab','جامعة الملك سعود':'Università Re Saud','الرياض، السعودية':'Riad, Arabia Saudita'},
        nl: {'مهندسة معمارية':'Architect','محجبة':'Draagt een hijab','جامعة الملك سعود':'Koning Saud-universiteit','الرياض، السعودية':'Riyad, Saoedi-Arabië'},
        ru: {'مهندسة معمارية':'Архитектор','محجبة':'Носит хиджаб','جامعة الملك سعود':'Университет имени короля Сауда','الرياض، السعودية':'Эр-Рияд, Саудовская Аравия'},
        ur: {'مهندسة معمارية':'معمار','محجبة':'حجاب پہنتی ہیں','جامعة الملك سعود':'کنگ سعود یونیورسٹی','الرياض، السعودية':'ریاض، سعودی عرب'},
        fa: {'مهندسة معمارية':'معمار','محجبة':'با حجاب','جامعة الملك سعود':'دانشگاه ملک سعود','الرياض، السعودية':'ریاض، عربستان سعودی'},
        hi: {'مهندسة معمارية':'वास्तुकार','محجبة':'हिजाब पहनती हैं','جامعة الملك سعود':'किंग सऊद विश्वविद्यालय','الرياض، السعودية':'रियाद, सऊदी अरब'},
        bn: {'مهندسة معمارية':'স্থপতি','محجبة':'হিজাব পরেন','جامعة الملك سعود':'কিং সৌদ বিশ্ববিদ্যালয়','الرياض، السعودية':'রিয়াদ, সৌদি আরব'}
      };
      Object.entries(AZUL_COMMON_PROFILE_FIELDS).forEach(([lang, dict]) => Object.assign(AZUL_TEXT[lang] || (AZUL_TEXT[lang] = {}), dict));
      Object.entries(AZUL_PROFILE_TRANSLATIONS).forEach(([lang, dict]) => Object.assign(AZUL_TEXT[lang] || (AZUL_TEXT[lang] = {}), dict));

      Object.assign(AZUL_TEXT.en, {'الباقة المميزة':'Premium Membership','احصل على مزايا حصرية وتجربة تواصل بلا حدود.':'Enjoy exclusive benefits and unlimited connections.','تواصل غير محدود':'Unlimited connections','خصوصية أعلى':'Enhanced privacy','مزايا حصرية':'Exclusive benefits'});
      Object.assign(AZUL_TEXT.fr, {'الباقة المميزة':'Offre Premium','احصل على مزايا حصرية وتجربة تواصل بلا حدود.':'Profitez d’avantages exclusifs et de contacts illimités.','تواصل غير محدود':'Contacts illimités','خصوصية أعلى':'Confidentialité renforcée','مزايا حصرية':'Avantages exclusifs'});
      Object.assign(AZUL_TEXT.ms, {'الباقة المميزة':'Keahlian Premium','احصل على مزايا حصرية وتجربة تواصل بلا حدود.':'Nikmati kelebihan eksklusif dan hubungan tanpa had.','تواصل غير محدود':'Hubungan tanpa had','خصوصية أعلى':'Privasi lebih tinggi','مزايا حصرية':'Kelebihan eksklusif'});

      Object.assign(AZUL_TEXT.en, {
        'وهران، الجزائر':'Oran, Algeria',
        'جامعة وهران 1':'University of Oran 1',
        'طبيبة أسنان':'Dentist',
        'مصممة جرافيك وتجربة مستخدم':'Graphic & UX Designer',
        'جامعة الملك عبدالعزيز':'King Abdulaziz University',
        'جدة، السعودية':'Jeddah, Saudi Arabia',
        'أستاذة لغة إنجليزية':'English Language Teacher',
        'جامعة محمد الخامس':'Mohammed V University',
        'الرباط، المغرب':'Rabat, Morocco',
        'محللة بيانات مالية':'Financial Data Analyst',
        'جامعة الإمارات':'UAE University',
        'أبوظبي، الإمارات':'Abu Dhabi, UAE',
        'مهندسة ديكور':'Interior Designer',
        'جامعة الإسكندرية':'Alexandria University',
        'الإسكندرية، مصر':'Alexandria, Egypt',
        'قسنطينة، الجزائر':'Constantine, Algeria',
        'تونس العاصمة، تونس':'Tunis, Tunisia',
        'صيدلانية':'Pharmacist',
        'خديجة':'Khadija',
        'مروة':'Marwa',
        'يوسف المنصوري':'Youssef Al-Mansouri'
      });

      AZUL_TEXT['en-GB'] = AZUL_TEXT.en;
      // Online fallback translates remaining Arabic UI, profile, community, and visible chat text.
      // Uses Google's public web translate endpoint; no API key. Results are cached locally per language.
      // Personal names are transliterated (not semantically translated) in non-Arabic UI languages.
      const AZUL_NAME_OVERRIDES={
        'عماد':'Imad','عماد الدين':'Imad Eddine','نور الهدى':'Noor Al-Huda','نور':'Noor','سارة':'Sara','سلمى':'Salma','أمينة':'Amina','امينة':'Amina',
        'محمد':'Mohammed','أحمد':'Ahmed','احمد':'Ahmed','علي':'Ali','فاطمة':'Fatima','مريم':'Maryam','يوسف':'Youssef','خديجة':'Khadija',
        'إبراهيم':'Ibrahim','ابراهيم':'Ibrahim','عبد الله':'Abdullah','عبدالله':'Abdullah','عبد الرحمن':'Abdurrahman','عبدالرحمن':'Abdurrahman',
        'ليلى':'Layla','آية':'Aya','اية':'Aya','ياسمين':'Yasmine','ريم':'Rim','هبة':'Hiba','هدى':'Huda','زينب':'Zainab','مالك':'Malik',
        'كريم':'Karim','أنس':'Anas','انس':'Anas','رنا':'Rana','جيو':'Gio'
      };
      function azulName(value){
        const raw=String(value??'');
        if(!raw || (document.documentElement.lang||'ar')==='ar' || !/[\u0600-\u06FF]/.test(raw)) return raw;
        const exact=AZUL_NAME_OVERRIDES[raw.trim()]; if(exact) return exact;
        let prepared=raw; for(const [arName,latinName] of Object.entries(AZUL_NAME_OVERRIDES).sort((a,b)=>b[0].length-a[0].length)){ prepared=prepared.split(arName).join(latinName); }
        const chars={ 'ا':'a','أ':'a','إ':'i','آ':'a','ء':'','ؤ':'u','ئ':'i','ب':'b','ت':'t','ث':'th','ج':'j','ح':'h','خ':'kh','د':'d','ذ':'dh','ر':'r','ز':'z','س':'s','ش':'sh','ص':'s','ض':'d','ط':'t','ظ':'z','ع':'','غ':'gh','ف':'f','ق':'q','ك':'k','ل':'l','م':'m','ن':'n','ه':'h','و':'w','ي':'y','ى':'a','ة':'a','پ':'p','چ':'ch','ڤ':'v','گ':'g' };
        let out=prepared.normalize('NFD').replace(/[\u064B-\u065F\u0670ـ]/g,'').split('').map(c=>chars[c]??c).join('');
        out=out.replace(/(^|\s)ال(?=[a-z])/gi,'$1al-').replace(/(^|\s)عبد(?=[a-z])/gi,'$1Abd ');
        out=out.replace(/\s+/g,' ').replace(/[،؛]/g,',').trim();
        return out.replace(/(^|[\s(])([a-z])/g,(m,a,b)=>a+b.toUpperCase());
      }
      function azulRefreshNames(){
        document.querySelectorAll('[data-azul-name-source]').forEach(el=>{
          try{el.textContent=azulName(decodeURIComponent(el.getAttribute('data-azul-name-source')||''));}catch(e){}
        });
      }
      const AZUL_ATTRS=['placeholder','title','aria-label','value'];
      const AZUL_SKIP='script,style,textarea,[data-no-translate="1"],[data-azul-name-source]';
      // Performance-first translation engine: cache results and avoid scanning the whole DOM.
      const AZUL_SORTED_KEYS=Object.create(null);
      const AZUL_TRANSLATION_CACHE=Object.create(null);
      function azulKeys(lang,dict){
        if(!AZUL_SORTED_KEYS[lang]) AZUL_SORTED_KEYS[lang]=Object.keys(dict).filter(Boolean).sort((a,b)=>b.length-a.length);
        return AZUL_SORTED_KEYS[lang];
      }
      function azulReplaceText(raw,dict,lang){
        if(lang==='ar' || raw==null) return raw;
        const input=String(raw);
        const cache=AZUL_TRANSLATION_CACHE[lang]||(AZUL_TRANSLATION_CACHE[lang]=new Map());
        if(cache.has(input)) return cache.get(input);
        let out=dict[input];
        if(out===undefined){
          out=input;
          for(const source of azulKeys(lang,dict)){
            if(out.includes(source)) out=out.split(source).join(dict[source]);
          }
        }
        if(cache.size>2500) cache.clear();
        cache.set(input,out);
        return out;
      }
      function azulOriginalText(node){
        if(!Object.prototype.hasOwnProperty.call(node,'__azulOriginalText')) node.__azulOriginalText=node.nodeValue;
        else if(node.__azulLastTranslated!==undefined && node.nodeValue!==node.__azulLastTranslated) node.__azulOriginalText=node.nodeValue;
        else if(node.__azulLastTranslated===undefined && node.nodeValue!==node.__azulOriginalText) node.__azulOriginalText=node.nodeValue;
        return node.__azulOriginalText;
      }
      const AZUL_ONLINE_CACHE=Object.create(null);
      const AZUL_ONLINE_PENDING=new Map();
      // Limit translation network work so a language switch cannot flood the WebView.
      const AZUL_ONLINE_QUEUE=[];
      let AZUL_ONLINE_ACTIVE=0;
      const AZUL_ONLINE_MAX_ACTIVE=4;
      const AZUL_ONLINE_LANG={'en-GB':'en','ms':'ms','id':'id','ur':'ur','fa':'fa','bn':'bn','hi':'hi'};
      function azulOnlineTarget(lang){return AZUL_ONLINE_LANG[lang]||lang;}
      function azulContainsArabic(s){return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/.test(s||'');}
      function azulPumpOnlineQueue(){
        while(AZUL_ONLINE_ACTIVE<AZUL_ONLINE_MAX_ACTIVE && AZUL_ONLINE_QUEUE.length){
          const job=AZUL_ONLINE_QUEUE.shift(); AZUL_ONLINE_ACTIVE++;
          Promise.resolve().then(job.run).then(job.resolve).catch(()=>job.resolve(null)).finally(()=>{
            AZUL_ONLINE_ACTIVE--; azulPumpOnlineQueue();
          });
        }
      }
      function azulOnlineTranslate(text,lang){
        if(!text || !text.trim() || lang==='ar' || !azulContainsArabic(text)) return Promise.resolve(null);
        const target=azulOnlineTarget(lang), key=target+'|'+text;
        if(AZUL_ONLINE_CACHE[key]) return Promise.resolve(AZUL_ONLINE_CACHE[key]);
        if(AZUL_ONLINE_PENDING.has(key)) return AZUL_ONLINE_PENDING.get(key);
        try{
          const saved=localStorage.getItem('azul_online_tr_'+key);
          if(saved){AZUL_ONLINE_CACHE[key]=saved;return Promise.resolve(saved);}
        }catch(e){}
        const task=new Promise(resolve=>{
          AZUL_ONLINE_QUEUE.push({resolve,run:async()=>{
            try{
              const url='https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl='+encodeURIComponent(target)+'&dt=t&q='+encodeURIComponent(text);
              const response=await fetch(url,{method:'GET',mode:'cors',cache:'force-cache'});
              if(!response.ok) return null;
              const data=await response.json();
              const result=Array.isArray(data?.[0])?data[0].map(x=>x?.[0]||'').join(''):'';
              if(result){AZUL_ONLINE_CACHE[key]=result;try{localStorage.setItem('azul_online_tr_'+key,result);}catch(e){} return result;}
            }catch(e){}
            return null;
          }});
          azulPumpOnlineQueue();
        });
        AZUL_ONLINE_PENDING.set(key,task);
        task.finally(()=>AZUL_ONLINE_PENDING.delete(key));
        return task;
      }
      function azulQueueOnlineNode(node,lang){
        if(!node || !node.parentElement || node.parentElement.closest(AZUL_SKIP)) return;
        if(node.parentElement.closest('[data-no-translate="1"]')) return;
        const original=azulOriginalText(node);
        if(!azulContainsArabic(original)) return;
        const stamp=lang+'|'+original;
        if(node.__azulOnlineStamp===stamp) return;
        node.__azulOnlineStamp=stamp;
        azulOnlineTranslate(original,lang).then(result=>{
          if(result && node.isConnected && document.documentElement.lang===lang && node.__azulOnlineStamp===stamp){
            node.__azulLastTranslated=result; node.nodeValue=result;
          }
        });
      }
      function azulOnlineSweep(root,lang){
        if(lang==='ar' || !root) return;
        if(root.nodeType===3){ azulQueueOnlineNode(root,lang); return; }
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
        let node; while((node=walker.nextNode())) azulQueueOnlineNode(node,lang);
      }
      function azulTranslateTextNode(node,dict,lang){
        if(!node || !node.parentElement || node.parentElement.closest(AZUL_SKIP)) return;
        const raw=azulOriginalText(node);
        if(!raw || !raw.trim()) return;
        const translated=azulReplaceText(raw,dict,lang);
        if(node.nodeValue!==translated){node.__azulLastTranslated=translated;node.nodeValue=translated;}
        else node.__azulLastTranslated=translated;
      }
      function azulTranslateElement(el,dict,lang){
        if(!el || el.nodeType!==1 || el.matches(AZUL_SKIP)) return;
        for(const attr of AZUL_ATTRS){
          if(!el.hasAttribute(attr)) continue;
          const dataKey='azulOriginal'+attr.replace(/-/g,'_');
          if(!Object.prototype.hasOwnProperty.call(el.dataset,dataKey)) el.dataset[dataKey]=el.getAttribute(attr);
          const original=el.dataset[dataKey];
          const translated=azulReplaceText(original,dict,lang);
          if(el.getAttribute(attr)!==translated) el.setAttribute(attr,translated);
        }
        if(el.tagName==='INPUT' && ['button','submit','reset'].includes((el.type||'').toLowerCase())){
          if(!Object.prototype.hasOwnProperty.call(el.dataset,'azulOriginalValue')) el.dataset.azulOriginalValue=el.value;
          const original=el.dataset.azulOriginalValue;
          const translated=azulReplaceText(original,dict,lang);
          if(el.value!==translated) el.value=translated;
        }
      }
      function azulTranslateTree(root,lang){
        const dict=AZUL_TEXT[lang]||{};
        if(root.nodeType===3){azulTranslateTextNode(root,dict,lang);return;}
        if(root.nodeType!==1 && root!==document) return;
        if(root!==document) azulTranslateElement(root,dict,lang);
        const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
        let node; while((node=walker.nextNode())) azulTranslateTextNode(node,dict,lang);
        if(root.querySelectorAll) root.querySelectorAll('[placeholder],[title],[aria-label],[value]').forEach(el=>azulTranslateElement(el,dict,lang));
      }
      function azulToggleLanguagePanel(){document.getElementById('azul-language-panel').classList.toggle('open');}
      let azulCurrentLanguage=null;
      function azulApplyLanguage(lang){
        if(!AZUL_LANGUAGES.some(x=>x[0]===lang)) return;
        try{localStorage.setItem('azul_app_language',lang);}catch(e){}
        azulCurrentLanguage=lang;
        document.documentElement.lang=lang;
        document.documentElement.dir=AZUL_RTL.includes(lang)?'rtl':'ltr';
        document.body.classList.toggle('azul-rtl',AZUL_RTL.includes(lang));
        // Re-apply on every explicit selection, even when the selected language
        // is already active. This also catches UI parsed after this script loaded.
        azulRefreshNames();
        azulTranslateTree(document.body,lang);
        azulOnlineSweep(document.body,lang);
        ['app-language-select','auth-language-select'].forEach(id=>{const el=document.getElementById(id);if(el)el.value=lang;});
        document.querySelectorAll('#azul-language-panel button').forEach(b=>b.classList.toggle('active',b.dataset.lang===lang));
        if(typeof refreshCountryPickerLanguage==='function') refreshCountryPickerLanguage();
        const panel=document.getElementById('azul-language-panel'); if(panel)panel.classList.remove('open');
        const fab=document.getElementById('azul-language-fab'); if(fab)fab.title=AZUL_LANGUAGES.find(x=>x[0]===lang)[1];
      }
      function changeAppLanguage(lang){azulApplyLanguage(lang);}
      // Synchronous template helper; unknown phrases are translated online once inserted into the DOM.
      function azulT(source){
        const lang=document.documentElement.lang||'ar';
        const dict=AZUL_TEXT[lang]||{};
        return azulReplaceText(String(source??''),dict,lang);
      }
      document.addEventListener('DOMContentLoaded',()=>{
        const lang=document.documentElement.lang||'ar';
        azulRefreshNames();
        azulTranslateTree(document.body,lang);
        azulOnlineSweep(document.body,lang);
        if(typeof refreshCountryPickerLanguage==='function') refreshCountryPickerLanguage();
      },{once:true});
      (function azulInitLanguage(){
        const panel=document.getElementById('azul-language-panel');
        if(panel) panel.innerHTML=AZUL_LANGUAGES.map(([code,native,english])=>`<button type="button" role="menuitem" data-lang="${code}" onclick="azulApplyLanguage('${code}')"><span>${native}</span><small style="color:#64748b;font-weight:500">${english}</small></button>`).join('');
        let saved='ar';try{saved=localStorage.getItem('azul_app_language')||'ar';}catch(e){}
        azulApplyLanguage(saved);
        // Observe inserted UI only. Watching characterData also catches our own
        // translation writes, causing repeated DOM walks and unnecessary work.
        const queuedNodes=new Set();
        let flushScheduled=false;
        const observer=new MutationObserver(records=>{
          for(const record of records){
            if(record.type!=='childList' || !record.addedNodes.length) continue;
            for(const node of record.addedNodes){
              if(node.nodeType===1 && !node.closest('#azul-language-panel')) queuedNodes.add(node);
              else if(node.nodeType===3 && node.parentElement && !node.parentElement.closest(AZUL_SKIP)) queuedNodes.add(node);
            }
          }
          if(flushScheduled || !queuedNodes.size) return;
          flushScheduled=true;
          requestAnimationFrame(()=>{
            flushScheduled=false;
            const lang=document.documentElement.lang||'ar';
            const batch=Array.from(queuedNodes); queuedNodes.clear();
            // Process only outermost added nodes; their descendants are included in the same walk.
            const roots=batch.filter(node=>!batch.some(parent=>parent!==node && parent.nodeType===1 && parent.contains(node)));
            for(const node of roots){ azulTranslateTree(node,lang); azulOnlineSweep(node,lang); }
          });
        });
        observer.observe(document.body,{childList:true,subtree:true});
        window.addEventListener('pagehide',azulSaveOnlineCache);
        window.addEventListener('online',()=>{const lang=document.documentElement.lang||'ar';azulTranslateTree(document.body,lang);azulOnlineSweep(document.body,lang);});
        document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')azulSaveOnlineCache();});
        document.addEventListener('click',e=>{if(!e.target.closest('#azul-language-fab,#azul-language-panel'))panel?.classList.remove('open');});
      })();
    