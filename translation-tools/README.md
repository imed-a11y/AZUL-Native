# AZUL offline translation preparation

Open `AZUL_Offline_Translations.ipynb` in Google Colab and run cells in order. Argos Translate models run only in the temporary Colab runtime, not in AZUL or on its production server. The notebook extracts candidate Arabic UI strings, creates one JSON dictionary per supported language, and optionally pushes those files to this GitHub repository using a token entered privately with `getpass`.

Machine translations require review before app integration. This workflow does not edit app source, photos, face-positioning code, image quality, swipe behavior, or production services.
