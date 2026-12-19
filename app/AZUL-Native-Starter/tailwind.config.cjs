/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './android/app/src/main/assets/index.html',
    './android/app/src/main/assets/onboarding.js',
    './android/app/src/main/assets/onboarding.css'
  ],
  theme: {
    extend: {
      fontFamily: { sans: ['Cairo', 'Tajawal', 'sans-serif'] },
      colors: {
        AzulRoyal: '#7C3AED',
        AzulViolet: '#7C3AED',
        AzulLavender: '#7C3AED',
        AzulSoftLilac: '#8B5CF6',
        AzulTint: '#F5F3FF',
        AzulPlum: '#4A1830',
        creamLuxury: '#FCFBFF',
        obsidian: '#0F1115'
      },
      boxShadow: {
        '4k-soft': '0 10px 30px -5px rgba(74, 35, 126, 0.08), 0 4px 10px -2px rgba(15, 17, 21, 0.03)',
        '4k-card': '0 20px 42px -12px rgba(15, 17, 21, 0.25), 0 0 1px 1px rgba(255, 255, 255, 0.16)',
        '4k-violet': '0 12px 28px -4px rgba(107, 63, 160, 0.42)',
        '4k-lavender': '0 12px 28px -4px rgba(157, 121, 198, 0.36)',
        '4k-shell': '0 35px 90px -15px rgba(0, 0, 0, 0.35), 0 0 0 1px rgba(255,255,255,0.6)'
      }
    }
  }
};
