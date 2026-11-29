package org.ed22.web22.core

/** filterCheck endpoint status -> "ok" (stored: 2xx), "denied" (other 4xx: drop), "error" (401, 429, 5xx, network 0: retry). */
object FilterCheck {
    fun result(code: Int): String = when {
        code in 200..299 -> "ok"
        code == 401 || code == 429 || code == 0 || code >= 500 -> "error"
        code in 400..499 -> "denied"
        else -> "error"
    }
}
