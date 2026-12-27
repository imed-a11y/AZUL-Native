package com.azul.app

import android.content.Context
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * Reads the exact same bundled locale JSON used by the WebView.
 * Native call UI and push notifications therefore work offline too.
 */
object AzulNativeTranslations {
    private val dictionaries = ConcurrentHashMap<String, Map<String, String>>()

    fun translate(context: Context, source: String): String {
        val lang = context.getSharedPreferences("azul_native", Context.MODE_PRIVATE)
            .getString("app_language", "ar") ?: "ar"
        val dictionary = dictionaries.getOrPut(lang) {
            runCatching {
                val json = context.assets.open("translations/$lang.json")
                    .bufferedReader(Charsets.UTF_8).use { it.readText() }
                val objectJson = JSONObject(json)
                buildMap {
                    val keys = objectJson.keys()
                    while (keys.hasNext()) {
                        val key = keys.next()
                        val value = objectJson.optString(key, "")
                        if (value.isNotBlank()) put(key, value)
                    }
                }
            }.getOrDefault(emptyMap())
        }
        return dictionary[source] ?: source
    }
}
